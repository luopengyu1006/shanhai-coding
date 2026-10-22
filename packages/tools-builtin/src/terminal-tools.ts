// SPEC §9.3.2 terminal_* 五个工具 + interactive REPL/dev server
//   terminal_create / terminal_send / terminal_read / terminal_status / terminal_kill
// M2 使用子进程 backend（环境无 node-pty）；M5 runtime 可切换到 PTY
// 关键属性：outputPriority (top/bottom/split), skipCharCount, filter (regex)
//
// §19 M5-?：之前 TERMINAL_REGISTRY 是模块级 Map<terminalId, state>，多 session 并行时会撞 id / buffer。
//   fallback 改为 Map<sessionId, Map<terminalId, state>>：每个 session 拿自己的 map，
//   session 隔离得到保证。

import { type ChildProcess, type SpawnOptions, spawn, spawnSync } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import {
  err,
  ok,
  type Result,
  type SessionId,
  type Tool,
  ToolNotFoundError,
  type ToolOutputMeta,
  ToolValidationError,
} from '@shanhai/contracts';
import { buildChildEnv } from '@shanhai/guard';
import { emptyMeta, makeManifest, mkToolError, truncatedMeta, withToolError } from './manifest.ts';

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

interface TerminalState {
  proc: ChildProcess | null;
  buffer: string;
  maxBuffer: number;
  alive: boolean;
  exitCode: number | null;
  pid: number | null;
}

/**
 * Fallback registry：仅在 ctx.services 未注入 terminals 时使用。
 * 嵌套 Map<sessionId, Map<terminalId, state>>，避免多 session 并行时撞 id。
 */
const TERMINAL_REGISTRY = new Map<SessionId, Map<string, TerminalState>>();
let terminalCounter = 0;

function nextId(): string {
  terminalCounter += 1;
  return `t_${Date.now().toString(36)}_${terminalCounter}`;
}

function services(ctx: { services: unknown }): {
  terminals?: Map<SessionId, Map<string, TerminalState>>;
} {
  return (ctx.services ?? {}) as {
    terminals?: Map<SessionId, Map<string, TerminalState>>;
  };
}

function registryOf(
  ctx: { services: unknown },
  sessionId: SessionId,
): Map<string, TerminalState> | null {
  const own = services(ctx).terminals;
  if (own) {
    let m = own.get(sessionId);
    if (!m) {
      m = new Map<string, TerminalState>();
      own.set(sessionId, m);
    }
    return m;
  }
  // 没有 runtime 注入：用模块级 fallback（每个 session 一份）
  let m = TERMINAL_REGISTRY.get(sessionId);
  if (!m) {
    m = new Map<string, TerminalState>();
    TERMINAL_REGISTRY.set(sessionId, m);
  }
  return m;
}

