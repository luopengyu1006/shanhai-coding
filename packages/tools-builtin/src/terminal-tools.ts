// SPEC §9.3.2 terminal_* 六个工具（ADR-0094 修订）
//   terminal_create / terminal_send / terminal_read / terminal_status / terminal_kill / terminal_list
//
// ADR-0094 后本文件是**薄壳**：会话生命周期、PTY/subprocess backend、增量读回锚点、
//   接管仲裁、输出 fan-out 全部在 terminal-service.ts 的 TerminalService 里；
//   工具层只做校验 + 错误语义转换（mkToolError）+ meta 构造。
//
// 服务解析：ctx.services.terminals（runtime 注入，kernel bootstrap 装配，生命周期随
//   session released 回收）→ 未注入时回退模块级 TerminalService 单例（单测 / 旧装配）。
//
// 接管仲裁（决策 3）：owner='user' 时 terminal_send 返回 toolErrorCode='user_controlled'，
//   nextAction 指引等待交还或 ask_user —— 用户敲密码中途绝不能被模型插入字符。

import { resolve as resolvePath } from 'node:path';
import {
  err,
  ok,
  type Result,
  type SessionId,
  type TerminalOwner,
  type TerminalSessionInfo,
  type TerminalsServiceHandle,
  type Tool,
  ToolExecutionError,
  ToolNotFoundError,
  type ToolOutputMeta,
  ToolValidationError,
} from '@shanhai/contracts';
import { emptyMeta, makeManifest, mkToolError, truncatedMeta, withToolError } from './manifest.ts';
import { TerminalService } from './terminal-service.ts';

