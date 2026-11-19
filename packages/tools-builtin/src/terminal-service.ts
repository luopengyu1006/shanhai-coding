// SPEC §9.3.2 + ADR-0094：持久终端会话服务 —— PTY 优先 / 子进程 fallback。
//
// 职责（与工具层 terminal-tools.ts 分工）：
//   - TerminalService 持有会话 registry 与全部生命周期（create/kill/exit/owner/resize）；
//   - 工具层只做参数校验 + 错误语义转换 + meta 构造，不再自持 ChildProcess；
//   - desktop 面板经 TerminalsServiceHandle（contracts duck-type）订阅原始输出流
//     （含 ANSI，xterm.js 直吃）与状态变化。
//
// 关键设计（ADR-0094）：
//   1. PTY（node-pty / ConPTY）优先；require 失败或 SHANHAI_TERMINAL_PTY=0 时
//      自动降级子进程管道（M2 行为，ssh 交互登录等场景不可用但不阻塞其余用例）。
//      命令语义两者完全一致（同 resolveShell 方言解析；PTY 模式去掉 powershell 的
//      -NonInteractive —— 交互提示符正是 PTY 的价值）。
//   2. 输出双通道 fan-out：清洗流（stripAnsi，进 buffer 供 terminal_read）+
//      原始流（onOutput 推给面板）。流式清洗用状态机处理跨 chunk 的转义序列，
//      避免序列被拆开后污染模型上下文。
//   3. 增量读回锚点 lastReadOffset：read(from='increment') 只回新增段，buffer 滚动
//      截断时同步下移锚点；from='start' 回看历史不动锚点。
//   4. 接管仲裁：owner='user' 时 send 返回 accepted:false + reason='user_controlled'，
//      工具层转成明确错误 —— 绝不允许模型与用户并发写同一个 stdin（密码行被插入）。
//   5. session released（RuntimePool onSessionReleased 钩子）→ releaseSession：
//      kill 该 session 全部活终端并清 registry，防止 dev server / ssh 会话泄漏。

import { type ChildProcess, type SpawnOptions, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import {
  err,
  ok,
  type Result,
  type SessionId,
  type TerminalBackendKind,
  type TerminalOutputEvent,
  type TerminalOwner,
  type TerminalSessionInfo,
  type TerminalStateEvent,
  type TerminalsServiceHandle,
  ToolExecutionError,
  ToolNotFoundError,
} from '@shanhai/contracts';
import { buildChildEnv } from '@shanhai/guard';
import { type ResolvedShell, resolveShell } from './shell-tools.ts';

// ── node-pty 动态加载（可选依赖；失败自动降级）──────────────────────────

/** node-pty 进程句柄的最小类型面（不 import node-pty 类型，保证未安装时 tsc 可过）。 */
interface PtyProcess {
  readonly pid: number | undefined;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (e: string) => void): { dispose(): void };
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
}

interface PtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
      useConpty?: boolean;
      conptyInheritCursor?: boolean;
    },
  ): PtyProcess;
}

/**
 * 动态加载 node-pty。结果缓存；SHANHAI_TERMINAL_PTY=0 强制关闭（诊断 / 逃生口）。
 * force=true 时重探测（单测注入用）。
 */
let cachedPty: PtyModule | null | undefined;

export function loadNodePty(force?: boolean): PtyModule | null {
  if (force === undefined && cachedPty !== undefined) return cachedPty;
  if (process.env['SHANHAI_TERMINAL_PTY'] === '0') {
    if (force === true) return null;
    cachedPty = null;
    return null;
  }
  try {
    // isolated linker 下 node-pty 必须被本包声明为 optionalDependencies 才可解析
    const nodeRequire = createRequire(import.meta.url);
    const m = nodeRequire('node-pty') as PtyModule;
    cachedPty = typeof m?.spawn === 'function' ? m : null;
  } catch {
    cachedPty = null;
  }
  return cachedPty;
}

// ── 流式 ANSI 清洗（跨 chunk 安全；序列拆开不污染模型上下文）──────────

/**
 * 流式转义序列过滤器：每次 push 一个原始 chunk，返回清洗后的纯文本。
 *   - CSI / OSC / 两字节 ESC 序列整体剥离；序列跨 chunk 边界时暂存 pending 尾巴；
 *   - \r\n → \n；单独 \r（PTY 回车）丢弃；\r 在 chunk 尾时等下一 chunk 判定；
 *   - 其余 C0 控制字符（除 \n \t）剥离。
 */