export const terminalCreateTool: Tool<TerminalCreateInput, TerminalCreateOutput> = {
  manifest: makeManifest({
    name: 'terminal_create',
    title: 'Create Terminal',
    description: '创建持久终端会话（交互式程序、REPL、dev server）。',
    whenToUse: '需要交互式运行 shell 或 dev server（区别于 run_command：长连接、可写 stdin）',
    whenNotToUse: '单次执行且不需要交互用 run_command',
    permission: 'execute',
    stages: ['implement', 'verify'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: '完整命令行' },
        cwd: { type: 'string', description: '工作目录（默认 workspaceRoot）' },
        env: { type: 'object', description: '额外环境变量' },
        cols: { type: 'number', description: '虚拟终端列数（PTY 模式有效）' },
        rows: { type: 'number', description: '虚拟终端行数（PTY 模式有效）' },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '起一个 dev server',
        input: { command: 'pnpm dev' },
      },
      {
        description: '起一个 REPL',
        input: { command: 'node --interactive' },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction: 'runtime 未注入 terminals；单次命令改用 run_command',
        suggestedTool: 'run_command',
      },
    ],
    requiredCapabilities: ['terminals'],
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
    const reg = registryOf(ctx, ctx.sessionId);
    if (!reg) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: 'terminals service not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'terminals service is not assembled; terminal_create cannot run',
            retryable: false,
            nextAction:
              'Run one-shot commands with run_command; ask the user to enable terminals in runtime',
            details: { requiredCapability: 'terminals' },
          }),
        ),
      );
    }
    const id = nextId();
    // 相对 cwd 以 workspaceRoot 为基准：否则会落到宿主进程 cwd，跑错项目
    const cwd = resolvePath(ctx.workspaceRoot, input.cwd ?? '.');
    // 长驻交互式进程只做 L0（白名单 + 密钥剥离），不做 L1 的隔离 HOME：
    //   - 进程存活期由用户决定，隔离目录无法安全回收；
    //   - 用户会在终端里跑 git commit 一类需要全局 .gitconfig 的命令，
    //     隔离 HOME 会让这些命令因「未配置 user.name」直接失败。
    // 传入的 env 在白名单之后合并，保留 PORT=3000 这类显式覆盖能力。
    const { env } = buildChildEnv(input.env === undefined ? {} : { extra: input.env });
    const proc = spawnTerminal(input.command, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const state: TerminalState = {
      proc,
      buffer: '',
      maxBuffer: 64 * 1024,
      alive: true,
      exitCode: null,
      pid: proc.pid ?? null,
    };
    proc.stdout?.on('data', (chunk: Buffer) => appendBuf(state, chunk.toString('utf-8')));
    proc.stderr?.on('data', (chunk: Buffer) => appendBuf(state, chunk.toString('utf-8')));
    // stdin 在子进程已退出时写入会触发 EPIPE；无监听者会变成 uncaught exception
    proc.stdin?.on('error', () => {});
    proc.on('error', (e: Error) => {
      state.alive = false;
      appendBuf(state, `spawn error: ${e.message}\n`);
    });
    proc.on('exit', (code) => {
      state.alive = false;
      state.exitCode = code;
    });
    reg.set(id, state);
    return ok({
      terminalId: id,
      pid: state.pid,
      cols: input.cols ?? 80,
      rows: input.rows ?? 24,
      alive: state.alive,
      meta: emptyMeta(),
    });
  },
};

export const terminalSendTool: Tool<TerminalSendInput, TerminalSendOutput> = {
  manifest: makeManifest({
    name: 'terminal_send',
    title: 'Send To Terminal',
    description: '向终端写入内容（stdin）。',
    whenToUse: '需要给 REPL 或交互式程序输入',
    whenNotToUse: '命令单次执行完就行就别建终端',
    permission: 'execute',
    // 步骤 1：stdin 写入已有会话，不新建文件路径。声明为 in_process 让
    //   Guard 知道它的语义已知（实际命令已在 terminal_create 时判定过）。
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['implement', 'verify'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId', 'data'],
      properties: {
        terminalId: { type: 'string', description: 'terminal_create 返回的 id' },
        data: { type: 'string', description: '写入内容（含 \n 表示回车）' },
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
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction: 'terminal 已退出；调 terminal_status 确认 alive，或重新 terminal_create',
        suggestedTool: 'terminal_status',
      },
    ],
    requiredCapabilities: ['terminals'],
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
    const reg = registryOf(ctx, ctx.sessionId);
    if (!reg) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: 'terminals service not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'terminals service is not assembled',
            retryable: false,
            details: { requiredCapability: 'terminals' },
          }),
        ),
      );
    }
    const t = reg.get(input.terminalId);
    if (!t?.proc || !t.alive) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: `terminal ${input.terminalId} not alive` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `terminal ${input.terminalId} is not alive`,
            retryable: false,
            nextAction:
              'Run terminal_status to confirm; if dead, run terminal_create again and re-send',
            suggestedTool: 'terminal_status',
            details: { terminalId: input.terminalId },
          }),
        ),
      );
    }
    t.proc.stdin?.write(input.data);
    return ok({ accepted: true, meta: emptyMeta() });
  },
};

