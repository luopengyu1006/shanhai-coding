// H-1 / ADR-0028：真实 stdio MCP 客户端
//   设计要点：
//   1) 进程模型：node:child_process.spawn 启动 MCP server 子进程
//   2) 协议：JSON-RPC 2.0（newlines-delimited JSON over stdin/stdout）
//   3) 协议版本：MCP "2024-11-05"（最新稳定版，参考 modelcontextprotocol 规范）
//   4) 握手：客户端发 initialize → 等响应 → 发 notifications/initialized → 进入 ready 态
//   5) 工具发现：tools/list → 解析 tools[]
//   6) 工具调用：tools/call {name, arguments} → 解析 result.content[] 或 result.structuredContent
//   7) stderr：转发为 warn 日志（MCP server 调试输出）
//   8) 进程退出/crash：状态转 error，下次 connect 时 §9.5 规则 4「不阻塞内核」
//   9) 超时：每个请求 timeoutMs，强制 kill 子进程避免悬挂
//
//   不依赖 @modelcontextprotocol/sdk（§3.5 白名单允许 M3 起引入；为最小化依赖，
//   自实现 JSON-RPC 子集。M5-14 可视需要替换为 SDK）

import { type ChildProcess, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  IsoTimestamp,
  McpPromptInfo,
  McpResourceInfo,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
} from '@shanhai/contracts';
import { type McpToolMediaOutput, parseMcpCallResult } from './mcp-media.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05' as const;
export const MCP_CLIENT_NAME = 'shanhai-cli';
export const MCP_CLIENT_VERSION = '0.0.0';

// ─── JSON-RPC 2.0 信封（§9.5 / MCP spec）────────────────
interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}
// MCP initialize 响应（camelCase，与 OpenAI 等 lowercase 不同）
interface McpInitializeResult {
  protocolVersion: string;
  serverInfo: { name: string; version: string };
  capabilities?: Record<string, unknown>;
  instructions?: string;
}

interface McpToolsListResult {
  tools: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      openWorldHint?: boolean;
    };
  }>;
}

interface McpCallToolResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

interface McpResourcesListResult {
  resources: Array<{
    uri: string;
    name: string;
    description?: string;
    mimeType?: string;
  }>;
}

interface McpPromptsListResult {
  prompts: Array<{
    name: string;
    description?: string;
    arguments?: Array<{ name: string; required: boolean; description?: string }>;
  }>;
}

interface McpReadResourceResult {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  }>;
}

interface McpGetPromptResult {
  description?: string;
  messages: Array<{
    role: 'user' | 'assistant';
    content: { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
  }>;
}

// ─── 工具 spawn 抽象（允许测试注入 fake spawn）────────────────
export type StdioSpawnFn = (
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) => ChildProcess;

// ─── StdioMcpClient 主类 ─────────────────────────────────
export interface StdioMcpClientOptions {
  config: McpServerConfig;
  spawn?: StdioSpawnFn;
  timeoutMs?: number;
  // 测试用：直接传入已启动的进程（跳过实际 spawn）
  child?: ChildProcess;
  /** 已连接过的子进程异常退出后自动重启；默认 true。 */
  autoRestart?: boolean;
  /** 最大重启次数（每次成功连接后重置预算）；默认 3。 */
  maxRestarts?: number;
  /** 首次重启退避，后续按 2^n 递增；默认 1000ms。 */
  restartBackoffMs?: number;
}

export class StdioMcpClient {
  private readonly config: McpServerConfig;
  private readonly spawnFn: StdioSpawnFn;
  private readonly timeoutMs: number;

  private _status: McpServerStatus = 'disabled';
  // 区分「未启动」与「启动中 / 已连」：start() 用 _started 守门，避免运行中连接被重入
  private _started = false;
  private _startedAt: IsoTimestamp | undefined;
  private _error: string | undefined;
  private _child: ChildProcess | undefined;
  private _tools: McpToolInfo[] = [];
  private _resources: McpResourceInfo[] = [];
  private _prompts: McpPromptInfo[] = [];
  private _serverInfo: { name: string; version: string } | undefined;
  // ADR-0092：server 主动推送的自定义 notification 订阅者（此前 notification 被直接忽略）。
  //   订阅与 client 实例同生命周期 —— 子进程重启（autoRestart）后 handler 仍然生效。
  private readonly _notificationHandlers = new Map<string, Set<(params: unknown) => void>>();

  // JSON-RPC 状态
  private _nextId = 1;
  private readonly _pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private _stdoutBuf = '';
  private _stderrBuf = '';