export class AnsiStreamFilter {
  private pending = '';

  push(chunk: string): string {
    const s = this.pending + chunk;
    this.pending = '';
    let out = '';
    let i = 0;
    // 全部经 charCodeAt 访问（越界返回 NaN，比较天然为 false），不依赖
    //   noUncheckedIndexedAccess 下的 s[j] 非空断言。
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if (ch === 0x1b) {
        // ESC
        if (i + 1 >= s.length) {
          this.pending = s.slice(i);
          return out;
        }
        const c1 = s.charCodeAt(i + 1);
        if (c1 === 0x5b /* [ */) {
          // CSI：找 [@-~] 区间的终结字节
          let j = i + 2;
          while (j < s.length && !(s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e)) {
            j += 1;
          }
          if (j >= s.length) {
            this.pending = s.slice(i);
            return out;
          }
          i = j + 1;
          continue;
        }
        if (c1 === 0x5d /* ] */) {
          // OSC：BEL 或 ESC-\ 终结
          let j = i + 2;
          let closed = -1;
          while (j < s.length) {
            if (s.charCodeAt(j) === 0x07) {
              closed = j;
              break;
            }
            if (s.charCodeAt(j) === 0x1b && s.charCodeAt(j + 1) === 0x5c) {
              closed = j + 1;
              break;
            }
            j += 1;
          }
          if (closed === -1) {
            this.pending = s.slice(i);
            return out;
          }
          i = closed + 1;
          continue;
        }
        if (c1 >= 0x40 && c1 <= 0x5f) {
          // 两字节 ESC 序列（@ 到 _）
          i += 2;
          continue;
        }
        this.pending = s.slice(i);
        return out;
      }
      if (ch === 0x0d) {
        // \r：\r\n → \n；单独 \r（PTY 回车）丢弃；chunk 尾的 \r 等下一 chunk 判定
        if (s.charCodeAt(i + 1) === 0x0a) {
          out += '\n';
          i += 2;
          continue;
        }
        if (i + 1 >= s.length) {
          this.pending = '\r';
          return out;
        }
        i += 1;
        continue;
      }
      if (ch < 0x20 && ch !== 0x0a && ch !== 0x09) {
        // 其余 C0 控制字符剥离（NaN 落到这里被跳过；i<s.length 保证 ch 有效）
        i += 1;
        continue;
      }
      out += String.fromCharCode(ch);
      i += 1;
    }
    return out;
  }
}

// ── 会话状态 ───────────────────────────────────────────────────────────

// 清洗 buffer 上限：滚动截断，超出丢弃头部。
// 512KB（2026-11-19 放大浮层「历史消失」修复）：原 64KB 只够最近几万字符，
//   长任务（dev server 日志 / build 输出）超 64KB 后早期过程即不可回看；
//   放大浮层重连快照只拿到尾部 8000，用户看到的执行过程不完整。提到 512KB
//   与渲染端 snapshot 补传（maxChars=512KB）+ xterm scrollback 5000 对齐，
//   让「完整执行过程」在可接受内存下成立（每终端 ≤512KB，~3 终端 1.5MB）。
const MAX_BUFFER_CHARS = 512 * 1024;

// 原始流历史 buffer（面板/浮层重连重建 xterm 用）：保留完整 ANSI 序列（颜色/光标/
// 全屏重绘），否则快照只是清洗纯文本、TUI 排版全丢（放大浮层「历史格式乱」根因）。
// 与清洗 buffer 同量级：每终端 1MB（512KB raw + 512KB clean），~3 终端 3MB 可接受。
const MAX_RAW_CHARS = 512 * 1024;

/** 判定 s 处（必为 ESC）起一个转义序列的终结位置（其后字节）；未终结返回 -1。 */
function escapeSeqEnd(s: string, start: number): number {
  const c1 = s.charCodeAt(start + 1);
  if (c1 === 0x5b /* [ */) {
    // CSI：找 [\x40-\x7e] 终结
    let j = start + 2;
    while (j < s.length && !(s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e)) j += 1;
    return j < s.length ? j + 1 : -1;
  }
  if (c1 === 0x5d /* ] */) {
    // OSC：BEL 或 ESC-\ 终结
    let j = start + 2;
    while (j < s.length) {
      if (s.charCodeAt(j) === 0x07) return j + 1;
      if (s.charCodeAt(j) === 0x1b && s.charCodeAt(j + 1) === 0x5c) return j + 2;
      j += 1;
    }
    return -1;
  }
  if (c1 >= 0x40 && c1 <= 0x5f) return start + 2; // 两字节 ESC @ ~ _
  return start + 1; // 单字节 ESC 序列
}

