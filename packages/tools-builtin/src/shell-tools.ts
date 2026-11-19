import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';
import {
  err,
  ok,
  type Result,
  type TodoPatchItemInput,
  type TodoWriteItemInput,
  type Tool,
  ToolExecutionError,
  ToolServiceUnavailableError,
  ToolValidationError,
  unpackRawArgs,
  type WorkingMemoryServiceHandle,
} from '@shanhai/contracts';
import { buildChildEnv, classifyUntrustedInput, createIsolatedHome } from '@shanhai/guard';
import type { ScratchpadWriteInput } from './manifest.ts';
import {
  type AskUserInput,
  type AskUserOutput,
  commandSchema,
  emptyMeta,
  type FinishRunInput,
  type FinishRunOutput,
  makeManifest,
  mkToolError,
  type ReportProgressInput,
  type ReportProgressOutput,
  type RunCommandInput,
  type RunCommandOutput,
  type RunCommandShell,
  type ScratchpadWriteOutput,
  type TodoPatchInput,
  type TodoPatchOutput,
  type TodoReadInput,
  type TodoReadOutput,
  type TodoWriteInput,
  type TodoWriteOutput,
  truncatedMeta,
  withToolError,
} from './manifest.ts';

/** 同步 run_command 输出截断阈值（字节）。超出后写入 artifact store（若装配）。 */
const RUN_CMD_INLINE_LIMIT = 32 * 1024;

const execFileP = promisify(execFile);

/**
 * 用 L0/L1 策略构造子进程 env 并执行。
 *
 * L1（命令引入了无法审查的外部代码，如 npm install / npx / curl|sh）会额外挂一个
 *   一次性隔离 HOME：`.npmrc` / `.gitconfig` 指向临时目录，避免把用户 registry token
 *   暴露给 postinstall 脚本；命令结束后目录即删。
 * 非 L1 只做白名单 + 密钥剥离，不隔离 HOME（大量 Windows 工具缺 APPDATA 会直接失败）。
 */
async function withChildEnv<T>(
  command: string,
  run: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const isolated = classifyUntrustedInput(command).untrusted ? createIsolatedHome() : null;
  try {
    const { env } = buildChildEnv(isolated === null ? {} : { isolatedHome: isolated.path });
    return await run(env);
  } finally {
    isolated?.dispose();
  }
}

const SHELL_KINDS: readonly RunCommandShell[] = ['auto', 'cmd', 'powershell', 'bash', 'sh'];

function isShellKind(value: unknown): value is RunCommandShell {
  return typeof value === 'string' && (SHELL_KINDS as readonly string[]).includes(value);
}

export interface ResolvedShell {
  kind: Exclude<RunCommandShell, 'auto'>;
  file: string;
  args: string[];
}

// Windows 上模型经常混用三种方言：cmd（dir/findstr）、PowerShell（Get-ChildItem）、
//   POSIX（grep/ls/2>/dev/null）。默认保持 cmd 语义；明显 PowerShell 写法切 PowerShell，
//   POSIX 写法在检测到 Git Bash 时切 bash；否则仍是 cmd（错误信息里能看到 shell 类型）。
const POWERSHELL_MARKERS =
  /(?:^|[|;&]\s*)(?:Get-[A-Za-z]+|Set-[A-Za-z]+|Select-(?:Object|String)|Where-Object|ForEach-Object|Write-Output|Test-Path|Get-ChildItem|Get-Content|Get-Item|Get-Location|\$env:|\[Console\]::)/;

const POSIX_MARKERS =
  /\b(?:grep|sed|awk|head|tail|ls|cat|find|which|bash|sh|rm|mv|cp|chmod|touch|mkdir|xargs)\b|2>\/dev\/null/;

let cachedBashPath: string | null | undefined;

function findGitBash(): string | null {
  if (cachedBashPath !== undefined) return cachedBashPath;
  const roots = [
    process.env['ProgramFiles'] ?? 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    process.env['LOCALAPPDATA'] ? join(process.env['LOCALAPPDATA'], 'Programs') : '',
  ].filter((p) => p.length > 0);
  cachedBashPath =
    roots.map((root) => join(root, 'Git', 'bin', 'bash.exe')).find((p) => existsSync(p)) ?? null;
  return cachedBashPath;
}

/**
 * 把「命令 + 期望方言」解析成可直接 execFile 的 shell 调用。
 *   导出供单测覆盖；实际执行路径与它保持同一份逻辑。
 *   bashHint 仅用于测试注入；不传时自动探测 Git Bash。
 */
