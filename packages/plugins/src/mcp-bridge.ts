// SPEC §9.5 / §19 M4-01 — McpBridge（MCP 客户端）
//   §9.5 三传输：stdio / SSE / streamable_http
//   §9.5 接入规则：
//     1) 工具名前缀 `mcp__<serverId>__<toolName>`
//     2) permission：默认 write；readOnlyHint→readonly；destructiveHint/openWorldHint→dangerous/network
//     3) origin='mcp'，stages 默认全阶段
//     4) server 启动失败不阻塞内核；status='error'
//     5) 工具经 Guard + Hooks；autoApprove 仅 readonly
//     6) resources→artifact；prompts→斜杠命令
//
// H-1 / ADR-0028：stdio 传输由 ./mcp-stdio-client.ts 真实实现（spawn + JSON-RPC）；
//   SSE / streamable_http 留待 H-2。

import type {
  IsoTimestamp,
  McpConnection,
  McpPromptInfo,
  McpResourceInfo,
  McpServerConfig,
  McpServerStatus,
  McpServerStatusEntry,
  McpToolHints,
  McpToolInfo,
  McpTransport,
  PermissionTier,
  Tool,
  ToolExecutionContext,
  ToolManifest,
  ToolResult,
} from '@shanhai/contracts';
// §browser-session（ADR-0095）：会话 id 在 MCP 请求 `_meta` 里的键名（值导出，非类型）。
import { MCP_SESSION_META_KEY } from '@shanhai/contracts';
import { McpToolError, type McpToolMediaOutput } from './mcp-media.ts';
import { createMcpSdkAdapter } from './mcp-sdk-adapter.ts';
import { StdioMcpClient, type StdioSpawnFn } from './mcp-stdio-client.ts';

// §9.5 + §9.6 桥接：MCP 工具被包成 Tool<I, O> 后才能挂到 kernel 的 ToolRegistry。
//   registry 没有直接依赖，但下游 runtime/CLI/Hooks 都消费 contracts.Tool 接口。
//   此处仅做最小面适配：导入 Tool / ToolExecutionContext / ToolResult。

/**
 * 2026-11-18：MCP 工具中「面向 UI、不注册给模型」的名单。
 *   browser_preview 是桌面预览面板的控制通道（IPC 直连 bridge.callTool，不经过本名单），
 *   暴露给模型会让它随意启停投屏，与用户面板状态不一致（实测「面板运行中但画面空白」）。
 */
const MODEL_HIDDEN_MCP_TOOLS = new Set(['browser_preview']);

// ─── 1. 传输抽象 ──────────────────────────────────────
export interface McpTransportAdapter {
  readonly kind: McpTransport;
  start(): Promise<void>;
  stop(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  listResources(): Promise<McpResourceInfo[]>;
  listPrompts(): Promise<McpPromptInfo[]>;
  callTool(name: string, args: unknown, meta?: Record<string, unknown>): Promise<unknown>;
  /** ADR-0091：带媒体（图片）的调用；未实现的适配器由 bridge 兜底（media=[]）。 */
  callToolWithMedia?(
    name: string,
    args: unknown,
    meta?: Record<string, unknown>,
  ): Promise<import('./mcp-media.ts').McpToolMediaOutput>;
  /**
   * ADR-0092：订阅 server 主动推送的自定义 notification（如投屏帧）。
   *   未实现的传输由 bridge 返回 no-op 退订（订阅方自行降级）。
   */
  onNotification?(method: string, handler: (params: unknown) => void): () => void;
  readResource?(uri: string): Promise<{ content: string; mimeType?: string }>;
  // H-3 / ADR-0030：§9.5 规则 6 prompts → 斜杠命令映射需要按名渲染
  getPrompt?(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    description?: string;
    messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
  }>;
  status(): McpServerStatus;
  startedAt(): IsoTimestamp | undefined;
  errorMessage(): string | undefined;
}

// ─── 2. Stdio 适配器（薄壳，包装 StdioMcpClient）────────
export interface StdioAdapterOptions {
  // 真实启动子进程；默认用 StdioMcpClient 内部 spawn
  spawn?: StdioSpawnFn;
}

export class StdioMcpAdapter implements McpTransportAdapter {
  readonly kind: McpTransport = 'stdio';
  private readonly client: StdioMcpClient;

