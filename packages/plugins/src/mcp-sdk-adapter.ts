// H-2 / ADR-0029：MCP SDK 适配层 —— 把 @modelcontextprotocol/sdk 的 Client 包成
//   §9.5 / `McpTransportAdapter` 接口形状（start/listTools/listResources/listPrompts/
//   callTool/readResource/status/startedAt/errorMessage）。
//
// 设计要点：
//   1) stdio 仍走自实现 `StdioMcpClient`（H-1 / ADR-0028）；SSE 与 streamable_http 走 SDK。
//   2) SDK Client 内部自动完成 initialize 握手（Client.connect(transport)）。
//   3) SDK listTools/callTool/listResources/listPrompts/readResource 形状与
//      contracts.McpToolInfo 等对齐；这里做归一化（结构型 → contracts 形态）。
//   4) timeout 隔离：MCP server 启动失败 → status='error' + errorMessage（§9.5 规则 4）。
//   5) readResource 在 stdio 路径仍抛 'not yet implemented (H-2)'；在 SDK 路径真实
//      调 client.readResource()（满足 §19 M4-03「双向可用」要求）。
//   6) headers 透传（McpServerConfig.headers）—— 鉴权 token / API key / 自定义。
//   7) 请求超时由 SDK RequestOptions.timeout 实现（per-request）。

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  IsoTimestamp,
  McpPromptInfo,
  McpResourceInfo,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
} from '@shanhai/contracts';
import type { McpTransportAdapter } from './mcp-bridge.ts';
import { type McpToolMediaOutput, parseMcpCallResult } from './mcp-media.ts';

export interface McpSdkAdapterOptions {
  /** SDK 默认 fetch（默认 = globalThis.fetch）；测试可注入 fake */
  fetch?: typeof globalThis.fetch;
}

// ─── SDK 适配层（共享 Client 实例 + 三个 transport 工厂）────────
export abstract class McpSdkAdapter implements McpTransportAdapter {
  readonly kind: 'sse' | 'streamable_http' = 'streamable_http';
  protected readonly config: McpServerConfig;
  protected readonly client: Client;
  protected _status: McpServerStatus = 'connecting';
  protected _startedAt: IsoTimestamp | undefined;
  protected _error: string | undefined;

  constructor(config: McpServerConfig, _opts: McpSdkAdapterOptions = {}) {
    this.config = config;
    this.client = new Client(
      { name: 'shanhai-cli', version: '0.0.0' },
      { capabilities: { sampling: {}, roots: { listChanged: false } } },
    );
  }

  protected abstract buildTransport(): Transport;

  async start(): Promise<void> {
    try {
      const transport = this.buildTransport();
      await this.client.connect(transport);
      this._status = 'connected';
      this._startedAt = new Date().toISOString() as IsoTimestamp;
    } catch (e) {
      this._status = 'error';
      this._error = (e as Error).message;
    }
  }

  async stop(): Promise<void> {
    try {
      await this.client.close();
    } catch {
      // ignore
    }
    this._status = 'disabled';
  }

  async listTools(): Promise<McpToolInfo[]> {
    const out: McpToolInfo[] = [];
    try {
      const r = (await this.client.listTools()) as { tools: unknown[] };
      for (const t of r.tools) {
        out.push(normalizeTool(t));
      }
    } catch (e) {
      if (this._status === 'connected') {
        this._error = `listTools failed: ${(e as Error).message}`;
      }
    }
    return out;
  }

  async listResources(): Promise<McpResourceInfo[]> {
    const out: McpResourceInfo[] = [];
    try {
      const r = (await this.client.listResources()) as { resources: unknown[] };
      for (const res of r.resources) {
        out.push(normalizeResource(res));
      }
    } catch (e) {
      if (this._status === 'connected') {
        this._error = `listResources failed: ${(e as Error).message}`;
      }
    }
    return out;
  }

  async listPrompts(): Promise<McpPromptInfo[]> {
    const out: McpPromptInfo[] = [];
    try {
      const r = (await this.client.listPrompts()) as { prompts: unknown[] };
      for (const p of r.prompts) {
        out.push(normalizePrompt(p));
      }
    } catch (e) {
      if (this._status === 'connected') {
        this._error = `listPrompts failed: ${(e as Error).message}`;
      }
    }
    return out;
  }

  /**
   * ADR-0091：带媒体（图片）的工具调用；isError 抛 McpToolError（携带 media）。
   *
   *   §browser-session（ADR-0095）：`meta` 进请求 `_meta`（会话 id 走这条路）。
   */
  async callToolWithMedia(
    name: string,
    args: unknown,
    meta?: Record<string, unknown>,
  ): Promise<McpToolMediaOutput> {
    const result = (await this.client.callTool({
      name,
      arguments: args as never,
      ...(meta === undefined ? {} : { _meta: meta }),
    })) as {
      content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
      structuredContent?: unknown;
      isError?: boolean;
    };
    return parseMcpCallResult(this.config.id, name, result);
  }

  async callTool(name: string, args: unknown, meta?: Record<string, unknown>): Promise<unknown> {
    const out = await this.callToolWithMedia(name, args, meta);
    return out.value;
  }