export const terminalReadTool: Tool<TerminalReadInput, TerminalReadOutput> = {
  manifest: makeManifest({
    name: 'terminal_read',
    title: 'Read Terminal',
    description:
      '读取终端输出，支持 outputPriority (top/bottom/split)、skipCharCount、filter 正则。',
    whenToUse: '读取交互式程序输出（dev server 日志、REPL 响应）',
    permission: 'read',
    stages: ['implement', 'verify'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId'],
      properties: {
        terminalId: { type: 'string', description: 'terminal_create 返回的 id' },
        outputPriority: {
          type: 'string',
          enum: ['top', 'bottom', 'split'],
          description: 'top/bottom 取首尾 30 行；split 取首尾各一半',
        },
        skipCharCount: { type: 'number', description: '跳过 buffer 前 N 个字符（用于分页）' },
        filter: { type: 'string', description: '正则（每行匹配）；命中保留' },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '看最近 30 行',
        input: { terminalId: 't_xxx', outputPriority: 'bottom' },
      },
    ],
    requiredCapabilities: ['terminals'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    return ok({
      terminalId: i['terminalId'],
      outputPriority: (i['outputPriority'] as TerminalReadInput['outputPriority']) ?? 'bottom',
      skipCharCount: (i['skipCharCount'] as number | undefined) ?? 0,
      ...(i['filter'] !== undefined ? { filter: i['filter'] as string } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<TerminalReadOutput>> {
    const reg = registryOf(ctx, ctx.sessionId);
    if (!reg) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: 'terminals service not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'terminals service is not assembled',
            retryable: false,
            details: { requiredCapability: 'terminals' },
          }),
        ),
      );
    }
    const t = reg.get(input.terminalId);
    if (!t) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: `terminal ${input.terminalId} not found` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `terminal ${input.terminalId} not found in this session`,
            retryable: false,
            nextAction: 'Check terminalId; sessions do not share terminals',
            details: { terminalId: input.terminalId },
          }),
        ),
      );
    }
    let data = t.buffer;
    if (input.skipCharCount && input.skipCharCount > 0) data = data.slice(input.skipCharCount);
    if (input.filter) {
      try {
        // 不能带 g 标志：RegExp.test 会推进 lastIndex，导致逐行过滤时漏匹配
        const re = new RegExp(input.filter, 'm');
        data = data
          .split('\n')
          .filter((l) => re.test(l))
          .join('\n');
      } catch {
        // ignore bad regex
      }
    }
    const priority = input.outputPriority ?? 'bottom';
    const totalBuffered = t.buffer.length;
    let returned = data.length;
    if (priority === 'top') {
      const lines = data.split('\n');
      data = lines.slice(0, 30).join('\n');
      returned = data.length;
    } else if (priority === 'bottom') {
      const lines = data.split('\n');
      data = lines.slice(-30).join('\n');
      returned = data.length;
    } else {
      const half = Math.floor(data.length / 2);
      data = `${data.slice(0, half)}\n...[truncated]...\n${data.slice(-half)}`;
      returned = data.length;
    }
    const truncated = returned < totalBuffered;
    const meta = truncated
      ? truncatedMeta({
          totalItems: totalBuffered,
          returnedItems: returned,
          nextAction: 'Use skipCharCount / outputPriority=split to fetch other segments',
        })
      : emptyMeta();
    return ok({ data, remainingChars: totalBuffered - returned, meta });
  },
};

export const terminalStatusTool: Tool<TerminalStatusInput, TerminalStatusOutput> = {
  manifest: makeManifest({
    name: 'terminal_status',
    title: 'Terminal Status',
    description: '查询终端进程状态与退出码。',
    whenToUse: '检查后台 dev server / REPL 状态',
    whenNotToUse: '要看实际输出用 terminal_read',
    permission: 'read',
    stages: ['implement', 'verify'],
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
    examples: [
      {
        description: '看 dev server 是否还活着',
        input: { terminalId: 't_xxx' },
      },
    ],
    requiredCapabilities: ['terminals'],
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
    const reg = registryOf(ctx, ctx.sessionId);
    if (!reg) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: 'terminals service not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'terminals service is not assembled',
            retryable: false,
            details: { requiredCapability: 'terminals' },
          }),
        ),
      );
    }
    const t = reg.get(input.terminalId);
    if (!t) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: `terminal ${input.terminalId} not found` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `terminal ${input.terminalId} not found in this session`,
            retryable: false,
            details: { terminalId: input.terminalId },
          }),
        ),
      );
    }
    return ok({
      alive: t.alive,
      exitCode: t.exitCode,
      pid: t.pid,
      bufferedChars: t.buffer.length,
      meta: emptyMeta(),
    });
  },
};

