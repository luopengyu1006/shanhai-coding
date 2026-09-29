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
import { createMcpSdkAdapter } from './mcp-sdk-adapter.ts';
import { StdioMcpClient, type StdioSpawnFn } from './mcp-stdio-client.ts';

// §9.5 + §9.6 桥接：MCP 工具被包成 Tool<I, O> 后才能挂到 kernel 的 ToolRegistry。
//   registry 没有直接依赖，但下游 runtime/CLI/Hooks 都消费 contracts.Tool 接口。
//   此处仅做最小面适配：导入 Tool / ToolExecutionContext / ToolResult。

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
  async callTool(name: string, args: unknown): Promise<unknown> {
    return this.client.callTool(name, args);
  }
  async readResource(uri: string): Promise<{ content: string; mimeType?: string }> {
    const resources = await this.client.listResources();
    const resource = resources.find((r) => r.uri === uri);
    if (!resource) throw new Error(`mcp resource not found: ${uri}`);
    // McpTransportAdapter.readResource 在 §9.5 规则 6 留给 H-2；本卡只返元数据
    throw new Error(`mcp readResource not yet implemented for ${uri} (H-2)`);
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
        _ctx: ToolExecutionContext,
      ): Promise<ToolResult<unknown>> {
        try {
          const result = await self.callTool(serverId, originalName, input);
          return { ok: true, value: result };
        } catch (e) {
          return { ok: false, error: e as Error };
        }
      },
    };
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