  async readResource(uri: string): Promise<{ content: string; mimeType?: string }> {
    const r = (await this.client.readResource({ uri })) as {
      contents: Array<{ uri?: string; text?: string; blob?: string; mimeType?: string }>;
    };
    const first = r.contents[0];
    if (!first) throw new Error(`mcp readResource returned empty contents for ${uri}`);
    if (typeof first.text === 'string') {
      return { content: first.text, ...(first.mimeType ? { mimeType: first.mimeType } : {}) };
    }
    if (typeof first.blob === 'string') {
      return { content: first.blob, ...(first.mimeType ? { mimeType: first.mimeType } : {}) };
    }
    throw new Error(`mcp readResource contents[0] has neither text nor blob`);
  }

  async getPrompt(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    description?: string;
    messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
  }> {
    const result = (await this.client.getPrompt({
      name,
      arguments: args as Record<string, string>,
    })) as {
      description?: string;
      messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
    };
    return result;
  }

  status(): McpServerStatus {
    return this._status;
  }
  startedAt(): IsoTimestamp | undefined {
    return this._startedAt;
  }
  errorMessage(): string | undefined {
    return this._error;
  }
}

// ─── SSE transport（deprecated by MCP spec，但仍常见）──────────
export class SseMcpAdapter extends McpSdkAdapter {
  override readonly kind: 'sse' = 'sse';

  protected buildTransport(): Transport {
    if (!this.config.url) {
      throw new Error(`sse transport requires url (serverId=${this.config.id})`);
    }
    const url = new URL(this.config.url);
    return new SSEClientTransport(url, this.buildRequestInit());
  }

  protected buildRequestInit(): {
    requestInit?: { headers?: Record<string, string>; signal?: AbortSignal };
  } {
    const headers = this.config.headers;
    if (headers && Object.keys(headers).length > 0) {
      return { requestInit: { headers } };
    }
    return {};
  }
}

// ─── streamable_http transport（推荐；新协议）────────────────
export class StreamableHttpMcpAdapter extends McpSdkAdapter {
  override readonly kind: 'streamable_http' = 'streamable_http';

  protected buildTransport(): Transport {
    if (!this.config.url) {
      throw new Error(`streamable_http transport requires url (serverId=${this.config.id})`);
    }
    const url = new URL(this.config.url);
    return new StreamableHTTPClientTransport(url, this.buildRequestInit()) as unknown as Transport;
  }

  protected buildRequestInit(): {
    requestInit?: { headers?: Record<string, string>; signal?: AbortSignal };
  } {
    const headers = this.config.headers;
    if (headers && Object.keys(headers).length > 0) {
      return { requestInit: { headers } };
    }
    return {};
  }
}

// ─── 归一化工具（SDK 结构 → contracts 形态）────────────────
function normalizeTool(raw: unknown): McpToolInfo {
  if (typeof raw !== 'object' || raw === null) {
    return { name: '' };
  }
  const o = raw as {
    name?: unknown;
    description?: unknown;
    inputSchema?: unknown;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
  };
  const hints = o.annotations
    ? {
        ...(o.annotations.readOnlyHint !== undefined
          ? { readOnlyHint: o.annotations.readOnlyHint }
          : {}),
        ...(o.annotations.destructiveHint !== undefined
          ? { destructiveHint: o.annotations.destructiveHint }
          : {}),
        ...(o.annotations.openWorldHint !== undefined
          ? { openWorldHint: o.annotations.openWorldHint }
          : {}),
      }
    : undefined;
  const out: McpToolInfo = { name: typeof o.name === 'string' ? o.name : '' };
  if (typeof o.description === 'string') out.description = o.description;
  if (o.inputSchema !== undefined) out.inputSchema = o.inputSchema;
  if (hints && Object.keys(hints).length > 0) out.hints = hints;
  return out;
}

function normalizeResource(raw: unknown): McpResourceInfo {
  if (typeof raw !== 'object' || raw === null) {
    return { uri: '', name: '' };
  }
  const o = raw as { uri?: unknown; name?: unknown; description?: unknown; mimeType?: unknown };
  return {
    uri: typeof o.uri === 'string' ? o.uri : '',
    name: typeof o.name === 'string' ? o.name : '',
    ...(typeof o.description === 'string' ? { description: o.description } : {}),
    ...(typeof o.mimeType === 'string' ? { mimeType: o.mimeType } : {}),
  };
}

function normalizePrompt(raw: unknown): McpPromptInfo {
  if (typeof raw !== 'object' || raw === null) {
    return { name: '' };
  }
  const o = raw as {
    name?: unknown;
    description?: unknown;
    arguments?: Array<{ name?: string; required?: boolean; description?: string }>;
  };
  const args =
    Array.isArray(o.arguments) && o.arguments.every((a) => typeof a === 'object' && a !== null)
      ? (o.arguments as Array<{ name?: string; required?: boolean; description?: string }>).map(
          (a) => ({
            name: typeof a.name === 'string' ? a.name : '',
            required: a.required === true,
            ...(typeof a.description === 'string' ? { description: a.description } : {}),
          }),
        )
      : undefined;
  return {
    name: typeof o.name === 'string' ? o.name : '',
    ...(typeof o.description === 'string' ? { description: o.description } : {}),
    ...(args ? { arguments: args } : {}),
  };
}

// ─── 工厂：根据 cfg.transport 选择适配器实现 ──────────────────
export function createMcpSdkAdapter(
  config: McpServerConfig,
  opts?: McpSdkAdapterOptions,
): McpSdkAdapter {
  if (config.transport === 'sse') return new SseMcpAdapter(config, opts);
  if (config.transport === 'streamable_http') return new StreamableHttpMcpAdapter(config, opts);
  throw new Error(
    `createMcpSdkAdapter: unknown transport '${config.transport}' (serverId=${config.id})`,
  );
}