  // ADR-0090：已连接过的子进程异常退出后的自愈预算。
  private readonly _autoRestart: boolean;
  private readonly _maxRestarts: number;
  private readonly _restartBackoffMs: number;
  private _restartCount = 0;
  private _hasConnectedOnce = false;
  private _stopRequested = false;
  private _restartTimer: NodeJS.Timeout | undefined;

  // 并发请求互斥（MCP stdio 是单流）
  private _chain: Promise<unknown> = Promise.resolve();

  constructor(opts: StdioMcpClientOptions) {
    this.config = opts.config;
    this.spawnFn =
      opts.spawn ??
      ((cmd, args, env) =>
        spawn(cmd, args as string[], { env: { ...env }, stdio: ['pipe', 'pipe', 'pipe'] }));
    this.timeoutMs = opts.timeoutMs ?? opts.config.timeoutMs ?? 30000;
    this._autoRestart = opts.autoRestart ?? true;
    this._maxRestarts = Math.max(0, opts.maxRestarts ?? 3);
    this._restartBackoffMs = Math.max(0, opts.restartBackoffMs ?? 1000);
    if (opts.child) {
      this._child = opts.child;
      this._wireStreams(this._child);
    }
  }

  // §9.5 规则 4：start 失败不抛 — 标记 status='error' 即可
  async start(): Promise<void> {
    // 第一次 start() 之前 _started=false；之后无论 status 如何都跳过（运行中不可重入）
    // 想再次 connect，请显式 stop() + start()
    if (this._started) return;
    this._started = true;
    this._stopRequested = false;
    this._clearRestartTimer();
    this._stdoutBuf = '';
    this._stderrBuf = '';
    if (!this.config.command) {
      this._status = 'error';
      this._error = 'stdio transport requires command';
      return;
    }
    try {
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        ...(this.config.env ?? {}),
      };
      const child = this._child ?? this.spawnFn(this.config.command, this.config.args ?? [], env);
      this._child = child;
      this._wireStreams(child);
      this._status = 'connecting';
      this._startedAt = new Date().toISOString() as IsoTimestamp;
      // 1) initialize
      const initResult = (await this._request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { sampling: {}, roots: { listChanged: false } },
        clientInfo: { name: MCP_CLIENT_NAME, version: MCP_CLIENT_VERSION },
      })) as McpInitializeResult;
      this._serverInfo = initResult.serverInfo;
      // 2) initialized notification
      this._sendNotification('notifications/initialized', {});
      // 3) tools/list
      const toolsResult = (await this._request('tools/list', {})) as McpToolsListResult;
      this._tools = toolsResult.tools.map((t) => ({
        name: t.name,
        ...(t.description !== undefined ? { description: t.description } : {}),
        ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
        ...(t.annotations
          ? {
              hints: {
                ...(t.annotations.readOnlyHint !== undefined
                  ? { readOnlyHint: t.annotations.readOnlyHint }
                  : {}),
                ...(t.annotations.destructiveHint !== undefined
                  ? { destructiveHint: t.annotations.destructiveHint }
                  : {}),
                ...(t.annotations.openWorldHint !== undefined
                  ? { openWorldHint: t.annotations.openWorldHint }
                  : {}),
              },
            }
          : {}),
      }));
      // 4) resources/list（best-effort；server 可不实现）
      try {
        const r = (await this._request('resources/list', {})) as McpResourcesListResult;
        this._resources = r.resources;
      } catch {
        this._resources = [];
      }
      // 5) prompts/list（best-effort）
      try {
        const p = (await this._request('prompts/list', {})) as McpPromptsListResult;
        this._prompts = p.prompts;
      } catch {
        this._prompts = [];
      }
      this._status = 'connected';
      this._error = undefined;
      this._hasConnectedOnce = true;
      this._restartCount = 0;
    } catch (e) {
      this._status = 'error';
      this._error = (e as Error).message;
      this._started = false;
      this._killChild();
      this._scheduleRestart();
    }
  }

  async stop(): Promise<void> {
    this._stopRequested = true;
    this._clearRestartTimer();
    this._killChild();
    this._started = false;
    this._status = 'disabled';
    this._hasConnectedOnce = false;
    this._restartCount = 0;
  }

  async listTools(): Promise<McpToolInfo[]> {
    return this._tools;
  }

  async listResources(): Promise<McpResourceInfo[]> {
    return this._resources;
  }

  async listPrompts(): Promise<McpPromptInfo[]> {
    return this._prompts;
  }

  async readResource(uri: string): Promise<{ content: string; mimeType?: string }> {
    if (this._status !== 'connected') {
      throw new Error(`mcp server not connected: ${this.config.id} (status=${this._status})`);
    }
    const result = (await this._request('resources/read', { uri })) as McpReadResourceResult;
    const first = result.contents[0];
    if (!first) throw new Error(`mcp readResource returned empty contents for ${uri}`);
    if (typeof first.text === 'string') {
      return {
        content: first.text,
        ...(first.mimeType ? { mimeType: first.mimeType } : {}),
      };
    }
    if (typeof first.blob === 'string') {
      return {
        content: first.blob,
        ...(first.mimeType ? { mimeType: first.mimeType } : {}),
      };
    }
    throw new Error(`mcp readResource contents[0] has neither text nor blob`);
  }

  async getPrompt(name: string, args: Record<string, unknown> = {}): Promise<McpGetPromptResult> {
    if (this._status !== 'connected') {
      throw new Error(`mcp server not connected: ${this.config.id} (status=${this._status})`);
    }
    return (await this._request('prompts/get', { name, arguments: args })) as McpGetPromptResult;
  }

  /**
   * ADR-0091：带媒体（图片）的工具调用。isError 结果抛 McpToolError（携带 media）。
   *   新代码优先用本方法；旧 callTool 保持原签名与语义（media 被丢弃）。
   *
   *   §browser-session（ADR-0095）：`meta` 会被放进请求的 `_meta` 字段 ——
   *   会话 id 就走这条路（模型看不见，也伪造不了）。
   */
  async callToolWithMedia(
    name: string,
    args: unknown,
    meta?: Record<string, unknown>,
  ): Promise<McpToolMediaOutput> {
    if (this._status !== 'connected') {
      throw new Error(`mcp server not connected: ${this.config.id} (status=${this._status})`);
    }
    const result = (await this._request('tools/call', {
      name,
      arguments: args,
      ...(meta === undefined ? {} : { _meta: meta }),
    })) as McpCallToolResult;
    return parseMcpCallResult(this.config.id, name, result);
  }

  async callTool(name: string, args: unknown, meta?: Record<string, unknown>): Promise<unknown> {
    const out = await this.callToolWithMedia(name, args, meta);
    return out.value;
  }

  /**
   * ADR-0092：订阅 server 主动推送的自定义 notification（method 全名，如
   *   'notifications/codel/browser_preview_frame'）。返回退订函数。
   *   - 未订阅的 method 静默忽略（MCP 规范向后兼容）；
   *   - handler 与 client 实例同生命周期：子进程 autoRestart 后仍然生效。
   */
  onNotification(method: string, handler: (params: unknown) => void): () => void {
    let set = this._notificationHandlers.get(method);
    if (set === undefined) {
      set = new Set();
      this._notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  // §9.5 状态查询
  status(): McpServerStatus {
    return this._status;
  }
  startedAt(): IsoTimestamp | undefined {
    return this._startedAt;
  }
  errorMessage(): string | undefined {
    return this._error;
  }
  serverInfo(): { name: string; version: string } | undefined {
    return this._serverInfo;
  }

  // ─── JSON-RPC 内部机制 ─────────────────────────────
  private _wireStreams(child: ChildProcess): void {
    if (!child.stdout || !child.stdin || !child.stderr) {
      this._status = 'error';
      this._error = 'stdio transport: child missing stdin/stdout/stderr';
      return;
    }
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => this._onStdout(chunk));
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => this._onStderr(chunk));
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      // 旧子进程的 exit 不能覆盖已重启的新子进程状态。
      if (this._child !== child) return;
      this._child = undefined;
      this._status = 'error';
      const message = `mcp child exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      this._error = message;
      this._started = false;
      // 拒绝所有挂起的请求
      for (const [id, p] of this._pending) {
        clearTimeout(p.timer);
        p.reject(new Error(message));
        this._pending.delete(id);
      }
      this._scheduleRestart();
    });
  }

  private _killChild(): void {
    const child = this._child;
    this._child = undefined;
    if (child === undefined) return;
    try {
      child.kill();
    } catch {
      // ignore
    }
  }

  private _clearRestartTimer(): void {
    if (this._restartTimer === undefined) return;
    clearTimeout(this._restartTimer);
    this._restartTimer = undefined;
  }

  private _scheduleRestart(): void {
    if (!this._autoRestart || this._stopRequested) return;
    // 初始启动失败不重试（避免每次 connect 都多等 3 轮退避）；只在曾经连上过之后自愈。
    if (!this._hasConnectedOnce) return;
    if (this._restartTimer !== undefined) return;
    if (this._restartCount >= this._maxRestarts) return;

    this._restartCount += 1;
    this._status = 'reconnecting';
    const delayMs = this._restartBackoffMs * 2 ** (this._restartCount - 1);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = undefined;
      if (this._stopRequested) return;
      void this.start();
    }, delayMs);
    this._restartTimer.unref?.();
  }

  private _onStdout(chunk: string): void {
    this._stdoutBuf += chunk;
    // 按 newline 切片分发（NDJSON 帧同步）；biome 不喜欢 assign-in-expr / noImplicitAnyLet
    // 故显式取 idx 数值 → 复用 while 跳出条件
    let idx = this._stdoutBuf.indexOf('\n');
    while (idx !== -1) {
      const line = this._stdoutBuf.slice(0, idx).trim();
      this._stdoutBuf = this._stdoutBuf.slice(idx + 1);
      if (line.length > 0) this._dispatchLine(line);
      idx = this._stdoutBuf.indexOf('\n');
    }
  }

  private _dispatchLine(line: string): void {
    let msg: JsonRpcResponse | JsonRpcNotification;
    try {
      msg = JSON.parse(line) as JsonRpcResponse | JsonRpcNotification;
    } catch (_e) {
      // stderr-like non-JSON output：忽略（MCP server 可能输出调试信息）
      return;
    }
    if ('id' in msg && typeof msg.id === 'number') {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      clearTimeout(p.timer);
      if ('error' in msg && msg.error) {
        p.reject(new Error(`mcp ${this.config.id} ${msg.error.message} (code=${msg.error.code})`));
      } else {
        p.resolve((msg as JsonRpcResponse).result);
      }
      return;
    }
    // ADR-0092：server 主动推送的自定义 notification —— 分发给订阅者；
    //   未订阅的 method 静默忽略（此前一律丢弃，投屏帧流由此打通）。
    if ('method' in msg && typeof msg.method === 'string') {
      const set = this._notificationHandlers.get(msg.method);
      if (set === undefined || set.size === 0) return;
      for (const handler of set) {
        try {
          handler(msg.params);
        } catch {
          // 单个订阅者抛错不能中断其它订阅者 / 主流程
        }
      }
    }
  }

  private _onStderr(chunk: string): void {
    this._stderrBuf += chunk;
    let idx = this._stderrBuf.indexOf('\n');
    while (idx !== -1) {
      const line = this._stderrBuf.slice(0, idx).trim();
      this._stderrBuf = this._stderrBuf.slice(idx + 1);
      if (line.length > 0) {
        // 不引入 logger 依赖；写到 stderr 即可（用户 / 测试捕获）
        process.stderr.write(`[mcp:${this.config.id}] ${line}\n`);
      }
      idx = this._stderrBuf.indexOf('\n');
    }
  }

  private _send(method: string, params: unknown, id: number | null): void {
    if (!this._child?.stdin) {
      throw new Error(`mcp ${this.config.id}: stdin closed`);
    }
    const envelope: JsonRpcRequest | JsonRpcNotification =
      id === null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params };
    this._child.stdin.write(`${JSON.stringify(envelope)}\n`);
  }

  private _sendNotification(method: string, params: unknown): void {
    this._send(method, params, null);
  }

  private async _request(method: string, params: unknown): Promise<unknown> {
    if (!this._child?.stdin) {
      throw new Error(`mcp ${this.config.id}: stdin closed (request ${method})`);
    }
    const id = this._nextId++;
    return this._enqueue(
      () =>
        new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => {
            this._pending.delete(id);
            reject(new Error(`mcp ${this.config.id}: ${method} timeout after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
          this._pending.set(id, { resolve, reject, timer });
          this._send(method, params, id);
        }),
    );
  }

  // 单流互斥：串行化所有请求避免交错
  private _enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this._chain.then(fn, fn);
    this._chain = next.catch(() => undefined);
    return next as Promise<T>;
  }
}

// ─── StdioMcpClient 用于 PluginTransportAdapter 适配层 ─────
//   §9.5：McpBridge 仍持有 McpTransportAdapter 接口；StdioMcpClient 可直接用
//   （start/listTools/callTool 签名一致）。
export function createStdioMcpClient(opts: StdioMcpClientOptions): StdioMcpClient {
  return new StdioMcpClient(opts);
}

// re-export 给测试：超时 / sleep
export const sleep = delay;