export function resolveShell(
  command: string,
  requested: RunCommandShell = 'auto',
  platform: NodeJS.Platform = process.platform,
  bashHint?: string | null,
): ResolvedShell {
  const bash = bashHint === undefined ? findGitBash() : bashHint;

  if (platform !== 'win32') {
    const kind = requested === 'bash' ? 'bash' : 'sh';
    const file = kind === 'bash' ? 'bash' : '/bin/sh';
    return { kind, file, args: ['-c', command] };
  }

  const comspec = process.env['ComSpec'] ?? 'cmd.exe';
  const kind: Exclude<RunCommandShell, 'auto'> =
    requested !== 'auto'
      ? requested
      : POWERSHELL_MARKERS.test(command)
        ? 'powershell'
        : bash !== null && POSIX_MARKERS.test(command)
          ? 'bash'
          : 'cmd';

  if (kind === 'powershell') {
    const root = process.env['SystemRoot'] ?? 'C:\\Windows';
    const bundled = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const file = existsSync(bundled) ? bundled : 'powershell.exe';
    // UTF-8：Windows PowerShell 默认按控制台代码页输出，中文路径/内容会变乱码。
    const script =
      `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ` +
      `$OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
    return { kind, file, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script] };
  }
  if (kind === 'bash' || kind === 'sh') {
    if (kind === 'bash') {
      return { kind, file: bash ?? 'bash.exe', args: ['-c', command] };
    }
    return { kind, file: 'sh.exe', args: ['-c', command] };
  }
  // cmd：中文命令先切 UTF-8 代码页，否则 findstr/dir 输出按 GBK 编码，Node 按 UTF-8 解码成乱码。
  const cmdText = /[^\u0020-\u007E\r\n\t]/.test(command) ? `chcp 65001>nul & ${command}` : command;
  return { kind: 'cmd', file: comspec, args: ['/d', '/s', '/c', cmdText] };
}

/** 最小面的 artifact store 接口；runtime 在 bootstrap 时挂到 ctx.services.artifacts。 */
interface ArtifactStoreLike {
  put(input: {
    sessionId: string;
    runId: string;
    toolCallId: string;
    toolName: string;
    content: string;
    mimeType: 'text/plain' | 'application/json' | 'image/png';
  }): Promise<{ artifactId: string }>;
}

function getArtifactStore(ctx: { services: { artifacts?: unknown } }): ArtifactStoreLike | null {
  const a = ctx.services.artifacts;
  if (
    a &&
    typeof a === 'object' &&
    'put' in (a as Record<string, unknown>) &&
    typeof (a as { put: unknown }).put === 'function'
  ) {
    return a as ArtifactStoreLike;
  }
  return null;
}

export const runCommandTool: Tool<RunCommandInput, RunCommandOutput> = {
  manifest: makeManifest({
    name: 'run_command',
    title: 'Run Command',
    description:
      'Run a shell command. blocking=true (default) waits and returns stdout/stderr (truncated to 32 KiB, then externalized to an artifact with an artifact_read hint appended to stdout). blocking=false starts the process in background and returns processId (use OS tools like ps / taskkill to manage it, or use terminal_create instead for an inspectable session). On Windows the default shell is cmd.exe: use cmd syntax (dir / findstr) or pass shell="powershell" / shell="bash". Prefer the cwd argument over `cd` inside the command. For destructive commands or tier=execute without an allow rule, the user is asked to allow — call ask_user first to confirm intent.',
    whenToUse:
      'Run shell commands (tests, builds, linters, one-off scripts) when no dedicated tool fits (e.g. git_*, test_analyze, project_verify). 一次性远程执行（ssh host "cmd" / scp）也直接用 run_command —— 管道模式下命令结束即退出并返回输出，不会产生需要管理的终端会话',
    whenNotToUse:
      'Persistent interactive sessions (REPL, dev server) → use terminal_create; multi-step or structured verification → use project_verify / test_analyze; read-only file content → use read_file / grep',
    permission: 'execute',
    // 步骤 1：shell 命令的副作用写在命令文本里，由 Guard 的命令语义解析器
    //   （execution-plan.planShell）处理，effects 只补充 cwd 这一项。
    effects: [{ kind: 'read', scope: 'workspace', path: '$workspace' }],
    stages: ['implement', 'verify'],
    tags: ['shell'],
    concurrencySafe: false,
    externalizesResult: true,
    cost: { tier: 'medium', estOutputBytes: 4096, typicalDurationMs: 5_000 },
    schema: {
      type: 'object',
      required: ['command'],
      additionalProperties: false,
      properties: {
        command: commandSchema(),
        cwd: { type: 'string', description: '工作目录（默认 workspaceRoot）' },
        timeoutMs: {
          type: 'number',
          minimum: 1,
          maximum: 600_000,
          description: '同步模式超时（默认 30_000ms；最长 600_000ms = 10min）',
        },
        blocking: {
          type: 'boolean',
          // B3a: 明确推荐"需要交互 / 后续 inspect 时改用 terminal_create"，
          //   run_command(blocking=false) 留下的 processId 当前 backend 不能 inspect / kill。
          description:
            'true (default): wait and return stdout/stderr. false: start in background and return processId (use OS tools like ps / taskkill to manage it). For an inspectable / killable background process, prefer terminal_create over blocking=false.',
        },
        shell: {
          type: 'string',
          enum: ['auto', 'cmd', 'powershell', 'bash', 'sh'],
          description:
            'Shell dialect. auto (default): cmd on Windows, /bin/sh on POSIX; PowerShell cmdlets auto-select powershell. Use powershell/bash explicitly when the command uses that syntax.',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '跑一个测试',
        input: { command: 'pnpm test', cwd: '/repo', timeoutMs: 60_000 },
      },
      {
        description: '后台启动 dev server',
        input: { command: 'pnpm dev', blocking: false },
      },
    ],
    failureRecovery: [
      // S3/A2/A4: 把每类错误码的恢复路径写齐 + 关联 suggestedTool
      {
        errorCode: 'E_TOOL_TIMEOUT',
        nextAction:
          'Increase timeoutMs, or re-run with blocking=false to start the process in background and poll output separately',
        suggestedTool: 'run_command',
      },
      {
        errorCode: 'E_PERMISSION_DENIED',
        nextAction:
          'Command was denied by a permission rule. Use ask_user to ask the user to add an allow rule (specify the exact command pattern) or enable yolo for this workspace, then re-run',
        suggestedTool: 'ask_user',
      },
      {
        errorCode: 'E_PERMISSION_REQUIRED',
        nextAction:
          'Tool needs user confirmation (no allow rule / yolo). Use ask_user to ask the user how to proceed: allow once, add allow rule, or cancel',
        suggestedTool: 'ask_user',
      },
      {
        errorCode: 'E_PERMISSION_TIMEOUT',
        nextAction:
          'The permission prompt timed out (nobody answered — this is NOT an explicit denial). Re-run the same command once so a fresh prompt appears; if it still times out, switch to a read-only command. Do not ask the user the same question via ask_user',
        suggestedTool: 'run_command',
      },
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction:
          'A required runtime service is not provided. If you were trying a long-running interactive process, switch to run_command (synchronous) instead',
        suggestedTool: 'run_command',
      },
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction:
          'Command exited with a non-zero status. If the command is destructive, narrow its scope. If output was truncated, use artifact_read with the artifactId from the previous truncated response',
      },
      {
        errorCode: 'E_TOOL_VALIDATION',
        nextAction:
          'Fix input: command must be a non-empty shell string; cwd must be a path inside the workspace; timeoutMs must be in 1..600000',
      },
    ],
    conflictsWith: ['terminal_create'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    // 兜底：非规范网关可能把整包 args 塞进 __raw（且可能绕过 ToolPipeline 直接调）。
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['command'] !== 'string')
      return err(new ToolValidationError({ message: 'command required' }));
    return {
      ok: true,
      value: {
        command: i['command'] as string,
        ...(typeof i['cwd'] === 'string' ? { cwd: i['cwd'] as string } : {}),
        ...(typeof i['timeoutMs'] === 'number' ? { timeoutMs: i['timeoutMs'] as number } : {}),
        ...(typeof i['blocking'] === 'boolean' ? { blocking: i['blocking'] as boolean } : {}),
        ...(isShellKind(i['shell']) ? { shell: i['shell'] } : {}),
      },
    };
  },
  async execute(input, ctx): Promise<Result<RunCommandOutput>> {
    const start = Date.now();
    const timeout = input.timeoutMs ?? 30_000;
    const blocking = input.blocking ?? true;
    // 相对 cwd 以 workspaceRoot 为基准解析：直接透传相对路径会被 Node 按
    //   宿主进程 cwd 解析，导致命令在错误的项目里执行（「绑定目录」失效）。
    const cwd = resolvePath(ctx.workspaceRoot, input.cwd ?? '.');

    if (!blocking) {
      // S1: 后台启动 — 用独立的 processId 字段（不再用 'pid:xxx' 拼到 artifactId）。
      //   之前把 PID 当 artifactId 会让 LLM 用 artifact_read 读它然后 E_TOOL_NOT_FOUND。
      //   现在 processId 与 artifactId 类型上分得开，LLM 不可能互串。
      //   后续 W4-B3 会把这里 delegate 到 terminal_create，让 processId 可被
      //   terminal_status / terminal_kill 直接 inspect / kill。
      const shell = resolveShell(input.command, input.shell);
      // 后台进程存活期不确定，不做隔离 HOME（命令结束后删目录会破坏仍在跑的进程），
      //   但仍走白名单 + 密钥剥离，避免它继承宿主全部凭据。
      const { env } = buildChildEnv();
      const child = spawn(shell.file, shell.args, {
        cwd,
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      return ok({
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - start,
        ...(child.pid != null ? { processId: child.pid } : {}),
        meta: {
          truncated: false,
          ...(child.pid != null ? { totalItems: child.pid, returnedItems: child.pid } : {}),
          nextAction:
            child.pid != null
              ? `Process started in background with processId=${child.pid}. Use OS tools (ps / taskkill) to inspect or kill it. To get an inspectable terminal session instead, use terminal_create.`
              : 'Process started in background (pid unavailable). Use terminal_create to manage the process interactively.',
        },
      });
    }

    try {
      const shell = resolveShell(input.command, input.shell);
      const { stdout, stderr } = await withChildEnv(input.command, (env) =>
        execFileP(shell.file, shell.args, {
          cwd,
          env,
          timeout,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        }),
      );
      const durationMs = Date.now() - start;
      const stdOutBytes = Buffer.byteLength(stdout, 'utf-8');
      const stdErrBytes = Buffer.byteLength(stderr, 'utf-8');
      const truncated = stdOutBytes > RUN_CMD_INLINE_LIMIT || stdErrBytes > RUN_CMD_INLINE_LIMIT;

      if (truncated) {
        const store = getArtifactStore(ctx);
        if (store) {
          const combined = `# stdout (${stdOutBytes} bytes)\n${stdout}\n# stderr (${stdErrBytes} bytes)\n${stderr}\n`;
          const handle = await store.put({
            sessionId: String(ctx.sessionId),
            runId: String(ctx.runId),
            toolCallId: String(ctx.toolCallId),
            toolName: 'run_command',
            content: combined,
            mimeType: 'text/plain',
          });
          return ok({
            exitCode: 0,
            stdout: stdout.slice(0, RUN_CMD_INLINE_LIMIT),
            stderr: stderr.slice(0, RUN_CMD_INLINE_LIMIT),
            durationMs,
            meta: truncatedMeta({
              totalItems: stdOutBytes + stdErrBytes,
              returnedItems: RUN_CMD_INLINE_LIMIT,
              nextAction:
                'Output externalized; use artifact_read to fetch the full stdout / stderr',
              artifactId: handle.artifactId,
            }),
          });
        }
        // 没有 artifact store —— 仍要 truncated 提示，否则模型误判
        return ok({
          exitCode: 0,
          stdout: stdout.slice(0, RUN_CMD_INLINE_LIMIT),
          stderr: stderr.slice(0, RUN_CMD_INLINE_LIMIT),
          durationMs,
          meta: truncatedMeta({
            totalItems: stdOutBytes + stdErrBytes,
            returnedItems: RUN_CMD_INLINE_LIMIT,
            nextAction:
              'Output truncated; the runtime has no artifact store so the rest is lost. Re-run with smaller scope or pipe through head / tail',
          }),
        });
      }
      return ok({
        exitCode: 0,
        stdout,
        stderr,
        durationMs,
        meta: emptyMeta(),
      });
    } catch (e) {
      const err_ = e as { stdout?: string; stderr?: string; code?: number; message: string };
      // execFileP 在超时 / 退出非 0 时 reject；用 error.code 区分 timeout
      const isTimeout = (e as { killed?: boolean; signal?: string }).killed === true;
      const execCode = typeof err_.code === 'number' ? err_.code : 1;
      const stdout = err_.stdout ?? '';
      const stderr = err_.stderr ?? err_.message;
      if (isTimeout) {
        return err(
          withToolError(
            new ToolExecutionError({ message: `command timed out after ${timeout}ms` }),
            mkToolError({
              toolErrorCode: 'timeout',
              message: `command timed out after ${timeout}ms`,
              retryable: false,
              nextAction:
                'Increase timeoutMs, or run the command in the background and tail output via terminal_*',
              suggestedTool: 'terminal_create',
              details: { timeoutMs: timeout, command: input.command },
            }),
          ),
        );
      }
      // 非 0 退出码：仍按 ok 返（exitCode 字段足够），但 stdout/stderr 超大时也走 artifact
      const stdOutBytes = Buffer.byteLength(stdout, 'utf-8');
      const stdErrBytes = Buffer.byteLength(stderr, 'utf-8');
      const truncated = stdOutBytes > RUN_CMD_INLINE_LIMIT || stdErrBytes > RUN_CMD_INLINE_LIMIT;
      if (truncated) {
        const store = getArtifactStore(ctx);
        if (store) {
          const combined = `# stdout (${stdOutBytes} bytes)\n${stdout}\n# stderr (${stdErrBytes} bytes)\n${stderr}\n`;
          const handle = await store.put({
            sessionId: String(ctx.sessionId),
            runId: String(ctx.runId),
            toolCallId: String(ctx.toolCallId),
            toolName: 'run_command',
            content: combined,
            mimeType: 'text/plain',
          });
          return ok({
            exitCode: execCode,
            stdout: stdout.slice(0, RUN_CMD_INLINE_LIMIT),
            stderr: stderr.slice(0, RUN_CMD_INLINE_LIMIT),
            durationMs: Date.now() - start,
            meta: truncatedMeta({
              totalItems: stdOutBytes + stdErrBytes,
              returnedItems: RUN_CMD_INLINE_LIMIT,
              nextAction: 'Use artifact_read to fetch the full output',
              artifactId: handle.artifactId,
            }),
          });
        }
      }
      return ok({
        exitCode: execCode,
        stdout,
        stderr,
        durationMs: Date.now() - start,
        meta: emptyMeta(),
      });
    }
  },
};