  constructor(config: McpServerConfig, options: StdioAdapterOptions = {}) {
    this.client = new StdioMcpClient({
      config,
      ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
    });
  }

  async start(): Promise<void> {
    await this.client.start();
  }
  async stop(): Promise<void> {
    await this.client.stop();
  }
  async listTools(): Promise<McpToolInfo[]> {
    return this.client.listTools();
  }
  async listResources(): Promise<McpResourceInfo[]> {
    return this.client.listResources();
  }
  async listPrompts(): Promise<McpPromptInfo[]> {
    return this.client.listPrompts();
  }
  async callTool(name: string, args: unknown, meta?: Record<string, unknown>): Promise<unknown> {
    return this.client.callTool(name, args, meta);
  }
  async callToolWithMedia(
    name: string,
    args: unknown,
    meta?: Record<string, unknown>,
  ): Promise<McpToolMediaOutput> {
    return this.client.callToolWithMedia(name, args, meta);
  }
  onNotification(method: string, handler: (params: unknown) => void): () => void {
    return this.client.onNotification(method, handler);
  }
  async readResource(uri: string): Promise<{ content: string; mimeType?: string }> {
    // H-3 / ADR-0030：stdio 路径真接 JSON-RPC `resources/read` —— 与 SDK 路径（SSE/streamable_http）
    //   行为对齐；不再抛 'not yet implemented (H-2)'。
    return this.client.readResource(uri);
  }

  async getPrompt(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    description?: string;
    messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
  }> {
    return this.client.getPrompt(name, args);
  }
  status(): McpServerStatus {
    return this.client.status();
  }
  startedAt(): IsoTimestamp | undefined {
    return this.client.startedAt();
  }
  errorMessage(): string | undefined {
    return this.client.errorMessage();
  }
}

// ─── 3. McpBridge 主类 ──────────────────────────────────
export interface McpBridgeOptions {
  defaultTimeoutMs?: number;
  // 传输工厂（允许自定义 stdio/sse/streamable_http 实现）
  transportFactory?: (cfg: McpServerConfig) => McpTransportAdapter;
}

export class McpBridge {
  private readonly connections = new Map<string, McpConnection>();
  private readonly adapters = new Map<string, McpTransportAdapter>();
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly defaultTimeoutMs: number;
  private readonly transportFactory: (cfg: McpServerConfig) => McpTransportAdapter;
  // §9.5 规则 1：manifestName `mcp__<serverId>__<toolName>` → (serverId, originalName)
  //   attachToRegistry 时按这个索引回查 → 构造 Tool.execute 调 callTool(serverId, originalName, args)
  private readonly toolIndex = new Map<string, { serverId: string; originalName: string }>();

  constructor(opts: McpBridgeOptions = {}) {
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30000;
    this.transportFactory =
      opts.transportFactory ??
      ((cfg) => {
        // §9.5 三传输调度：stdio 走自实现薄壳（ADR-0028）；SSE / streamable_http 走 SDK 适配层（ADR-0029）
        if (cfg.transport === 'sse' || cfg.transport === 'streamable_http') {
          return createMcpSdkAdapter(cfg);
        }
        return new StdioMcpAdapter(cfg);
      });
  }