export const terminalKillTool: Tool<TerminalKillInput, TerminalKillOutput> = {
  manifest: makeManifest({
    name: 'terminal_kill',
    title: 'Kill Terminal',
    description: '终止终端进程（默认 SIGTERM）。win32 上 taskkill /t /f 杀整棵进程树。',
    whenToUse: 'dev server 跑完需要关停 / 失控进程',
    whenNotToUse: '不要用 kill 去尝试关闭一个没起的 terminal',
    permission: 'execute',
    stages: ['implement', 'verify', 'cleanup'],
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
    examples: [
      {
        description: '干净关闭',
        input: { terminalId: 't_xxx', signal: 'SIGTERM' },
      },
    ],
    requiredCapabilities: ['terminals'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    return ok({
      terminalId: i['terminalId'],
      signal: (i['signal'] as TerminalKillInput['signal']) ?? 'SIGTERM',
    });
  },
  async execute(input, ctx): Promise<Result<TerminalKillOutput>> {
    const reg = registryOf(ctx, ctx.sessionId);
    if (!reg) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: 'terminals service not provided' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'terminals service is not assembled',
            retryable: false,
            details: { requiredCapability: 'terminals' },
          }),
        ),
      );
    }
    const t = reg.get(input.terminalId);
    if (!t?.proc || !t.alive) return ok({ killed: false, meta: emptyMeta() });
    killTree(t.proc, input.signal ?? 'SIGTERM');
    t.alive = false;
    return ok({ killed: true, meta: emptyMeta() });
  },
};

function appendBuf(state: TerminalState, chunk: string): void {
  state.buffer += chunk;
  if (state.buffer.length > state.maxBuffer) state.buffer = state.buffer.slice(-state.maxBuffer);
}

// shell:true 时直接子进程是 cmd.exe / sh，仅 kill 它会遗留真正的工作进程；
// win32 无信号语义（proc.kill('SIGKILL') 对已退出/无效句柄抛 EINVAL），改用 taskkill /t /f 结束整棵进程树。
function killTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (process.platform === 'win32') {
    if (pid == null) return;
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // ignore
    }
    return;
  }
  try {
    proc.kill(signal);
  } catch {
    // ignore
  }
}

// command 是「完整命令行」（含参数与引号），不能直接当可执行文件名 spawn（否则 ENOENT / 'file' cannot be empty）。
// 默认交给 shell（win32: cmd.exe /d /s /c；POSIX: /bin/sh -c）以保留管道、重定向、&& 等语义；
// 唯一例外是 win32 上的多行命令：cmd.exe 按行解析，跨行引号字符串会被截断，故降级为 argv 直启。
function spawnTerminal(command: string, options: SpawnOptions): ChildProcess {
  if (/[\r\n]/.test(command) && process.platform === 'win32') {
    const argv = splitArgv(command);
    if (argv.length > 0) {
      const [file, ...args] = argv;
      return spawn(file ?? command, args, options);
    }
    return spawn(command.replace(/[\r\n]+/g, ' '), { ...options, shell: true });
  }
  return spawn(command, { ...options, shell: true });
}

const SHELL_METACHAR = /[|&<>()$*?;^%!]/;
const ARGV_WHITESPACE = /[ \t\r\n]/;

interface ArgvScanState {
  args: string[];
  cur: string;
  started: boolean;
  quote: string;
  escaped: boolean;
}

// 按 POSIX / CommandLineToArgvW 兼容的引号规则把完整命令行切成 argv。
// 返回空数组表示引号外出现了 shell 元字符，该行命令必须交给 shell 解释。
function splitArgv(command: string): string[] {
  const st: ArgvScanState = { args: [], cur: '', started: false, quote: '', escaped: false };
  for (const ch of command) {
    if (!stepArgv(st, ch)) return [];
  }
  flushArgv(st);
  return st.args;
}

function stepArgv(st: ArgvScanState, ch: string): boolean {
  if (st.escaped) {
    st.escaped = false;
  } else if (st.quote) {
    if (ch === st.quote) {
      st.quote = '';
      return true;
    }
    if (ch === '\\' && st.quote === '"') {
      st.escaped = true;
      return true;
    }
  } else if (ch === '"' || ch === "'") {
    st.quote = ch;
    st.started = true;
    return true;
  } else if (ch === '\\') {
    st.escaped = true;
    return true;
  } else if (ARGV_WHITESPACE.test(ch)) {
    flushArgv(st);
    return true;
  } else if (SHELL_METACHAR.test(ch)) {
    return false;
  }
  st.cur += ch;
  st.started = true;
  return true;
}

function flushArgv(st: ArgvScanState): void {
  if (!st.started) return;
  st.args.push(st.cur);
  st.cur = '';
  st.started = false;
}