// SPEC §7.3 / §19 M1-13 / M3-08 — todo_write + scratchpad_write 持久化路径
//
// §7.3 工作记忆四组件（Scratchpad / TodoStore / FileTouchSet / OpenQuestions）
//   中可被工具直接写入的是 Scratchpad 与 TodoStore。本文件覆盖二者。
//
// §0.4 + ADR-0018：占位必须物理删除。两处模块级 Map（todoStore / scratchpadStore）
//   在审计快照 §4 中被列为"内存 Map，进程重启即丢"——是占位。
//   现改为"ctx.services.working 注入 + 缺失必抛"，runtime 装配（M1-21/M5-*）
//   把 kernel.WorkingMemoryService（或 storage.WorkingMemoryRepository 的等价包装）
//   挂到 ctx.services.working。工具侧不直接依赖 kernel（防循环），与 memory_*
//   同型。
//
// §0.4 + QQ-0006(b) 教训：无 service 时**绝不**退回内存 Map——必须显式抛错。
//   单元测试可注入 Stub；e2e / runtime 必须保证装配到位。
import type { TodoListItem, TodoProgress, TodoStatus } from '@shanhai/contracts';
import { tallyTodoProgress } from '@shanhai/contracts';

// ── WorkingMemory 服务接口（避免循环依赖 §3.2）─────────
//   runtime 在 ToolPipeline 装配时挂到 ctx.services.working。
//   与 memory-tools.ts 中 MemoryServiceHandle 同型。
//   A-3 / ADR-0024：TodoWriteItemInput / WorkingMemoryServiceHandle 已迁到 contracts/tool.ts（§3.2），
//   工具侧直接 import contracts 版本（消除本地重复定义）。
//   P0-1：接口新增 listTodos，todo_write 回显进度、todo_read 读回全量清单都依赖它。
export function getWorkingMemoryService(ctx: {
  services: { working?: WorkingMemoryServiceHandle };
}): WorkingMemoryServiceHandle | null {
  const svc = ctx.services.working;
  if (
    svc &&
    typeof svc === 'object' &&
    'replaceTodos' in svc &&
    'listTodos' in svc &&
    'upsertScratchpad' in svc
  ) {
    return svc as WorkingMemoryServiceHandle;
  }
  return null;
}