/** 丢弃 raw 开头**不完整**的转义序列（滚动截断残留），避免 xterm 吞后续；完整序列保留。 */
function ensureSafeRawHead(s: string): string {
  let i = 0;
  while (i < s.length && s.charCodeAt(i) === 0x1b) {
    const end = escapeSeqEnd(s, i);
    if (end < 0) {
      // 残缺序列：丢弃这一个 ESC 字节，往后可能仍是 ESC（多序列残缺）继续判定
      i += 1;
      continue;
    }
    // 第一个完整序列（如 \x1b[31m 颜色）：从它保留，不能剥掉（否则历史丢排版）
    return s.slice(i);
  }
  return s.slice(i);
}

/**
 * raw 历史的尾部快照：行首对齐 + 剥尾换行，但**保留 ANSI**。
 *   terminalSnapshotTail 首行 stripAnsi —— 只适用于清洗文本（read 数据源）；
 *   raw 是给面板/浮层重建 xterm 的，必须保留排版序列（否则放大浮层历史格式乱）。
 */
function rawSnapshotTail(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw.replace(/[\r\n]+$/, '');
  let start = raw.length - maxChars;
  if (start > 0) {
    const nl = raw.lastIndexOf('\n', start - 1);
    start = nl + 1;
  }
  return raw.slice(start).replace(/[\r\n]+$/, '');
}

interface TerminalState {
  terminalId: string;
  command: string;
  backend: TerminalBackendKind;
  proc: ChildProcess | null;
  pty: PtyProcess | null;
  filter: AnsiStreamFilter;
  buffer: string;
  /** 原始输出流历史（含 ANSI 排版序列），面板重连重建 xterm 用（快照数据源）。 */
  raw: string;
  /** 出生 runId（run 级生命周期：releaseRun 按此判定过期，ADR-0094 决策 7 修订）。 */
  bornRun: string;
  lastReadOffset: number;
  alive: boolean;
  exitCode: number | null;
  pid: number | null;
  cols: number;
  rows: number;
  owner: TerminalOwner;
  createdAt: number;
}

function infoOf(sessionId: SessionId, st: TerminalState): TerminalSessionInfo {
  void sessionId;
  return {
    terminalId: st.terminalId,
    command: st.command,
    pid: st.pid,
    alive: st.alive,
    exitCode: st.exitCode,
    owner: st.owner,
    backend: st.backend,
    cols: st.cols,
    rows: st.rows,
    bufferedChars: st.buffer.length,
    unreadChars: Math.max(0, st.buffer.length - st.lastReadOffset),
    createdAt: st.createdAt,
  };
}

// ── spawn 细节（win32 多行 / 树杀；与 M2 行为兼容）────────────────────

const SHELL_METACHAR = /[|&<>()$*?;^%!]/;
const ARGV_WHITESPACE = /[ \t\r\n]/;

interface ArgvScanState {
  args: string[];
  cur: string;
  started: boolean;
  quote: string;
  escaped: boolean;
}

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

