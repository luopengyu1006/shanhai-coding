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
// 本文件实现 McpBridge 抽象接口 + 传输抽象（stdio 占位实现）。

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
  ToolManifest,
} from '@shanhai/contracts';

// ─── 1. 传输抽象 ──────────────────────────────────────
export interface McpTransportAdapter {
  readonly kind: McpTransport;
  start(): Promise<void>;
  stop(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  listResources(): Promise<McpResourceInfo[]>;
  listPrompts(): Promise<McpPromptInfo[]>;
  callTool(name: string, args: unknown): Promise<unknown>;
  readResource?(uri: string): Promise<{ content: string; mimeType?: string }>;
  status(): McpServerStatus;
  startedAt(): IsoTimestamp | undefined;
  errorMessage(): string | undefined;
}

export interface StdioAdapterOptions {
  // 真实启动子进程；默认 noop（用于测试与降级）
  spawn?: (command: string, args: string[], env: Record<string, string>) => number;
}

// ─── 2. Stdio 适配器（占位实现）───────────────────────
export class StdioMcpAdapter implements McpTransportAdapter {
  readonly kind: McpTransport = 'stdio';
  private _status: McpServerStatus = 'connecting';
  private _startedAt?: IsoTimestamp;
  private _error?: string;
  private _tools: McpToolInfo[] = [];
  private _process?: { pid: number };
  private readonly options: StdioAdapterOptions;
  private readonly config: McpServerConfig;

  constructor(config: McpServerConfig, options: StdioAdapterOptions = {}) {
    this.config = config;
    this.options = options;
  }

  async start(): Promise<void> {
    if (!this.config.command) {
      this._status = 'error';
      this._error = 'stdio transport requires command';
      return;
    }
    try {
      const pid =
        this.options.spawn?.(this.config.command, this.config.args ?? [], this.config.env ?? {}) ??
        0;
      this._process = { pid };
      this._status = 'connected';
      this._startedAt = new Date().toISOString() as IsoTimestamp;
      // §9.5：MCP 工具发现（占位：等待真实 SDK 接入）
      this._tools = [];
    } catch (e) {
      this._status = 'error';
      this._error = (e as Error).message;
    }
  }

  async stop(): Promise<void> {
    delete (this as unknown as { _process?: unknown })._process;
    this._status = 'disabled';
  }

  async listTools(): Promise<McpToolInfo[]> {
    return this._tools;
  }

  async listResources(): Promise<McpResourceInfo[]> {
    return [];
  }

  async listPrompts(): Promise<McpPromptInfo[]> {
    return [];
  }

  async callTool(_name: string, args: unknown): Promise<unknown> {
    // §9.5：实际 MCP SDK 接入在此处
    return { ok: true, args };
  }

  status(): McpServerStatus {
    return this._status;
  }

  errorMessage(): string | undefined {
    return this._error;
  }

  startedAt(): IsoTimestamp | undefined {
    return this._startedAt;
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

  constructor(opts: McpBridgeOptions = {}) {
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30000;
    this.transportFactory = opts.transportFactory ?? ((cfg) => new StdioMcpAdapter(cfg));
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
      const startedAt = adapter.startedAt();
      const errorMessage = adapter.errorMessage();
      const conn: McpConnection = {
        id: this.makeConnId(),
        serverId: cfg.id,
        status: adapter.status(),
        ...(startedAt ? { connectedAt: startedAt as IsoTimestamp } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        tools,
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
        status: conn.status,
        toolCount: conn.tools.length,
        ...(conn.connectedAt ? { connectedAt: conn.connectedAt } : {}),
        ...(conn.errorMessage ? { errorMessage: conn.errorMessage } : {}),
      });
    }
    return out;
  }

  getConnection(connId: string): McpConnection | undefined {
    return this.connections.get(connId);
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

  async callTool(serverId: string, name: string, args: unknown): Promise<unknown> {
    const adapter = this.adapters.get(serverId);
    if (!adapter) throw new Error(`mcp server not connected: ${serverId}`);
    return adapter.callTool(name, args);
  }

  private makeConnId(): string {
    return `mcp_conn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }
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