/** 清单写入上限（防止模型一次性灌入超长清单把 prompt / DB 撑爆）。 */
export const TODO_MAX_ITEMS = 50;
/** 单条 content 上限；注入视图按 200 截断，存储侧保持一致。 */
export const TODO_MAX_CONTENT_CHARS = 200;
/** Scratchpad 单条上限（§7.3；与 kernel WorkingMemoryService 的校验一致）。 */
export const SCRATCHPAD_MAX_CHARS = 300;

/** 按工具侧状态统计清单进度（todo_write / todo_read 共用）。 */
export function computeTodoProgress(
  items: readonly { status: TodoListItem['status'] }[],
): TodoProgress {
  return tallyTodoProgress(items);
}

// §7.3 TodoStatus 契约（kernel/storage 用 done/cancelled）vs 工具入参（completed）的桥接：
//   工具入参保留 'completed' 以保 API 稳定；运行时由 kernel.WorkingMemoryService 接管
//   'completed'→'done' 的转换（§7.3 / §7.6）。本函数在工具层暴露最小可重用的桥接
//   供 adapter / runtime 装配调用，避免重复实现。
export function toCanonicalTodoStatus(s: TodoWriteItemInput['status']): TodoStatus {
  return s === 'completed' ? 'done' : s;
}

export const todoWriteTool: Tool<TodoWriteInput, TodoWriteOutput> = {
  manifest: makeManifest({
    name: 'todo_write',
    title: 'Write Todo List',
    description:
      '维护结构化任务清单：items 覆盖待办工作集（pending / in_progress），已完成项默认作为历史保留。',
    whenToUse: '需要追踪子任务进度时',
    whenNotToUse: '临时草稿用 scratchpad_write；只想看清单用 todo_read',
    permission: 'read',
    // 步骤 1：走 WorkingMemoryService（内存），不触碰工作区文件
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'implement', 'verify', 'cleanup'],
    tags: ['todo'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          description: `工作集列表（覆盖 pending / in_progress；最多 ${TODO_MAX_ITEMS} 条，传 [] 表示清空工作集）`,
          items: {
            type: 'object',
            required: ['content', 'status', 'priority'],
            properties: {
              id: { type: 'string', description: '可省略；缺省按序号生成（todo-1、todo-2…）' },
              content: {
                type: 'string',
                description: `任务描述（≤ ${TODO_MAX_CONTENT_CHARS} 字）`,
              },
              status: {
                type: 'string',
                description: 'pending / in_progress / completed / cancelled（这次不做了）',
                enum: ['pending', 'in_progress', 'completed', 'cancelled'],
              },
              priority: { type: 'string', enum: ['low', 'medium', 'high'] },
            },
          },
        },
        pruneCompleted: {
          type: 'boolean',
          description: 'true → 连同已完成/已取消历史一起清空；缺省 false 保留历史',
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '开新任务',
        input: {
          items: [{ id: '1', content: 'set up tools', status: 'in_progress', priority: 'high' }],
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction:
          'todo_write needs the runtime WorkingMemoryService; skip it in this runtime or finish_run',
        suggestedTool: 'finish_run',
      },
    ],
    requiredCapabilities: ['working'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (!Array.isArray(i['items']))
      return err(new ToolValidationError({ message: 'items must be array' }));
    if (i['items'].length > TODO_MAX_ITEMS) {
      return err(
        new ToolValidationError({
          message: `items exceeds limit ${TODO_MAX_ITEMS} (got ${i['items'].length})`,
        }),
      );
    }
    const items: TodoWriteInput['items'] = [];
    const seenIds = new Set<string>();
    let inProgressCount = 0;
    for (let idx = 0; idx < i['items'].length; idx += 1) {
      const raw = i['items'][idx];
      if (!raw || typeof raw !== 'object') {
        return err(new ToolValidationError({ message: `items[${idx}] must be object` }));
      }
      const it = raw as Record<string, unknown>;
      if (typeof it['content'] !== 'string' || it['content'].trim() === '') {
        return err(new ToolValidationError({ message: `items[${idx}].content required` }));
      }
      const content = it['content'].trim();
      if (content.length > TODO_MAX_CONTENT_CHARS) {
        return err(
          new ToolValidationError({
            message: `items[${idx}].content exceeds ${TODO_MAX_CONTENT_CHARS} chars (got ${content.length})`,
          }),
        );
      }
      const status = it['status'];
      if (
        status !== 'pending' &&
        status !== 'in_progress' &&
        status !== 'completed' &&
        status !== 'cancelled'
      ) {
        return err(
          new ToolValidationError({
            message: `items[${idx}].status must be pending/in_progress/completed/cancelled`,
          }),
        );
      }
      const priority = it['priority'];
      if (priority !== 'low' && priority !== 'medium' && priority !== 'high') {
        return err(
          new ToolValidationError({ message: `items[${idx}].priority must be low/medium/high` }),
        );
      }
      // 模型经常漏 id：id 只是工作记忆的主键，缺省按序号补齐即可，不必让整次工具失败
      const id =
        typeof it['id'] === 'string' && it['id'].trim() !== ''
          ? it['id'].trim()
          : `todo-${idx + 1}`;
      // 重复 id 会被 repo 的 ON CONFLICT 静默合并，导致 count 与实际存储数不一致
      if (seenIds.has(id)) {
        return err(new ToolValidationError({ message: `duplicate item id: ${id}` }));
      }
      seenIds.add(id);
      if (status === 'in_progress') inProgressCount += 1;
      items.push({ id, content, status, priority });
    }
    if (inProgressCount > 1) {
      return err(
        new ToolValidationError({
          message: `at most one item may be in_progress (got ${inProgressCount})`,
        }),
      );
    }
    const prune = i['pruneCompleted'];
    if (prune !== undefined && typeof prune !== 'boolean') {
      return err(new ToolValidationError({ message: 'pruneCompleted must be boolean' }));
    }
    return ok({ items, ...(prune === undefined ? {} : { pruneCompleted: prune }) });
  },
  async execute(input, ctx): Promise<Result<TodoWriteOutput>> {
    const svc = getWorkingMemoryService(ctx);
    if (!svc) {
      return err(
        withToolError(
          new ToolServiceUnavailableError({
            message:
              'working memory service not available; todo_write requires runtime assembly (M1-21/M5-*)',
          }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message:
              'working memory service is not assembled; todo_write cannot run in this runtime',
            retryable: false,
            nextAction:
              'Skip todo_write in this runtime, or ask the user to enable working-memory service',
            details: { requiredCapability: 'working' },
          }),
        ),
      );
    }
    svc.replaceTodos(
      ctx.sessionId,
      input.items,
      input.pruneCompleted === undefined ? {} : { pruneCompleted: input.pruneCompleted },
    );
    // P0-4：回显全量进度（含被保留的已完成历史），模型据此确认写入结果而无需再猜
    const progress = computeTodoProgress(svc.listTodos(ctx.sessionId));
    return ok({ count: input.items.length, progress, meta: emptyMeta() });
  },
};