/** spawn 子进程 backend：win32 多行命令降级 argv 直启（cmd.exe 按行解析会截断跨行引号）。 */
function spawnSubprocess(command: string, options: SpawnOptions): ChildProcess {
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

/** win32 杀整棵进程树（shell:true / PTY 的真实工作进程是子进程）；POSIX 走信号。 */
function killByPid(pid: number | null, signal: NodeJS.Signals): void {
  if (pid == null) return;
  if (process.platform === 'win32') {
    try {
      // 无信号语义（proc.kill('SIGKILL') 对无效句柄抛 EINVAL）；/t 连带子进程
      spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    process.kill(pid, signal);
  } catch {
    /* ignore */
  }
}

/**
 * PTY 模式的 shell 解析：复用 run_command 的方言检测（cmd/PowerShell/bash 一致），
 *   仅去掉 powershell 的 -NonInteractive —— PTY 下交互提示符是核心价值。
 */
function resolvePtyShell(command: string): ResolvedShell {
  const resolved = resolveShell(command, 'auto');
  if (resolved.kind === 'powershell') {
    return {
      kind: resolved.kind,
      file: resolved.file,
      args: resolved.args.filter((a) => a !== '-NonInteractive'),
    };
  }
  return resolved;
}

// ── TerminalService ───────────────────────────────────────────────────

export interface TerminalCreateInput {
  sessionId: SessionId;
  command: string;
  /** cwd 由调用方解析为绝对路径（工具层按 workspaceRoot 解析；面板不传则用进程 cwd）。 */
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  /** 出生 runId（工具层从 ctx.runId 传入；run 级生命周期判定用，缺省 'legacy'）。 */
  runId?: string;
}

let terminalCounter = 0;

export class TerminalService implements TerminalsServiceHandle {
  private readonly registry = new Map<SessionId, Map<string, TerminalState>>();
  private readonly outputListeners = new Set<(e: TerminalOutputEvent) => void>();
  private readonly stateListeners = new Set<(e: TerminalStateEvent) => void>();

  constructor(private readonly ptyModule: PtyModule | null = loadNodePty()) {}

  backendKind(): TerminalBackendKind {
    return this.ptyModule !== null ? 'pty' : 'subprocess';
  }

  create(input: TerminalCreateInput): Result<TerminalSessionInfo> {
    if (typeof input?.command !== 'string' || input.command.trim() === '') {
      return err(new ToolExecutionError({ message: 'command required' }));
    }
    const reg = this.registryOf(input.sessionId);
    terminalCounter += 1;
    const id = `t_${Date.now().toString(36)}_${terminalCounter}`;
    // cwd 存在性保护：Windows 实测 PTY spawn 不存在 cwd 直接抛 error 267
    //   （ERROR_DIRECTORY）；子进程 backend 的 cmd 宽容但行为不可预测。
    //   统一回落进程 cwd，两条 backend 行为一致（工具层真实路径来自 workspaceRoot，不存在时
    //   说明工作区已失效，回落比硬失败更可用）。
    const cwd = existsSync(input.cwd ?? process.cwd())
      ? (input.cwd ?? process.cwd())
      : process.cwd();
    // 长驻交互式进程只做 L0（白名单 + 密钥剥离），不做 L1 隔离 HOME：
    //   隔离目录无法在进程存活期安全回收，且用户会在终端里跑 git commit 等需要全局配置的命令。
    const { env } = buildChildEnv(input.env === undefined ? {} : { extra: input.env });
    const cols = input.cols ?? 120;
    const rows = input.rows ?? 30;
    const st: TerminalState = {
      terminalId: id,
      command: input.command,
      backend: this.backendKind(),
      proc: null,
      pty: null,
      filter: new AnsiStreamFilter(),
      buffer: '',
      raw: '',
      bornRun: input.runId ?? 'legacy',
      lastReadOffset: 0,
      alive: true,
      exitCode: null,
      pid: null,
      cols,
      rows,
      owner: 'agent',
      createdAt: Date.now(),
    };

    if (this.ptyModule !== null) {
      try {
        const resolved = resolvePtyShell(input.command);
        // Windows 实测（ADR-0094 落地期钉死）：node-pty 数组 args 会走
        //   CommandLineToArgvW 式二次转义 —— 命令文本里的 `"` 被写成 `\"`，
        //   cmd 收到残缺命令行（`echo "a b"` 实测显示 `\"a b\"`，node -e 全静默失败）。
        //   字符串 args 原样直传 ConPTY，无引号 / 中文 / 带引号命令实测全正常。
        //   POSIX 无 commandLine 重建，保持数组（无此转义问题）。
        let ptyFile = resolved.file;
        let ptyArgs: string[] | string =
          process.platform === 'win32' ? [...resolved.args].join(' ') : resolved.args;
        // win32 多行命令：与子进程 backend 同型降级 argv 直启（M2 splitArgv 特例）。
        //   cmd.exe 按行解析，跨行引号字符串会被截断；PTY 直传同样无法幸免。
        if (/[\r\n]/.test(input.command) && process.platform === 'win32') {
          const argv = splitArgv(input.command);
          if (argv.length > 0) {
            const [file, ...rest] = argv;
            ptyFile = file ?? input.command;
            ptyArgs = process.platform === 'win32' ? rest.join(' ') : rest;
          } else {
            ptyArgs = input.command.replace(/[\r\n]+/g, ' ');
          }
        }
        const proc = this.ptyModule.spawn(ptyFile, ptyArgs, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env,
          // encoding 选项在 Windows 不支持（node-pty 1.1.0 stderr 警告）；
          //   两平台 onData 默认都按 UTF-8 解码，跨平台一致地不传。
        });
        st.pty = proc;
        st.pid = proc.pid ?? null;
        proc.onData((chunk: string) => this.handleOutput(input.sessionId, st, chunk));
        proc.onExit((e: { exitCode: number; signal?: number }) => {
          st.alive = false;
          st.exitCode = e.exitCode;
          this.emitState(input.sessionId, st);
        });
      } catch (e) {
        // PTY spawn 失败（如 ABI 不匹配在 spawn 时抛）→ 降级子进程，不让 create 直接失败
        st.pty = null;
        st.backend = 'subprocess';
        console.warn(
          `[terminal] pty spawn failed, fallback to subprocess: ${(e as Error).message}`,
        );
      }
    }
    if (st.pty === null) {
      st.backend = 'subprocess';
      const proc = spawnSubprocess(input.command, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      st.proc = proc;
      st.pid = proc.pid ?? null;
      proc.stdout?.on('data', (chunk: Buffer) =>
        this.handleOutput(input.sessionId, st, chunk.toString('utf-8')),
      );
      proc.stderr?.on('data', (chunk: Buffer) =>
        this.handleOutput(input.sessionId, st, chunk.toString('utf-8')),
      );
      // stdin 写入已退出进程会 EPIPE；无 error 监听者会变 uncaught exception
      proc.stdin?.on('error', () => {});
      proc.on('error', (e: Error) => {
        st.alive = false;
        st.filter.push(`spawn error: ${e.message}\n`);
        st.buffer += `spawn error: ${e.message}\n`;
        this.emitState(input.sessionId, st);
      });
      proc.on('exit', (code) => {
        st.alive = false;
        st.exitCode = code;
        this.emitState(input.sessionId, st);
      });
    }

    reg.set(id, st);
    return ok(infoOf(input.sessionId, st));
  }

  send(
    sessionId: SessionId,
    terminalId: string,
    data: string,
  ): Result<{ accepted: boolean; reason?: string }> {
    const st = this.lookup(sessionId, terminalId);
    if (st === null || !st.alive) {
      return err(
        new ToolNotFoundError({
          message: `terminal ${terminalId} is not alive`,
          details: { terminalId },
        }),
      );
    }
    const raw = data;
    if (st.owner === 'user') {
      // ADR-0094 决策 3：用户接管期间拒绝模型写入 —— 防止密码行被插入字符
      return ok({ accepted: false, reason: 'user_controlled' });
    }
    if (st.pty !== null) {
      // win32 ConPTY 实测：行提交键是 \r（console line discipline），裸 \n 不触发
      //   —— node REPL / stdin.on('data') 收到 \n 后无反应，read 只有回显（ADR-0094
      //   落地期诊断钉死）。\n → \r 与真实终端 ENTER 键一致；已有 \r 前导的不动。
      //   面板键盘（xterm.js）本来就发 \r，不受影响。
      const data = process.platform === 'win32' ? raw.replace(/(?<!\r)\n/g, '\r') : raw;
      st.pty.write(data);
    } else {
      st.proc?.stdin?.write(raw);
    }
    return ok({ accepted: true });
  }

  read(
    sessionId: SessionId,
    terminalId: string,
    opts?: { from?: 'increment' | 'start'; skipCharCount?: number; filter?: string },
  ): Result<{ data: string; remainingChars: number }> {
    const st = this.lookup(sessionId, terminalId);
    if (st === null) {
      return err(
        new ToolNotFoundError({
          message: `terminal ${terminalId} not found in this session`,
          details: { terminalId },
        }),
      );
    }
    const from = opts?.from ?? 'increment';
    let start = from === 'start' ? 0 : st.lastReadOffset;
    if (typeof opts?.skipCharCount === 'number' && opts.skipCharCount > 0) {
      // skipCharCount 语义保持：基于清洗 buffer 的绝对偏移（from='start' 分页回看用）
      start = Math.min(opts.skipCharCount, st.buffer.length);
    }
    let data = st.buffer.slice(start);
    if (opts?.filter) {
      try {
        const re = new RegExp(opts.filter, 'm');
        data = data
          .split('\n')
          .filter((l) => re.test(l))
          .join('\n');
      } catch {
        /* 坏正则按原文返回 */
      }
    }
    // 增量读推进锚点；from='start' 是回看，不动锚点。
    // filter 不影响锚点 —— 过滤掉的行视为已读（模型显式选择只看命中行）。
    // skipCharCount>0 才是显式跳读（页码语义，不推进锚点）；**=0 与不传等价** ——
    //   2026-11-19 打包版实测复盘：模型 37 次 from=increment + skipCharCount=0，
    //   旧判定（typeof number 即视为显式跳读）导致锚点永不推进，增量读每次回放
    //   全量旧内容、新输出永远读不到 → 模型误判终端失灵、连开新终端绕路。
    if (
      from === 'increment' &&
      !(typeof opts?.skipCharCount === 'number' && opts.skipCharCount > 0)
    ) {
      st.lastReadOffset = st.buffer.length;
    }
    return ok({ data, remainingChars: Math.max(0, st.buffer.length - st.lastReadOffset) });
  }

  status(sessionId: SessionId, terminalId: string): Result<TerminalSessionInfo> {
    const st = this.lookup(sessionId, terminalId);
    if (st === null) {
      return err(
        new ToolNotFoundError({
          message: `terminal ${terminalId} not found in this session`,
          details: { terminalId },
        }),
      );
    }
    return ok(infoOf(sessionId, st));
  }

  list(sessionId: SessionId): readonly TerminalSessionInfo[] {
    const reg = this.registry.get(sessionId);
    if (reg === undefined) return [];
    return [...reg.values()].map((st) => infoOf(sessionId, st));
  }

  kill(
    sessionId: SessionId,
    terminalId: string,
    signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
  ): Result<{ killed: boolean }> {
    const st = this.lookup(sessionId, terminalId);
    if (st === null) {
      return err(
        new ToolNotFoundError({
          message: `terminal ${terminalId} not found in this session`,
          details: { terminalId },
        }),
      );
    }
    if (!st.alive) return ok({ killed: false });
    killByPid(st.pid, signal);
    st.alive = false;
    this.emitState(sessionId, st);
    return ok({ killed: true });
  }

  resize(
    sessionId: SessionId,
    terminalId: string,
    cols: number,
    rows: number,
  ): Result<{ resized: boolean }> {
    const st = this.lookup(sessionId, terminalId);
    if (st === null) {
      return err(
        new ToolNotFoundError({
          message: `terminal ${terminalId} not found in this session`,
          details: { terminalId },
        }),
      );
    }
    if (st.pty !== null && st.alive) {
      try {
        st.pty.resize(cols, rows);
        st.cols = cols;
        st.rows = rows;
        return ok({ resized: true });
      } catch {
        return ok({ resized: false });
      }
    }
    st.cols = cols;
    st.rows = rows;
    return ok({ resized: false });
  }

  setOwner(
    sessionId: SessionId,
    terminalId: string,
    owner: TerminalOwner,
  ): Result<TerminalSessionInfo> {
    const st = this.lookup(sessionId, terminalId);
    if (st === null) {
      return err(
        new ToolNotFoundError({
          message: `terminal ${terminalId} not found in this session`,
          details: { terminalId },
        }),
      );
    }
    if (st.owner === owner) return ok(infoOf(sessionId, st));
    st.owner = owner;
    this.emitState(sessionId, st);
    return ok(infoOf(sessionId, st));
  }

  snapshot(sessionId: SessionId, terminalId: string, maxChars?: number): Result<{ data: string }> {
    const st = this.lookup(sessionId, terminalId);
    if (st === null) {
      return err(
        new ToolNotFoundError({
          message: `terminal ${terminalId} not found in this session`,
          details: { terminalId },
        }),
      );
    }
    const limit = maxChars ?? 8000;
    // 返回**原始 ANSI 历史**（含颜色/光标/全屏重绘）而非清洗纯文本 —— xterm 直接
    //   重建后排版才正确（放大浮层「历史格式乱」根因：清洗文本把 TUI 的 \r 原地刷新 /
    //   全屏重绘 / 光标定位全丢，只剩裸文本叠行）。行首对齐 + 剥尾换行复用 contracts
    //   尾部算法；头部残缺转义序列（滚动截断残留）由 ensureSafeRawHead 剥掉，防 xterm 吞后续。
    return ok({ data: ensureSafeRawHead(rawSnapshotTail(st.raw, limit)) });
  }

  onOutput(listener: (e: TerminalOutputEvent) => void): () => void {
    this.outputListeners.add(listener);
    return () => {
      this.outputListeners.delete(listener);
    };
  }

  onState(listener: (e: TerminalStateEvent) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  releaseSession(sessionId: SessionId): void {
    const reg = this.registry.get(sessionId);
    if (reg === undefined) return;
    for (const st of reg.values()) {
      if (st.alive) {
        killByPid(st.pid, 'SIGKILL');
        st.alive = false;
      }
    }
    this.registry.delete(sessionId);
  }

  /**
   * run 级清场（ADR-0094 决策 7 修订 / 2026-11-19）：每个 terminal_* 工具入口调用。
   * 把「出生 run ≠ 当前 run 且 owner=agent」的终端 kill 并从 registry 删除；
   * owner=user（用户接管中）保留。新任务第一次碰终端即获得干净世界，
   * 旧任务终端对模型不可见（list 不返回、read/send 报 not found → 引导重建）。
   */
  releaseRun(sessionId: SessionId, currentRunId: string): void {
    const reg = this.registry.get(sessionId);
    if (reg === undefined) return;
    for (const [tid, st] of [...reg.entries()]) {
      if (st.bornRun === currentRunId) continue;
      if (st.owner === 'user') continue; // 用户接管中的终端是用户的责任物，不自动关
      if (st.alive) {
        killByPid(st.pid, 'SIGKILL');
        st.alive = false;
        this.emitState(sessionId, st);
      }
      reg.delete(tid);
    }
  }

  // ── 内部 ───────────────────────────────────────────────────────────

  private registryOf(sessionId: SessionId): Map<string, TerminalState> {
    let m = this.registry.get(sessionId);
    if (m === undefined) {
      m = new Map<string, TerminalState>();
      this.registry.set(sessionId, m);
    }
    return m;
  }

  private lookup(sessionId: SessionId, terminalId: string): TerminalState | null {
    const reg = this.registry.get(sessionId);
    if (reg === undefined) return null;
    const st = reg.get(terminalId);
    return st ?? null;
  }

  private handleOutput(sessionId: SessionId, st: TerminalState, chunk: string): void {
    const clean = st.filter.push(chunk);
    if (clean.length > 0) this.appendClean(st, clean);
    // 原始流同时入 raw 历史（供面板重连重建；含 ANSI 排版）
    this.appendRaw(st, chunk);
    this.emitOutput(sessionId, st, chunk);
  }

  private appendClean(st: TerminalState, clean: string): void {
    st.buffer += clean;
    if (st.buffer.length > MAX_BUFFER_CHARS) {
      const dropped = st.buffer.length - MAX_BUFFER_CHARS;
      st.buffer = st.buffer.slice(-MAX_BUFFER_CHARS);
      // 滚动截断时锚点同步下移，保证增量读不越过、不重复
      st.lastReadOffset = Math.max(0, st.lastReadOffset - dropped);
    }
  }

  private appendRaw(st: TerminalState, chunk: string): void {
    st.raw += chunk;
    if (st.raw.length > MAX_RAW_CHARS) {
      // 滚动截断：丢弃头部，切点可能在转义序列中间 —— snapshot 时 ensureSafeRawHead 兜底
      st.raw = st.raw.slice(-MAX_RAW_CHARS);
    }
  }

  private emitOutput(sessionId: SessionId, st: TerminalState, chunk: string): void {
    if (this.outputListeners.size === 0) return;
    const e: TerminalOutputEvent = {
      sessionId,
      terminalId: st.terminalId,
      data: chunk,
      at: Date.now(),
    };
    for (const l of this.outputListeners) l(e);
  }

  private emitState(sessionId: SessionId, st: TerminalState): void {
    if (this.stateListeners.size === 0) return;
    const e: TerminalStateEvent = { sessionId, terminal: infoOf(sessionId, st) };
    for (const l of this.stateListeners) l(e);
  }
}

/** resolvePath 重导出：工具层解析 cwd 用（相对路径以 workspaceRoot 为基准）。 */
export { resolvePath };