export interface TerminalCreateInput {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface TerminalCreateOutput {
  terminalId: string;
  pid: number | null;
  cols: number;
  rows: number;
  alive: boolean;
  backend: 'pty' | 'subprocess';
  /** 当前任务（run）内已有的活跃终端数（含本次；旧任务的终端已自动清场，无需关注）。 */
  activeTerminals: number;
  meta: ToolOutputMeta;
}

export interface TerminalSendInput {
  terminalId: string;
  data: string;
}

export interface TerminalSendOutput {
  accepted: boolean;
  meta: ToolOutputMeta;
}

export interface TerminalReadInput {
  terminalId: string;
  /**
   * ADR-0094：读回模式。
   *   increment（默认）= 自上次读取以来的新增段（send → read 天然配对成请求-响应），
   *     超过 8000 字符时截取头部并推进锚点，remainingChars 提示继续读；
   *   start = 全量 buffer 回看（outputPriority 30 行裁剪 + skipCharCount 分页，不动锚点）。
   */
  from?: 'increment' | 'start';
  outputPriority?: 'top' | 'bottom' | 'split';
  skipCharCount?: number;
  filter?: string;
}

export interface TerminalReadOutput {
  data: string;
  remainingChars: number;
  meta: ToolOutputMeta;
}

export interface TerminalStatusInput {
  terminalId: string;
}

export interface TerminalStatusOutput {
  alive: boolean;
  exitCode: number | null;
  pid: number | null;
  bufferedChars: number;
  owner: TerminalOwner;
  backend: 'pty' | 'subprocess';
  unreadChars: number;
  meta: ToolOutputMeta;
}

export interface TerminalKillInput {
  terminalId: string;
  signal?: 'SIGTERM' | 'SIGKILL';
}

export interface TerminalKillOutput {
  killed: boolean;
  meta: ToolOutputMeta;
}

export interface TerminalListInput {
  aliveOnly?: boolean;
}

export interface TerminalListOutput {
  terminals: TerminalSessionInfo[];
  meta: ToolOutputMeta;
}

/** 增量读回的单次返回上限（字符）。超出截取头部并推进锚点，remainingChars 提示续读。 */
const MAX_INCREMENT_CHARS = 8000;

/**
 * 同 run 活跃终端上限（硬闸门，2026-11-19 实测：模型单 run 建 19 个终端——
 *   每条 ssh 一次性命令 create 一个、activeTerminals 软提示全程无效）。
 *   达到上限后 create 直接拒绝（limit_exceeded），引导 terminal_send 复用 /
 *   terminal_kill 关闭 / 一次性远程命令改用 run_command。
 *   （run 级清场不覆盖单 run 内的堆积，故需要硬约束；owner=user 终端计入存活数。）
 */
export const MAX_ALIVE_TERMINALS_PER_RUN = 3;

// ── 服务解析：runtime 注入优先，模块级 fallback 单测可用 ─────────────

let fallbackService: TerminalService | null = null;

/**
 * 服务解析 + **run 级清场**（ADR-0094 决策 7 修订 / 2026-11-19）：
 * 每个 terminal_* 工具入口调用 —— 旧 run 的 agent 终端（含已退出）被 kill 并
 * 从 registry 删除（owner=user 用户接管中的保留）。效果：新任务第一次碰
 * 终端即获得干净世界；旧任务的 terminalId 对模型不再存在（read/send 报 not
 * found），引导重建。同 run 内的终端不动。
 */
function serviceOf(ctx: {
  services: unknown;
  sessionId: SessionId;
  runId: string;
}): TerminalsServiceHandle {
  const injected = (ctx.services as { terminals?: TerminalsServiceHandle }).terminals;
  const svc = injected !== undefined ? injected : (fallbackService ??= new TerminalService());
  svc.releaseRun(ctx.sessionId, ctx.runId);
  return svc;
}

// ── 错误语义转换 ─────────────────────────────────────────────────────

function notFound(terminalId: string, message: string, nextAction: string): Result<never> {
  return err(
    withToolError(
      new ToolNotFoundError({ message, details: { terminalId } }),
      mkToolError({
        toolErrorCode: 'resource_not_found',
        message,
        retryable: false,
        nextAction,
        suggestedTool: 'terminal_list',
        details: { terminalId },
      }),
    ),
  );
}

// ── 工具 ─────────────────────────────────────────────────────────────

export const terminalCreateTool: Tool<TerminalCreateInput, TerminalCreateOutput> = {
  manifest: makeManifest({
    name: 'terminal_create',
    title: 'Create Terminal',
    description:
      '创建终端会话（PTY 优先；交互式 shell、ssh 登录、REPL、dev server）。终端随当前任务（run）结束自动清理，任务结束后无需手动关闭；每个任务开始时都是全新终端，不存在可复用的旧任务终端。**ssh 交互会话只需 create 一次**，后续命令用 terminal_send 送到同一终端（不要为每条命令 create 新终端）；一次性远程命令（ssh host "cmd" / scp）直接改用 run_command。同任务内最多 3 个活跃终端（硬上限）。',
    whenToUse:
      '需要交互式运行 shell / ssh 远程登录 / REPL / dev server（区别于 run_command：长连接、可写 stdin、状态连续）。首次连接新主机会有 host-key 确认：交互终端里 send "yes"，或一次性命令加 -o StrictHostKeyChecking=accept-new',
    whenNotToUse: '单次执行且不需要交互用 run_command；同一任务内找已建终端用 terminal_list',
    permission: 'execute',
    // 2026-11-19（实测修正）：六件套 stages 必须全阶段。声明 ['implement','verify'] 时
    //   explore 阶段 select() 直接整组裁掉 —— 模型看得到 run_command 的引导文案
    //   （"Persistent interactive sessions → use terminal_create"）却调不到工具，
    //   与 artifact 被裁事故同构（ae0631b）。ssh / dev server / REPL 恰是 explore 高频需求。
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: {
          type: 'string',
          description: '完整命令行（如 ssh user@host / pnpm dev / python）',
        },
        cwd: { type: 'string', description: '工作目录（默认 workspaceRoot）' },
        env: { type: 'object', description: '额外环境变量' },
        cols: { type: 'number', description: '终端列数（默认 120）' },
        rows: { type: 'number', description: '终端行数（默认 30）' },
      },
    },
    origin: 'builtin',
    examples: [
      { description: '起一个 dev server', input: { command: 'pnpm dev' } },
      { description: '登录远程服务器（密钥免密或密码交互）', input: { command: 'ssh user@host' } },
      { description: '起一个 REPL', input: { command: 'node --interactive' } },
    ],
    conflictsWith: ['run_command'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['command'] !== 'string' || i['command'].trim() === '')
      return err(new ToolValidationError({ message: 'command required' }));
    return ok({
      command: i['command'],
      ...(i['cwd'] !== undefined ? { cwd: i['cwd'] as string } : {}),
      ...(i['env'] !== undefined ? { env: i['env'] as Record<string, string> } : {}),
      ...(i['cols'] !== undefined ? { cols: i['cols'] as number } : {}),
      ...(i['rows'] !== undefined ? { rows: i['rows'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<TerminalCreateOutput>> {
    const svc = serviceOf(ctx);
    // 硬闸门（2026-11-19 实测）：同一 run 活跃终端达上限时直接拒绝 —— 软提示
    //   （activeTerminals / meta.nextAction）已被证明无效（单 run 建 19 个）。
    //   releaseRun 已在 serviceOf 内执行，此处统计的就是当前 run 的存活终端。
    const aliveNow = svc.list(ctx.sessionId).filter((t) => t.alive).length;
    if (aliveNow >= MAX_ALIVE_TERMINALS_PER_RUN) {
      return err(
        withToolError(
          new ToolExecutionError({
            message: `alive terminal limit reached (${aliveNow}/${MAX_ALIVE_TERMINALS_PER_RUN})`,
          }),
          mkToolError({
            toolErrorCode: 'limit_exceeded',
            message: `当前任务已有 ${aliveNow} 个活跃终端（上限 ${MAX_ALIVE_TERMINALS_PER_RUN}）`,
            retryable: false,
            nextAction: `不要再 create：复用请 terminal_send 到已有终端（terminal_list 查 id），不需要的用 terminal_kill 关闭；一次性远程命令（ssh host "cmd" / scp）改用 run_command`,
            suggestedTool: 'terminal_send',
          }),
        ),
      );
    }
    // 相对 cwd 以 workspaceRoot 为基准：直接透传会落到宿主进程 cwd，跑错项目
    const cwd = resolvePath(ctx.workspaceRoot, input.cwd ?? '.');
    const r = svc.create({
      sessionId: ctx.sessionId,
      command: input.command,
      cwd,
      runId: ctx.runId,
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.cols !== undefined ? { cols: input.cols } : {}),
      ...(input.rows !== undefined ? { rows: input.rows } : {}),
    });
    if (!r.ok) {
      return err(
        withToolError(
          new ToolValidationError({ message: r.error.message }),
          mkToolError({
            toolErrorCode: 'invalid_input',
            message: r.error.message,
            retryable: false,
            nextAction: 'Check command / cwd / env arguments',
          }),
        ),
      );
    }
    const active = svc.list(ctx.sessionId).filter((t) => t.alive).length;
    const meta = emptyMeta();
    if (active > 1) {
      meta.nextAction = `当前任务内已有 ${active} 个活跃终端；如可复用（如已登录的 ssh）请先 terminal_list 查 id`;
    }
    return ok({
      terminalId: r.value.terminalId,
      pid: r.value.pid,
      cols: r.value.cols,
      rows: r.value.rows,
      alive: r.value.alive,
      backend: r.value.backend,
      activeTerminals: active,
      meta,
    });
  },
};

export const terminalSendTool: Tool<TerminalSendInput, TerminalSendOutput> = {
  manifest: makeManifest({
    name: 'terminal_send',
    title: 'Send To Terminal',
    description: '向终端写入内容（stdin）。用户在面板接管（owner=user）期间被拒绝。',
    whenToUse: '需要给 shell / REPL / ssh 会话输入命令',
    whenNotToUse: '命令单次执行完就行就别建终端；查已有终端用 terminal_list',
    permission: 'execute',
    // ADR-0094：data 是命令文本，副作用写在 data 里 —— Guard execution-plan
    //   对本工具做逐行命令语义解析（与 run_command 同规），不按 in_process 放行。
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId', 'data'],
      properties: {
        terminalId: { type: 'string', description: 'terminal_create 返回的 id' },
        data: {
          type: 'string',
          description: '写入内容（含 \\n 表示回车；控制字符如 \\x03 = Ctrl+C）',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '给 REPL 发一条命令',
        input: { terminalId: 't_xxx', data: 'console.log("hi")\n' },
      },
    ],
    failureRecovery: [
      {
        // ADR-0094 决策 3：接管期间拒绝
        errorCode: 'E_USER_CONTROLLED',
        nextAction: '终端已被用户接管。等待用户在面板交还，或用 ask_user 询问进度',
        suggestedTool: 'ask_user',
      },
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction: 'terminal 已退出或不存在；terminal_status 确认，或 terminal_list 找会话后重建',
        suggestedTool: 'terminal_list',
      },
    ],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string' || typeof i['data'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId and data required' }));
    return ok({ terminalId: i['terminalId'], data: i['data'] });
  },
  async execute(input, ctx): Promise<Result<TerminalSendOutput>> {
    const svc = serviceOf(ctx);
    const r = svc.send(ctx.sessionId, input.terminalId, input.data);
    if (!r.ok) {
      return notFound(
        input.terminalId,
        r.error.message,
        'Run terminal_list to find an alive terminal, then re-send',
      );
    }
    if (r.value.accepted !== true) {
      // owner=user：接管仲裁 —— 双写会破坏用户输入（如密码行被插入字符）
      return err(
        withToolError(
          new ToolNotFoundError({
            message: `terminal ${input.terminalId} is user-controlled`,
            details: { terminalId: input.terminalId },
          }),
          mkToolError({
            toolErrorCode: 'user_controlled',
            message: `terminal ${input.terminalId} is user-controlled (owner=user); agent writes are rejected`,
            retryable: true,
            nextAction:
              '终端已被用户在面板接管。用 terminal_read 观察输出等待交还，或 ask_user 询问进度；不要重试发送',
            suggestedTool: 'terminal_status',
            details: { terminalId: input.terminalId, owner: 'user' },
          }),
        ),
      );
    }
    return ok({ accepted: true, meta: emptyMeta() });
  },
};

export const terminalReadTool: Tool<TerminalReadInput, TerminalReadOutput> = {
  manifest: makeManifest({
    name: 'terminal_read',
    title: 'Read Terminal',
    description:
      '读取终端输出。默认增量模式（from=increment）：只返回自上次读取以来的新增段，send → read 天然配对；remainingChars>0 表示还有未读。from=start 回看全量（outputPriority 取首尾 30 行 + skipCharCount 分页）。',
    whenToUse: '读取 shell / ssh / REPL / dev server 的新增输出（send 后取响应）',
    whenNotToUse: '查进程状态用 terminal_status；列会话用 terminal_list',
    permission: 'read',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId'],
      properties: {
        terminalId: { type: 'string', description: 'terminal_create 返回的 id' },
        from: {
          type: 'string',
          enum: ['increment', 'start'],
          description: 'increment（默认）= 自上次读取以来的新增；start = 全量回看',
        },
        outputPriority: {
          type: 'string',
          enum: ['top', 'bottom', 'split'],
          description: '仅 from=start 生效：top/bottom 取首尾 30 行；split 取首尾各一半',
        },
        skipCharCount: {
          type: 'number',
          description:
            '仅 from=start 生效：跳过 buffer 前 N 个字符（分页回看）。N 必须 >0；0 与不传等价',
        },
        filter: { type: 'string', description: '正则（每行匹配）；命中保留' },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: 'send 之后取这次命令的响应',
        input: { terminalId: 't_xxx', from: 'increment' },
      },
      {
        description: '回看最近 30 行（dev server 日志尾部）',
        input: { terminalId: 't_xxx', from: 'start', outputPriority: 'bottom' },
      },
    ],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    const from: 'increment' | 'start' = i['from'] === 'start' ? 'start' : 'increment';
    const value: TerminalReadInput = {
      terminalId: i['terminalId'],
      from,
      ...(i['outputPriority'] !== undefined
        ? { outputPriority: i['outputPriority'] as 'top' | 'bottom' | 'split' }
        : {}),
      ...(i['skipCharCount'] !== undefined ? { skipCharCount: i['skipCharCount'] as number } : {}),
      ...(i['filter'] !== undefined ? { filter: i['filter'] as string } : {}),
    };
    return ok(value);
  },
  async execute(input, ctx): Promise<Result<TerminalReadOutput>> {
    const svc = serviceOf(ctx);
    const r = svc.read(ctx.sessionId, input.terminalId, {
      ...(input.from !== undefined ? { from: input.from } : {}),
      ...(input.skipCharCount !== undefined ? { skipCharCount: input.skipCharCount } : {}),
      ...(input.filter !== undefined ? { filter: input.filter } : {}),
    });
    if (!r.ok) {
      return notFound(
        input.terminalId,
        r.error.message,
        'Run terminal_list to find the terminal, then read again',
      );
    }
    let data = r.value.data;
    const remaining = r.value.remainingChars;
    const total = data.length;

    if (input.from === 'start') {
      // 全量回看：保留旧 outputPriority 语义（top/bottom 30 行；split 首尾各半）
      const priority = input.outputPriority ?? 'bottom';
      if (priority === 'top') {
        data = data.split('\n').slice(0, 30).join('\n');
      } else if (priority === 'bottom') {
        data = data.split('\n').slice(-30).join('\n');
      } else {
        const half = Math.floor(data.length / 2);
        data = `${data.slice(0, half)}\n...[truncated]...\n${data.slice(-half)}`;
      }
      const truncated = data.length < total || remaining > 0;
      return ok({
        data,
        remainingChars: remaining,
        meta: truncated
          ? truncatedMeta({
              totalItems: total,
              returnedItems: data.length,
              nextAction:
                'Use skipCharCount / outputPriority=split to page through earlier output, or from=increment to consume new output',
            })
          : emptyMeta(),
      });
    }

    // 增量模式：超预算截头部并推进锚点（服务层已按段推进），remainingChars 提示续读
    if (total > MAX_INCREMENT_CHARS) {
      const head = data.slice(0, MAX_INCREMENT_CHARS);
      return ok({
        data: head,
        remainingChars: remaining + (total - MAX_INCREMENT_CHARS),
        meta: truncatedMeta({
          totalItems: total,
          returnedItems: MAX_INCREMENT_CHARS,
          nextAction: 'Increment segment exceeded budget; call terminal_read again to continue',
        }),
      });
    }
    return ok({
      data,
      remainingChars: remaining,
      meta:
        remaining > 0
          ? { ...emptyMeta(), nextAction: `${remaining} chars unread; read again to continue` }
          : emptyMeta(),
    });
  },
};

export const terminalStatusTool: Tool<TerminalStatusInput, TerminalStatusOutput> = {
  manifest: makeManifest({
    name: 'terminal_status',
    title: 'Terminal Status',
    description:
      '查询终端状态：alive / exitCode / owner（agent 可写或用户已接管）/ backend（pty 或 subprocess）/ unreadChars（未读输出量）。',
    whenToUse: '检查 ssh / dev server / REPL 是否存活、是否被用户接管、有多少未读',
    whenNotToUse: '要看实际输出用 terminal_read',
    permission: 'read',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId'],
      properties: { terminalId: { type: 'string', description: 'terminal_create 返回的 id' } },
    },
    origin: 'builtin',
    examples: [{ description: '看 ssh 会话是否还活着', input: { terminalId: 't_xxx' } }],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    return ok({ terminalId: i['terminalId'] });
  },
  async execute(input, ctx): Promise<Result<TerminalStatusOutput>> {
    const svc = serviceOf(ctx);
    const r = svc.status(ctx.sessionId, input.terminalId);
    if (!r.ok) {
      return notFound(
        input.terminalId,
        r.error.message,
        'Run terminal_list to see alive terminals in this session',
      );
    }
    const info = r.value;
    return ok({
      alive: info.alive,
      exitCode: info.exitCode,
      pid: info.pid,
      bufferedChars: info.bufferedChars,
      owner: info.owner,
      backend: info.backend,
      unreadChars: info.unreadChars,
      meta: emptyMeta(),
    });
  },
};

export const terminalKillTool: Tool<TerminalKillInput, TerminalKillOutput> = {
  manifest: makeManifest({
    name: 'terminal_kill',
    title: 'Kill Terminal',
    description:
      '终止终端进程（默认 SIGTERM）。win32 上 taskkill /t /f 杀整棵进程树（含 ssh 子进程）。',
    whenToUse: 'ssh / dev server 跑完需要关停 / 失控进程',
    whenNotToUse: '不要用 kill 去尝试关闭一个没起的 terminal',
    permission: 'execute',
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId'],
      properties: {
        terminalId: { type: 'string', description: 'terminal_create 返回的 id' },
        signal: {
          type: 'string',
          enum: ['SIGTERM', 'SIGKILL'],
          description: '默认 SIGTERM；失控进程改 SIGKILL',
        },
      },
    },
    origin: 'builtin',
    examples: [{ description: '干净关闭', input: { terminalId: 't_xxx', signal: 'SIGTERM' } }],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    const value: TerminalKillInput = {
      terminalId: i['terminalId'],
      ...(i['signal'] !== undefined ? { signal: i['signal'] as 'SIGTERM' | 'SIGKILL' } : {}),
    };
    return ok(value);
  },
  async execute(input, ctx): Promise<Result<TerminalKillOutput>> {
    const svc = serviceOf(ctx);
    const r = svc.kill(ctx.sessionId, input.terminalId, input.signal ?? 'SIGTERM');
    if (!r.ok) {
      return notFound(
        input.terminalId,
        r.error.message,
        'Run terminal_list to see alive terminals in this session',
      );
    }
    return ok({ killed: r.value.killed, meta: emptyMeta() });
  },
};

export const terminalListTool: Tool<TerminalListInput, TerminalListOutput> = {
  manifest: makeManifest({
    name: 'terminal_list',
    title: 'List Terminals',
    description:
      '列出当前任务（run）内的终端（id、命令、存活、owner、未读量）与用户接管的终端。旧任务的 agent 终端已自动清理，不存在可复用的旧任务终端；同一任务内 terminalId 丢失（上下文压缩）时用本工具找回。',
    whenToUse: '同一任务内找回已建终端（上下文截断后）；确认用户接管的终端',
    whenNotToUse: '知道 terminalId 且只要状态时用 terminal_status',
    permission: 'read',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      properties: {
        aliveOnly: { type: 'boolean', description: 'true 只列存活终端（默认 false）' },
      },
    },
    origin: 'builtin',
    examples: [{ description: '找回本任务已建的终端', input: {} }],
  }),
  validate(input) {
    if (input !== undefined && input !== null && typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const aliveOnly =
      (input as { aliveOnly?: unknown } | undefined)?.aliveOnly === true ? true : undefined;
    return ok({ ...(aliveOnly !== undefined ? { aliveOnly } : {}) });
  },
  async execute(input, ctx): Promise<Result<TerminalListOutput>> {
    const svc = serviceOf(ctx);
    let terminals = svc.list(ctx.sessionId);
    if (input.aliveOnly === true) terminals = terminals.filter((t) => t.alive);
    const meta = emptyMeta();
    if (terminals.length > 0) {
      meta.nextAction =
        '同一任务内复用终端用 terminal_send（owner=user 的除外）；不需要的用 terminal_kill 关闭（任务结束也会自动清理）';
    }
    return ok({ terminals: [...terminals], meta });
  },
};