// 方案 A：增量状态机。一次 todo_write 建计划，之后用 todo_patch 按 id 推进，
//   避免每轮整表回写（旧的「最后批量写」会让 UI 只看到最后一次变化）。
export const todoPatchTool: Tool<TodoPatchInput, TodoPatchOutput> = {
  manifest: makeManifest({
    name: 'todo_patch',
    title: 'Patch Todo Status',
    description:
      '按 id 增量更新任务状态：开始做某项标 in_progress，完成后立即标 completed，再推进下一项。',
    whenToUse: '已有计划，只需推进某项状态时（每次只改发生变化的那几项）',
    whenNotToUse: '新建 / 重排计划用 todo_write；只读清单用 todo_read',
    permission: 'read',
    // 走 WorkingMemoryService（内存），不触碰工作区文件
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['todo'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['patches'],
      properties: {
        patches: {
          type: 'array',
          description: `要更新的条目（最多 ${TODO_MAX_ITEMS} 条；只传 id + 新状态）`,
          items: {
            type: 'object',
            required: ['id', 'status'],
            properties: {
              id: { type: 'string', description: 'todo_write / 注入块里显示的条目 id' },
              status: {
                type: 'string',
                description: 'pending / in_progress / completed / cancelled',
                enum: ['pending', 'in_progress', 'completed', 'cancelled'],
              },
            },
          },
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '开始下一项',
        input: {
          patches: [
            { id: 'todo-1', status: 'completed' },
            { id: 'todo-2', status: 'in_progress' },
          ],
        },
      },
    ],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction:
          'todo_patch needs the runtime WorkingMemoryService; skip it in this runtime or finish_run',
        suggestedTool: 'finish_run',
      },
    ],
    requiredCapabilities: ['working'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (!Array.isArray(i['patches']))
      return err(new ToolValidationError({ message: 'patches must be array' }));
    if (i['patches'].length === 0) {
      return err(new ToolValidationError({ message: 'patches must not be empty' }));
    }
    if (i['patches'].length > TODO_MAX_ITEMS) {
      return err(
        new ToolValidationError({
          message: `patches exceeds limit ${TODO_MAX_ITEMS} (got ${i['patches'].length})`,
        }),
      );
    }
    const patches: TodoPatchItemInput[] = [];
    const seenIds = new Set<string>();
    let inProgressCount = 0;
    for (let idx = 0; idx < i['patches'].length; idx += 1) {
      const raw = i['patches'][idx];
      if (!raw || typeof raw !== 'object') {
        return err(new ToolValidationError({ message: `patches[${idx}] must be object` }));
      }
      const it = raw as Record<string, unknown>;
      if (typeof it['id'] !== 'string' || it['id'].trim() === '') {
        return err(new ToolValidationError({ message: `patches[${idx}].id required` }));
      }
      const id = it['id'].trim();
      if (seenIds.has(id)) {
        return err(new ToolValidationError({ message: `duplicate item id: ${id}` }));
      }
      seenIds.add(id);
      const status = it['status'];
      if (
        status !== 'pending' &&
        status !== 'in_progress' &&
        status !== 'completed' &&
        status !== 'cancelled'
      ) {
        return err(
          new ToolValidationError({
            message: `patches[${idx}].status must be pending/in_progress/completed/cancelled`,
          }),
        );
      }
      if (status === 'in_progress') inProgressCount += 1;
      patches.push({ id, status });
    }
    if (inProgressCount > 1) {
      return err(
        new ToolValidationError({
          message: `at most one item may be in_progress (got ${inProgressCount})`,
        }),
      );
    }
    return ok({ patches });
  },
  async execute(input, ctx): Promise<Result<TodoPatchOutput>> {
    const svc = getWorkingMemoryService(ctx);
    if (!svc || typeof svc.patchTodos !== 'function') {
      return err(
        withToolError(
          new ToolServiceUnavailableError({
            message:
              'working memory service (patchTodos) not available; todo_patch requires runtime assembly',
          }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message:
              'working memory service is not assembled; todo_patch cannot run in this runtime',
            retryable: false,
            nextAction: 'Use todo_write instead, or ask the user to enable working-memory service',
            details: { requiredCapability: 'working' },
          }),
        ),
      );
    }
    try {
      svc.patchTodos(ctx.sessionId, input.patches);
    } catch (e) {
      // 未知 id / 多个 in_progress 等由 kernel 服务 fail-loud；回灌模型让它改用 todo_write。
      return err(new ToolExecutionError({ message: (e as Error).message }));
    }
    const progress = computeTodoProgress(svc.listTodos(ctx.sessionId));
    return ok({ updated: input.patches.length, progress, meta: emptyMeta() });
  },
};