  // §9.5：connect + 工具发现 + 前缀命名
  async connect(cfg: McpServerConfig): Promise<McpConnection> {
    this.configs.set(cfg.id, cfg);
    if (!cfg.enabled) {
      const conn: McpConnection = {
        id: this.makeConnId(),
        serverId: cfg.id,
        status: 'disabled',
        tools: [],
      };
      this.connections.set(conn.id, conn);
      return conn;
    }

    const adapter = this.transportFactory(cfg);
    this.adapters.set(cfg.id, adapter);
    try {
      await this.startWithTimeout(adapter, cfg.timeoutMs || this.defaultTimeoutMs);
      const tools = await this.discoverTools(adapter, cfg);
      const prompts = await this.discoverPrompts(adapter);
      const startedAt = adapter.startedAt();
      const errorMessage = adapter.errorMessage();
      const conn: McpConnection = {
        id: this.makeConnId(),
        serverId: cfg.id,
        status: adapter.status(),
        ...(startedAt ? { connectedAt: startedAt as IsoTimestamp } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        tools,
        ...(prompts.length > 0 ? { prompts } : {}),
      };
      this.connections.set(conn.id, conn);
      return conn;
    } catch (e) {
      // §9.5 规则 4：启动失败不得阻塞内核
      const conn: McpConnection = {
        id: this.makeConnId(),
        serverId: cfg.id,
        status: 'error',
        errorMessage: (e as Error).message,
        tools: [],
      };
      this.connections.set(conn.id, conn);
      return conn;
    }
  }

  private async startWithTimeout(adapter: McpTransportAdapter, ms: number): Promise<void> {
    await Promise.race([
      adapter.start(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`mcp connect timeout after ${ms}ms`)), ms);
      }),
    ]);
  }

  // §9.5 规则 1：工具名统一加前缀
  private async discoverTools(
    adapter: McpTransportAdapter,
    cfg: McpServerConfig,
  ): Promise<ToolManifest[]> {
    const tools = await adapter.listTools();
    const allow = new Set(cfg.toolAllowlist);
    const deny = new Set(cfg.toolDenylist);
    return tools
      .filter((t) => {
        if (allow.size > 0 && !allow.has(t.name)) return false;
        if (deny.has(t.name)) return false;
        return true;
      })
      .map((t) => this.toManifest(cfg, t));
  }

  // §9.5 规则 2：权限映射
  private toManifest(cfg: McpServerConfig, info: McpToolInfo): ToolManifest {
    const baseName = `mcp__${cfg.id}__${info.name}`;
    const tier = mapPermissionTier(info.hints, cfg.permissionTierOverride);
    this.toolIndex.set(baseName, { serverId: cfg.id, originalName: info.name });
    return {
      name: baseName,
      version: '1.0.0',
      title: `${cfg.id}:${info.name}`,
      description: info.description ?? `MCP tool from ${cfg.id}`,
      whenToUse: `Use when calling ${info.name} on the ${cfg.id} MCP server`,
      inputSchema: info.inputSchema ?? {},
      permission: tier,
      cost: { tier: 'medium', estOutputBytes: 4096, typicalDurationMs: 5000 },
      stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
      tags: ['mcp'],
      concurrencySafe: false,
      externalizesResult: true,
      timeoutMs: cfg.timeoutMs || 30000,
      retryable: false,
      maxRetries: 0,
      requires: [],
      origin: 'mcp',
      cacheable: false,
      schemaTokens: 200,
    };
  }

  listTools(connId: string): ToolManifest[] {
    return this.connections.get(connId)?.tools ?? [];
  }

  // H-3 / ADR-0030：拉取 server 暴露的 prompts（best-effort；server 可不实现）
  private async discoverPrompts(adapter: McpTransportAdapter): Promise<McpPromptInfo[]> {
    try {
      return await adapter.listPrompts();
    } catch {
      return [];
    }
  }

  async disconnect(serverId: string): Promise<void> {
    const adapter = this.adapters.get(serverId);
    if (adapter) {
      await adapter.stop();
      this.adapters.delete(serverId);
    }
    for (const [connId, conn] of this.connections) {
      if (conn.serverId === serverId) this.connections.delete(connId);
    }
    this.configs.delete(serverId);
  }

  // §9.5 状态查询
  status(): McpServerStatusEntry[] {
    const out: McpServerStatusEntry[] = [];
    for (const conn of this.connections.values()) {
      out.push({
        id: conn.serverId,
        status: this.liveStatus(conn),
        toolCount: conn.tools.length,
        ...(conn.connectedAt ? { connectedAt: conn.connectedAt } : {}),
        ...(conn.errorMessage ? { errorMessage: conn.errorMessage } : {}),
      });
    }
    return out;
  }

  // ADR-0090：连接对象保存的是 connect 时的快照；适配器可能已在后台重启，
  //   status 必须读实时状态，否则 watchdog 的 reconnecting/connected 对 UI 不可见。
  private liveStatus(conn: McpConnection): McpServerStatus {
    return this.adapters.get(conn.serverId)?.status() ?? conn.status;
  }

  getConnection(connId: string): McpConnection | undefined {
    const conn = this.connections.get(connId);
    return conn === undefined ? undefined : { ...conn, status: this.liveStatus(conn) };
  }

  // §19 M4-04 / ADR-0062：按 serverId 查 connection（IPC handler 用）
  getConnectionByServerId(serverId: string): McpConnection | undefined {
    for (const conn of this.connections.values()) {
      if (conn.serverId === serverId) {
        return { ...conn, status: this.liveStatus(conn) };
      }
    }
    return undefined;
  }

  // §19 M4-04 / ADR-0062：列所有 server config（IPC handler 用）
  listConfigs(): McpServerConfig[] {
    return Array.from(this.configs.values());
  }

  // §9.5 规则 6：resources → artifact
  async listResources(serverId: string): Promise<McpResourceInfo[]> {
    const adapter = this.adapters.get(serverId);
    if (!adapter) return [];
    return adapter.listResources();
  }

  async readResource(
    serverId: string,
    uri: string,
  ): Promise<{ content: string; mimeType?: string } | null> {
    const adapter = this.adapters.get(serverId);
    if (!adapter?.readResource) return null;
    return adapter.readResource(uri);
  }

  // §9.5 规则 6：prompts → 斜杠命令（详见 §9.8 映射）
  async listPrompts(serverId: string): Promise<McpPromptInfo[]> {
    const adapter = this.adapters.get(serverId);
    if (!adapter) return [];
    return adapter.listPrompts();
  }

  async callTool(
    serverId: string,
    name: string,
    args: unknown,
    meta?: Record<string, unknown>,
  ): Promise<unknown> {
    const adapter = this.adapters.get(serverId);
    if (!adapter) {
      throw new Error(`mcp server not attached: ${serverId}`);
    }
    return adapter.callTool(name, args, meta);
  }

  /** ADR-0091：带媒体的调用。适配器未实现时退田 callTool（media=[]，显式无图）。 */
  async callToolWithMedia(
    serverId: string,
    name: string,
    args: unknown,
    meta?: Record<string, unknown>,
  ): Promise<McpToolMediaOutput> {
    const adapter = this.adapters.get(serverId);
    if (!adapter) {
      throw new Error(`mcp server not attached: ${serverId}`);
    }
    if (adapter.callToolWithMedia !== undefined) {
      return adapter.callToolWithMedia(name, args, meta);
    }
    return { value: await adapter.callTool(name, args, meta), media: [] };
  }

  /**
   * ADR-0092：订阅 server 主动推送的自定义 notification（如投屏帧）。
   *   server 未连接、或传输适配器未实现 onNotification（SSE/streamable_http SDK 路径）时，
   *   返回 no-op 退订函数 —— 订阅方自行降级（预览面板显示「投屏不可用」）。
   */
  onNotification(serverId: string, method: string, handler: (params: unknown) => void): () => void {
    const adapter = this.adapters.get(serverId);
    if (!adapter?.onNotification) return () => {};
    return adapter.onNotification(method, handler);
  }

  // §9.5 规则 6 + §9.8：prompts/get —— 斜杠命令触发时调
  async getPrompt(
    serverId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    description?: string;
    messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
  } | null> {
    const adapter = this.adapters.get(serverId);
    if (!adapter?.getPrompt) return null;
    return adapter.getPrompt(name, args);
  }

  // H-3 / ADR-0030：把所有 connection 的 prompts 一次性注册为 SlashCommand
  //   - 命令名 `mcp__<serverId>__<promptName>`（与 §9.5 规则 1 工具前缀命名一致）
  //   - invoke 时通过 registerFromMcpPromptWithHandler 注入的 handler 真正调
  //     bridge.getPrompt(serverId, name, args) —— 渲染 messages 文本返回
  //   - token → 命名参数解析：argv-style（`/prompt k1=v1 k2=v2`）简单 key=value
  //   返回注册数量
  registerPrompts(slashRegistry: SlashCommandRegistryLike): number {
    let count = 0;
    for (const conn of this.connections.values()) {
      for (const p of conn.prompts ?? []) {
        const slashName = `mcp__${conn.serverId}__${p.name}`;
        const promptArgs = (p.arguments ?? []).map((a) => ({
          name: a.name,
          required: a.required === true,
          description: a.description ?? '',
        }));
        const serverId = conn.serverId;
        const originalName = p.name;
        slashRegistry.registerFromMcpPromptWithHandler(
          slashName,
          p.description ?? `MCP prompt from ${serverId}`,
          promptArgs,
          async (_cmd, tokens) => {
            const args = parsePromptTokens(tokens, promptArgs);
            const result = await this.getPrompt(serverId, originalName, args);
            if (result === null) {
              return { text: `mcp prompt ${serverId}:${originalName} unavailable` };
            }
            const out = formatDescribe({ description: result.description });
            const body = result.messages
              .map((m) => {
                const c = m.content;
                if (typeof c === 'object' && c !== null && 'text' in c) {
                  return `[${m.role}] ${String((c as { text: unknown }).text)}`;
                }
                return `[${m.role}] ${JSON.stringify(c)}`;
              })
              .join('\n\n');
            return { text: out ? `${out}\n\n${body}` : body };
          },
        );
        count += 1;
      }
    }
    return count;
  }

  // §9.5：批量 connect（顺序执行；一个 server 启动失败不阻塞其他 server —— connect 已自带 try/catch）
  async connectAll(configs: readonly McpServerConfig[]): Promise<McpConnection[]> {
    const out: McpConnection[] = [];
    for (const cfg of configs) {
      out.push(await this.connect(cfg));
    }
    return out;
  }

  // §9.5 接线：把所有成功连接的 manifest 包成 Tool<Record<string,unknown>, unknown>，
  //   注册到 kernel ToolRegistry；status='error' / 'disabled' 的连接无 tools 可注册（已空）。
  //   重复调用去重：以 manifest.name 为键，registry.register(replace) 兜底。
  attachToRegistry(registry: { register(tool: Tool, opts?: { replace?: boolean }): void }): number {
    let count = 0;
    for (const conn of this.connections.values()) {
      for (const manifest of conn.tools) {
        const idx = this.toolIndex.get(manifest.name);
        if (!idx) continue;
        // 2026-11-18：browser_preview 是桌面预览面板的 UI 控制通道（IPC 直连
        //   bridge.callTool，不受本过滤器影响）。暴露给模型会让它随意启停投屏，
        //   与用户面板状态不一致 —— 实测导致「面板显示运行中但画面空白」。
        if (MODEL_HIDDEN_MCP_TOOLS.has(idx.originalName)) continue;
        registry.register(this.buildTool(manifest, idx.serverId, idx.originalName), {
          replace: true,
        });
        count++;
      }
    }
    return count;
  }

  // §9.5 拆卸：disconnect + 从 registry 反注册；count = 实际从 registry 移除的工具数
  detachFromRegistry(registry: { unregister(name: string): void }): number {
    let count = 0;
    for (const manifestName of this.toolIndex.keys()) {
      registry.unregister(manifestName);
      count++;
    }
    return count;
  }

  // §9.5：单个 manifest → Tool 适配器。validate 接受 object/null（schema 由 MCP server 端校验，
  //   本层只做最小面类型守门）；execute 调 mcpBridge.callTool(serverId, originalName, args)，
  //   并把 result 统一包成 ToolResult<unknown>。
  private buildTool(
    manifest: ToolManifest,
    serverId: string,
    originalName: string,
  ): Tool<Record<string, unknown>, unknown> {
    const self = this;
    return {
      manifest,
      validate(input: unknown): ToolResult<Record<string, unknown>> {
        // MCP 工具入参约定：JSON object（部分 server 也接受 null）；非 object 一律拒绝
        if (input === null || input === undefined) return { ok: true, value: {} };
        if (typeof input !== 'object' || Array.isArray(input)) {
          return {
            ok: false,
            error: new Error(`mcp tool ${serverId}:${originalName} expects object input`),
          };
        }
        return { ok: true, value: input as Record<string, unknown> };
      },
      async execute(
        input: Record<string, unknown>,
        ctx: ToolExecutionContext,
      ): Promise<ToolResult<unknown>> {
        try {
          // ADR-0091：走带媒体路径；media 进 ToolResult.Ok.media（单向可选字段）。
          // §browser-session（ADR-0095）：把当前会话 id 放进请求 `_meta` ——
          //   browser host 据此按会话隔离标签页与投屏帧。
          //   模型看不见这个值（不在工具入参 schema 里）。
          const meta: Record<string, unknown> = {
            [MCP_SESSION_META_KEY]: ctx.sessionId,
          };
          const out = await self.callToolWithMedia(serverId, originalName, input, meta);
          return {
            ok: true,
            value: out.value,
            ...(out.media.length > 0 ? { media: out.media } : {}),
          };
        } catch (e) {
          // isError 的 MCP 结果（如浏览器失败自截图）携带 media，不能只丢文本。
          if (e instanceof McpToolError) {
            return {
              ok: false,
              error: e,
              ...(e.media.length > 0 ? { media: e.media } : {}),
            };
          }
          return { ok: false, error: e as Error };
        }
      },
    };
  }

  private makeConnId(): string {
    return `mcp_conn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }
}

// ─── 3.5. SlashCommandRegistry 适配 + helpers ─────────────
export interface SlashCommandRegistryLike {
  registerFromMcpPromptWithHandler(
    name: string,
    description: string,
    args: Array<{ name: string; required: boolean; description: string }>,
    handler: (cmd: unknown, tokens: readonly string[]) => Promise<{ text: string }>,
  ): void;
}

// argv-style key=value 解析；只收集 promptArgs 中声明过的命名参数，未声明或格式错误的 token 忽略。
export function parsePromptTokens(
  tokens: readonly string[],
  promptArgs: ReadonlyArray<{ name: string; required: boolean; description: string }>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(tokens)) return out;
  const declared = new Set(promptArgs.map((a) => a.name));
  for (const raw of tokens) {
    if (typeof raw !== 'string') continue;
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const key = raw.slice(0, eq).trim();
    if (key.length === 0 || !declared.has(key)) continue;
    out[key] = raw.slice(eq + 1);
  }
  return out;
}

// 把 MCP prompt 返回的 description 渲染成可前缀；空描述返回空串，方便调用方拼接。
export function formatDescribe(input: { description?: string | undefined }): string {
  const d = input?.description;
  if (typeof d !== 'string' || d.length === 0) return '';
  return `description: ${d}`;
}

// ─── 4. 权限映射（§9.5 规则 2）────────────────────────
export function mapPermissionTier(
  hints: McpToolHints | undefined,
  override: PermissionTier | undefined,
): PermissionTier {
  if (override) return override;
  // 默认 write；若 readOnlyHint → read
  let tier: PermissionTier = 'write';
  if (hints?.readOnlyHint) tier = 'read';
  // 提升优先级高于降低
  if (hints?.destructiveHint) tier = 'destructive';
  if (hints?.openWorldHint) tier = 'network';
  return tier;
}

// ─── 5. 工厂 ────────────────────────────────────────
export function createMcpBridge(opts?: McpBridgeOptions): McpBridge {
  return new McpBridge(opts);
}