// §7.3 TodoStore 读回（P0-1）：注入视图只给「前 N 条 + 统计」，模型需要全量时调本工具。
export const todoReadTool: Tool<TodoReadInput, TodoReadOutput> = {
  manifest: makeManifest({
    name: 'todo_read',
    title: 'Read Todo List',
    description: '读取完整任务清单（含已完成 / 已取消历史）与进度统计。',
    whenToUse: '注入块提示清单未展示完整、或需要确认当前任务状态时',
    whenNotToUse: '修改清单用 todo_write',
    permission: 'read',
    // 纯读取，不触碰工作区文件
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['todo'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', properties: {} },
    origin: 'builtin',
    examples: [{ description: '读回完整清单', input: {} }],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction:
          'todo_read needs the runtime WorkingMemoryService; skip it in this runtime or finish_run',
        suggestedTool: 'finish_run',
      },
    ],
    requiredCapabilities: ['working'],
  }),
  validate(input) {
    if (input !== undefined && input !== null && typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    return ok({} as TodoReadInput);
  },
  async execute(_input, ctx): Promise<Result<TodoReadOutput>> {
    const svc = getWorkingMemoryService(ctx);
    if (!svc) {
      return err(
        withToolError(
          new ToolServiceUnavailableError({
            message:
              'working memory service not available; todo_read requires runtime assembly (M1-21/M5-*)',
          }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message:
              'working memory service is not assembled; todo_read cannot run in this runtime',
            retryable: false,
            nextAction:
              'Skip todo_read in this runtime, or ask the user to enable working-memory service',
            details: { requiredCapability: 'working' },
          }),
        ),
      );
    }
    const items = svc.listTodos(ctx.sessionId);
    return ok({ items, progress: computeTodoProgress(items), meta: emptyMeta() });
  },
};

/**
 * 模型自带的"其他 / other / 以上都不是"会被 UI 固定追加的同名项覆盖，
 *   这里直接过滤，避免同一问题出现两个"其他"。
 */
const CUSTOM_OPTION_LABEL = /^(?:其他|其它|other|others|以上都不是|以上皆非|none of the above)$/i;

function stripCustomOptions(questions: AskUserInput['questions']): AskUserInput['questions'] {
  return questions.map((q) => ({
    ...q,
    options: (Array.isArray(q.options) ? q.options : []).filter(
      (o) => !CUSTOM_OPTION_LABEL.test(String(o?.label ?? '').trim()),
    ),
  }));
}

/**
 * ask_user 参数归一化（真实日志：36 次 `questions must be array`）。
 *   兼容三种模型/网关形态：
 *     1. 标准：questions = [{...}]
 *     2. 单问题对象：{questions: {question, header, options, multiSelect}} 或直接扁平对象
 *     3. 字符串：questions = "[{...}]"（偶发 JSON 序列化后没解开）
 *   归一化不了就返回 null，由 validate fail-loud。
 */
function normalizeAskUserQuestions(value: unknown, depth = 0): AskUserInput['questions'] | null {
  if (depth > 3) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    try {
      return normalizeAskUserQuestions(JSON.parse(trimmed) as unknown, depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    const allObjects = value.every((item) => item !== null && typeof item === 'object');
    return allObjects ? (value as AskUserInput['questions']) : null;
  }
  if (value === null || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  // 信封形态：{questions: ...}
  if (obj['questions'] !== undefined) {
    return normalizeAskUserQuestions(obj['questions'], depth + 1);
  }
  // 旧形态 / 单问题对象
  if (typeof obj['question'] === 'string' && Array.isArray(obj['options'])) {
    return [obj as unknown as AskUserInput['questions'][number]];
  }
  return null;
}

export const askUserTool: Tool<AskUserInput, AskUserOutput> = {
  manifest: makeManifest({
    name: 'ask_user',
    title: 'Ask User',
    description: '结构化向用户提问，阻塞等待回答。',
    whenToUse: '遇到歧义或需要用户决策时',
    whenNotToUse: '能通过代码事实查证时不要问',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['question'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['questions'],
      properties: {
        questions: {
          type: 'array',
          description:
            '1-4 个问题，每个问题有 2-4 个选项。UI 会自动追加「其他（自行输入）」，不要在 options 里再写其他/other。',
          items: {
            type: 'object',
            required: ['question', 'header', 'options', 'multiSelect'],
            properties: {
              question: { type: 'string' },
              header: { type: 'string', description: '短的卡片标题（≤12 字符）' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['label', 'description'],
                  properties: {
                    label: { type: 'string', description: '选项标签（1-5 词）' },
                    description: { type: 'string' },
                  },
                },
              },
              multiSelect: { type: 'boolean' },
            },
          },
        },
      },
    },
    origin: 'builtin',
    examples: [
      {
        description: '在两种实现之间询问',
        input: {
          questions: [
            {
              question: 'Which logging library should we use?',
              header: 'Logger',
              options: [
                { label: 'pino', description: 'fast JSON logger' },
                { label: 'winston', description: 'configurable, more middleware' },
              ],
              multiSelect: false,
            },
          ],
        },
      },
    ],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    const questions = normalizeAskUserQuestions(i['questions'] ?? i);
    if (questions === null) {
      return err(
        new ToolValidationError({
          message:
            'questions must be an array of question objects (a single question object or JSON string is also accepted)',
        }),
      );
    }
    return ok({ questions: stripCustomOptions(questions) });
  },
  async execute(input, ctx): Promise<Result<AskUserOutput>> {
    // §human-input：ctx.requestPermission 由 orchestrator 转发到 HumanInputBridge。
    //   修后 forwardRequestPermission **不真挂起**（避免 executeTools 内 await
    //   req.wait 让 runLoop 挂起检测失效），改为：
    //     - 调 humanInput.request() 注册并拿 requestId
    //     - 设 orchestrator.pendingHumanInput
    //     - 返回 { suspended:true, requestId } sentinel
    //   ask_user.execute 看到 sentinel 就正常返 ok，runLoop 在 executeTools 后
    //   检测到 pendingHumanInput → 走 handleAwaitingUserExit 退出循环 + emit
    //   question.asked → 渲染弹窗。答案等待发生在 runLoop 退出后，由 resumeHuman() 接管。
    const r = (await ctx.requestPermission({
      tool: 'ask_user',
      tier: 'read',
      args: input,
      argsSummary: '',
      argsDigest: '',
      riskFactors: [],
      explanation: '',
    })) as {
      effect?: string;
      suspended?: boolean;
      requestId?: string;
      answers?: Record<string, string>;
      custom?: Record<string, string>;
      timeout?: boolean;
      cancelled?: boolean;
    };

    if (r.suspended === true) {
      // §human-input：正常路径。runLoop 即将走 handleAwaitingUserExit 退出；
      //   tool result 实际由 resumeHuman() 注入 messageLog（避免我们在这里 push 后
      //   runLoop 又把 messageLog 当作挂起前状态存进 resume store 引起重复）。
      //   返 ok({}) 让本 tool_call 在 executeTools 流程中被记为「成功」，messageLog
      //   里先放一个空 answers 占位 —— resumeHuman 会替换。
      return ok({
        answers: {},
        meta: { ...emptyMeta(), nextAction: 'ask_user 挂起；等待人类输入' },
      });
    }
    if (r.answers && Object.keys(r.answers).length > 0) {
      const custom = r.custom && Object.keys(r.custom).length > 0 ? r.custom : undefined;
      return ok({
        answers: r.answers,
        ...(custom === undefined ? {} : { custom }),
        meta: emptyMeta(),
      });
    }
    if (r.timeout === true) {
      return ok({
        answers: {},
        meta: { ...emptyMeta(), nextAction: 'ask_user 超时未收到回答；模型应主动收尾或换策略' },
      });
    }
    if (r.cancelled === true) {
      return ok({
        answers: {},
        meta: { ...emptyMeta(), nextAction: 'ask_user 被取消' },
      });
    }
    // §0.4 fail-loud：未注入 humanInput 桥或 orchestrator 走了 allow 兜底
    return err(
      new ToolExecutionError({
        message:
          'ask_user 未挂起：runtime 未注入 HumanInputBridge（旧行为是直接返空 answers，§0.4 fail-loud 现已 fail-loud）',
      }),
    );
  },
};

export const finishRunTool: Tool<FinishRunInput, FinishRunOutput> = {
  manifest: makeManifest({
    name: 'finish_run',
    title: 'Finish Run',
    description: '显式声明任务完成（或失败）。',
    whenToUse: '任务已完成或失败需要终止时',
    permission: 'read',
    stages: ['verify', 'review', 'cleanup'],
    tags: ['control'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['summary'],
      properties: {
        summary: { type: 'string', description: '结果摘要（会被模型消费）' },
        status: {
          type: 'string',
          enum: ['completed', 'failed'],
          description: '默认 completed；失败时改 failed 让 runtime 走重试 / 报警路径',
        },
      },
    },
    origin: 'builtin',
    examples: [
      { description: '正常完成', input: { summary: 'done', status: 'completed' } },
      {
        description: '失败终止',
        input: { summary: 'cannot satisfy constraints', status: 'failed' },
      },
    ],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['summary'] !== 'string')
      return err(new ToolValidationError({ message: 'summary required' }));
    return ok({
      summary: i['summary'] as string,
      ...(i['status'] === 'completed' || i['status'] === 'failed'
        ? { status: i['status'] as 'completed' | 'failed' }
        : {}),
    } as FinishRunInput);
  },
  async execute(input): Promise<Result<FinishRunOutput>> {
    return ok({ status: input.status ?? 'completed', meta: emptyMeta() });
  },
};

export const reportProgressTool: Tool<ReportProgressInput, ReportProgressOutput> = {
  manifest: makeManifest({
    name: 'report_progress',
    title: 'Report Progress',
    description: '向 UI 推送阶段性说明（不进模型上下文）。',
    whenToUse: '耗时操作期间更新 UI 时',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'cleanup'],
    tags: ['ui'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['label'],
      properties: {
        label: { type: 'string', description: '简短说明（≤60 字符）' },
        done: { type: 'number', description: '已完成步数' },
        total: { type: 'number', description: '总步数（null 表示不确定）' },
      },
    },
    origin: 'builtin',
    examples: [{ description: '更新进度', input: { label: 'compiling', done: 4, total: 10 } }],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['label'] !== 'string')
      return err(new ToolValidationError({ message: 'label required' }));
    return ok({
      label: i['label'] as string,
      ...(typeof i['done'] === 'number' ? { done: i['done'] as number } : {}),
      ...(i['total'] === null || typeof i['total'] === 'number'
        ? { total: (i['total'] as number | null) ?? null }
        : {}),
    } as ReportProgressInput);
  },
  async execute(input, ctx): Promise<Result<ReportProgressOutput>> {
    ctx.emit({
      type: 'progress',
      done: input.done ?? 0,
      total: input.total ?? null,
      label: input.label,
    });
    return ok({ emitted: true, meta: emptyMeta() });
  },
};

// §7.3 Scratchpad 写入接真：见文件头注释（与 todo_write 同型）。
export const scratchpadWriteTool: Tool<ScratchpadWriteInput, ScratchpadWriteOutput> = {
  manifest: makeManifest({
    name: 'scratchpad_write',
    title: 'Scratchpad Write',
    description: '写入工作记忆便签（working memory）。',
    whenToUse: '需要记录临时结论/假设时',
    whenNotToUse: '结构化任务追踪用 todo_write',
    permission: 'read',
    // 步骤 1：走 WorkingMemoryService（内存），不触碰工作区文件
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'implement', 'verify', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['content'],
      properties: {
        content: { type: 'string', description: `便签内容（≤ ${SCRATCHPAD_MAX_CHARS} 字）` },
      },
    },
    origin: 'builtin',
    examples: [{ description: '记一条临时假设', input: { content: 'hypothesis: ...' } }],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_NOT_FOUND',
        nextAction: 'working-memory service 未装配；改用 report_progress / finish_run',
      },
    ],
    requiredCapabilities: ['working'],
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['content'] !== 'string')
      return err(new ToolValidationError({ message: 'content required' }));
    // P2-10：超长不再静默截断（上层曾把 300 字以后无声剪掉，模型永远不知道），
    //   改成明确的校验错误，让模型自己收敛成短句。
    const content = i['content'].trim();
    if (content.length === 0) {
      return err(new ToolValidationError({ message: 'content must not be empty' }));
    }
    if (content.length > SCRATCHPAD_MAX_CHARS) {
      return err(
        new ToolValidationError({
          message: `content exceeds ${SCRATCHPAD_MAX_CHARS} chars (got ${content.length}); split it into multiple short notes`,
        }),
      );
    }
    return ok({ content });
  },
  async execute(input, ctx): Promise<Result<ScratchpadWriteOutput>> {
    const svc = getWorkingMemoryService(ctx);
    if (!svc) {
      return err(
        withToolError(
          new ToolServiceUnavailableError({
            message:
              'working memory service not available; scratchpad_write requires runtime assembly (M1-21/M5-*)',
          }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message:
              'working memory service is not assembled; scratchpad_write cannot run in this runtime',
            retryable: false,
            nextAction:
              'Skip scratchpad_write in this runtime, or ask the user to enable working-memory service',
            details: { requiredCapability: 'working' },
          }),
        ),
      );
    }
    svc.upsertScratchpad(ctx.sessionId, input.content);
    return ok({ written: true, meta: emptyMeta() });
  },
};
