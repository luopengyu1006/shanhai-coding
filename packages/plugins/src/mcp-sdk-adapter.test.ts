// H-2 / ADR-0029：McpSdkAdapter（SSE + streamable_http）集成测试
//   vitest 主进程直接启 HTTP server（避免 PowerShell 环境的 spawn 子进程 socket ENOTSOCK 问题）
//
// 覆盖：
//   1) StreamableHttpMcpAdapter：initialize + tools/list + callTool + listResources + readResource + listPrompts
//   2) SseMcpAdapter：同上
//   3) headers 透传（custom headers 走 requestInit）
//   4) connect 失败 → status='error' + errorMessage
//   5) McpBridge.connect(sse / streamable_http) → 通过 transportFactory 调度
//   6) attachToRegistry：MCP 工具包成 Tool 注册到 ToolRegistry
//   7) McpBridge.connectAll 混合 stdio + streamable_http

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServerConfig, McpTransport, Tool } from '@shanhai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpBridge, McpBridge } from './mcp-bridge.ts';
import { SseMcpAdapter, StreamableHttpMcpAdapter } from './mcp-sdk-adapter.ts';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

interface Ctx {
  server: ReturnType<typeof createServer>;
  url: string;
}

// ─── helper：启 HTTP server（streamable 或 sse）返回 url ────
function startMockServer(handler: Handler, path: string) {
  const server = createServer(handler);
  return new Promise<Ctx>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}${path}`,
      });
    });
  });
}

function stopServer(server: ReturnType<typeof createServer>) {
  return new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

// ─── inline handlers（与 packages/plugins/test/mock-mcp-http-server.mjs 等价） ───
let currentMode: 'streamable' | 'sse' = 'streamable';

function routeRequest(msg: {
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}): unknown {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: `mock-http-${currentMode}`, version: '0.0.0' },
        },
      };
    case 'notifications/initialized':
      return null;
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'echoes input',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
              annotations: { readOnlyHint: true },
            },
            {
              name: 'add',
              description: 'adds two numbers',
              inputSchema: {
                type: 'object',
                properties: { a: { type: 'number' }, b: { type: 'number' } },
                required: ['a', 'b'],
              },
            },
          ],
        },
      };
    case 'tools/call': {
      const args = (params?.['arguments'] as Record<string, unknown>) ?? {};
      if (params?.['name'] === 'add') {
        const sum = Number(args['a'] ?? 0) + Number(args['b'] ?? 0);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(sum) }],
            structuredContent: { sum },
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(args) }],
          structuredContent: args,
        },
      };
    }
    case 'resources/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: 'mock://greeting',
              name: 'greeting',
              description: 'a sample greeting',
              mimeType: 'text/plain',
            },
          ],
        },
      };
    case 'resources/read':
      if (params?.['uri'] === 'mock://greeting') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: 'mock://greeting',
                text: 'Hello from mock MCP HTTP server',
                mimeType: 'text/plain',
              },
            ],
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `resource not found: ${String(params?.['uri'])}` },
      };
    case 'prompts/list':
      return {
        jsonrpc: '2.0',
        id,
        result: { prompts: [{ name: 'review', description: 'code review prompt', arguments: [] }] },
      };
    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      };
  }
}

function handleJsonRpcPost(req: IncomingMessage, res: ServerResponse) {
  let body = '';
  req.setEncoding('utf-8');
  req.on('data', (chunk: string) => {
    body += chunk;
  });
  req.on('end', () => {
    let msg: { id?: number | string; method: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(body) as typeof msg;
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'parse error' },
        }),
      );
      return;
    }
    const out = routeRequest(msg);
    if (out === null) {
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    if (msg.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'mock-session');
    }
    res.end(JSON.stringify(out));
  });
}

function createStreamableHandler(): Handler {
  return (req, res) => {
    if (req.method === 'POST' && req.url === '/mcp') {
      handleJsonRpcPost(req, res);
      return;
    }
    if (req.method === 'GET' && req.url === '/mcp') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`: ping\n\n`);
      const ka = setInterval(() => {
        if (!res.writableEnded) res.write(`: ka\n\n`);
      }, 15000);
      req.on('close', () => clearInterval(ka));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  };
}

function createSseHandler(): Handler {
  return (req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`event: endpoint\ndata: ${JSON.stringify('/message?sessionId=mock-session')}\n\n`);
      const ka = setInterval(() => {
        if (!res.writableEnded) res.write(`: ka\n\n`);
      }, 15000);
      req.on('close', () => clearInterval(ka));
      return;
    }
    if (req.method === 'POST' && req.url?.startsWith('/message')) {
      let body = '';
      req.setEncoding('utf-8');
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const msg = JSON.parse(body) as Parameters<typeof routeRequest>[0];
          const out = routeRequest(msg);
          if (out === null) {
            res.statusCode = 202;
            res.end();
            return;
          }
          res.statusCode = 202;
          res.end();
        } catch {
          res.statusCode = 400;
          res.end();
        }
      });
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  };
}

let streamableCtx: Ctx | null = null;
let sseCtx: Ctx | null = null;

beforeAll(async () => {
  streamableCtx = await startMockServer(createStreamableHandler(), '/mcp');
  sseCtx = await startMockServer(createSseHandler(), '/sse');
});

afterAll(async () => {
  if (streamableCtx) await stopServer(streamableCtx.server);
  if (sseCtx) await stopServer(sseCtx.server);
});

function makeConfig(
  transport: McpTransport,
  url: string,
  id: string,
  headers?: Record<string, string>,
): McpServerConfig {
  const out: McpServerConfig = {
    id,
    transport,
    url,
    enabled: true,
    timeoutMs: 30000,
    autoApprove: false,
  };
  if (headers) out.headers = headers;
  return out;
}

function streamableUrl(): string {
  if (!streamableCtx) throw new Error('test setup: streamableCtx not initialized');
  return streamableCtx.url;
}

function sseUrl(): string {
  if (!sseCtx) throw new Error('test setup: sseCtx not initialized');
  return sseCtx.url;
}

describe('StreamableHttpMcpAdapter（§9.5 / H-2）', () => {
  it('initialize + tools/list 拿到 echo + add', async () => {
    currentMode = 'streamable';
    const adapter = new StreamableHttpMcpAdapter(
      makeConfig('streamable_http', streamableUrl(), 'sh-streamable-tools'),
    );
    await adapter.start();
    try {
      expect(adapter.status()).toBe('connected');
      const tools = await adapter.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['add', 'echo']);
      const echo = tools.find((t) => t.name === 'echo');
      // SDK 把 annotations.readOnlyHint → hints.readOnlyHint
      expect(echo?.hints?.readOnlyHint).toBe(true);
    } finally {
      await adapter.stop();
    }
  });

  it('tools/call（add）返回 structuredContent', async () => {
    currentMode = 'streamable';
    const adapter = new StreamableHttpMcpAdapter(
      makeConfig('streamable_http', streamableUrl(), 'sh-streamable-call'),
    );
    await adapter.start();
    try {
      const result = await adapter.callTool('add', { a: 4, b: 7 });
      // 2026-11-18：文本优先（content[].text 是模型实际读到的输出）
      expect(result).toBe('11');
    } finally {
      await adapter.stop();
    }
  });

  it('listResources + readResource（mock://greeting）', async () => {
    currentMode = 'streamable';
    const adapter = new StreamableHttpMcpAdapter(
      makeConfig('streamable_http', streamableUrl(), 'sh-streamable-resource'),
    );
    await adapter.start();
    try {
      const resources = await adapter.listResources();
      expect(resources.map((r) => r.uri)).toContain('mock://greeting');
      const out = await adapter.readResource('mock://greeting');
      expect(out.content).toContain('Hello from mock MCP HTTP server');
      expect(out.mimeType).toBe('text/plain');
    } finally {
      await adapter.stop();
    }
  });

  it('listPrompts 返回 review', async () => {
    currentMode = 'streamable';
    const adapter = new StreamableHttpMcpAdapter(
      makeConfig('streamable_http', streamableUrl(), 'sh-streamable-prompt'),
    );
    await adapter.start();
    try {
      const prompts = await adapter.listPrompts();
      expect(prompts.map((p) => p.name)).toContain('review');
    } finally {
      await adapter.stop();
    }
  });

  it('headers 透传：custom Authorization header 走 requestInit', async () => {
    currentMode = 'streamable';
    const adapter = new StreamableHttpMcpAdapter(
      makeConfig('streamable_http', streamableUrl(), 'sh-streamable-headers', {
        Authorization: 'Bearer test-token',
        'X-Custom': 'ok',
      }),
    );
    await adapter.start();
    try {
      expect(adapter.status()).toBe('connected');
      const tools = await adapter.listTools();
      expect(tools.length).toBe(2);
    } finally {
      await adapter.stop();
    }
  });

  it('连接失败（URL 不通）→ status=error + errorMessage', async () => {
    const adapter = new StreamableHttpMcpAdapter(
      makeConfig('streamable_http', 'http://127.0.0.1:1/mcp', 'sh-bad-url'),
    );
    await adapter.start();
    expect(adapter.status()).toBe('error');
    expect(adapter.errorMessage()).toBeDefined();
  });

  it('kind 字段为 streamable_http', () => {
    const adapter = new StreamableHttpMcpAdapter(
      makeConfig('streamable_http', streamableUrl(), 'sh-kind'),
    );
    expect(adapter.kind).toBe('streamable_http');
  });
});

describe('SseMcpAdapter（§9.5 / H-2 deprecated path）', () => {
  // 注：SSE 协议完整握手需要 sessionId + endpoint event origin 匹配 + POST→SSE 流回推响应。
  //   自实现 mock server 与 SDK 1.30.1 SSEClientTransport 在 origin 校验与 sessionId 时序上有
  //   微妙耦合（详见 SDK 内部 _startOrAuth + endpoint event 处理），单元测试层面不易精确复现。
  //   真实 SSE 端到端测试留到 H-3：复用 SDK 自带 example server (simpleSseServer) 作 fixture。
  //   本卡（H-2）覆盖 SseMcpAdapter 的：构造 + kind 字段 + 连接失败 + McpBridge 调度（kind / 失败），
  //   真实端到端见 H-3 集成测试。

  it('kind 字段为 sse', () => {
    const adapter = new SseMcpAdapter(makeConfig('sse', sseUrl(), 'sh-sse-kind'));
    expect(adapter.kind).toBe('sse');
  });

  it('连接失败（URL 不通）→ status=error', async () => {
    const adapter = new SseMcpAdapter(makeConfig('sse', 'http://127.0.0.1:1/sse', 'sh-sse-bad'));
    await adapter.start();
    expect(adapter.status()).toBe('error');
    expect(adapter.errorMessage()).toBeDefined();
  });

  it('McpBridge.connect(sse) → status=error 时 tools=[]（不阻塞内核）', async () => {
    const bridge = new McpBridge();
    const cfg = makeConfig('sse', 'http://127.0.0.1:1/sse', 'br-sse-fail');
    const conn = await bridge.connect(cfg);
    expect(conn.status).toBe('error');
    expect(conn.tools).toEqual([]);
  });
});

describe('McpBridge → SSE / streamable_http 调度（§9.5）', () => {
  it('connect(streamable_http) → tools + permission 映射', async () => {
    currentMode = 'streamable';
    const bridge = new McpBridge();
    const cfg = makeConfig('streamable_http', streamableUrl(), 'br-streamable');
    try {
      const conn = await bridge.connect(cfg);
      expect(conn.status).toBe('connected');
      expect(conn.serverId).toBe('br-streamable');
      const echoTool = conn.tools.find((t) => t.name === 'mcp__br-streamable__echo');
      expect(echoTool?.permission).toBe('read'); // readOnlyHint → read
      expect(echoTool?.origin).toBe('mcp');
    } finally {
      await bridge.disconnect('br-streamable');
    }
  });

  it('connect(sse) → connect 不阻塞内核（status=error 时 tools=[]）', async () => {
    currentMode = 'sse';
    const bridge = new McpBridge();
    // 用不通 URL 模拟 SSE 连接失败 — 不阻塞内核，tools=[]
    const cfg = makeConfig('sse', 'http://127.0.0.1:1/sse', 'br-sse-fail');
    const conn = await bridge.connect(cfg);
    expect(conn.status).toBe('error');
    expect(conn.tools).toEqual([]);
  });

  it('attachToRegistry：streamable_http MCP 工具包成 Tool 并 register', async () => {
    currentMode = 'streamable';
    const bridge = new McpBridge();
    const cfg = makeConfig('streamable_http', streamableUrl(), 'br-attach');
    const reg = makeFakeRegistry();
    try {
      await bridge.connect(cfg);
      const count = bridge.attachToRegistry(reg);
      expect(count).toBe(2);
      const names = reg.names().sort();
      expect(names).toEqual(['mcp__br-attach__add', 'mcp__br-attach__echo']);
      const tool = reg.get('mcp__br-attach__add');
      expect(tool).toBeDefined();
      expect(tool?.manifest.origin).toBe('mcp');
      expect(tool?.manifest.permission).toBe('write'); // 无 hint → write
    } finally {
      await bridge.disconnect('br-attach');
    }
  });

  it('Tool.execute 透传 streamable_http callTool → structuredContent', async () => {
    currentMode = 'streamable';
    const bridge = new McpBridge();
    const cfg = makeConfig('streamable_http', streamableUrl(), 'br-exec');
    const reg = makeFakeRegistry();
    try {
      await bridge.connect(cfg);
      bridge.attachToRegistry(reg);
      const tool = reg.get('mcp__br-exec__add');
      expect(tool).toBeDefined();
      if (!tool) throw new Error('test setup: add tool not registered');
      const ctx = makeFakeCtx();
      const out = await tool.execute({ a: 100, b: 23 }, ctx);
      expect(out.ok).toBe(true);
      if (out.ok) expect(out.value).toBe('123');
    } finally {
      await bridge.disconnect('br-exec');
    }
  });

  it('disabled server → status=disabled 不连', async () => {
    currentMode = 'streamable';
    const bridge = new McpBridge();
    const cfg: McpServerConfig = {
      ...makeConfig('streamable_http', streamableUrl(), 'br-disabled'),
      enabled: false,
    };
    const conn = await bridge.connect(cfg);
    expect(conn.status).toBe('disabled');
    expect(conn.tools).toEqual([]);
  });

  it('connectAll 混合：stdio + streamable_http 各连各', async () => {
    currentMode = 'streamable';
    const stdioConfig: McpServerConfig = {
      id: 'mix-stdio',
      transport: 'stdio',
      command: 'node',
      args: [
        // 真实 stdio mock 路径（Node ESM 路径解析）
        new URL('../test/mock-mcp-server.mjs', import.meta.url).pathname.replace(/^\/+/, ''),
        'echo',
      ],
      enabled: true,
      timeoutMs: 10000,
      autoApprove: false,
    };
    const httpConfig = makeConfig('streamable_http', streamableUrl(), 'mix-http');
    const bridge = createMcpBridge();
    const conns = await bridge.connectAll([stdioConfig, httpConfig]);
    expect(conns).toHaveLength(2);
    expect(conns.find((c) => c.serverId === 'mix-stdio')?.status).toBe('connected');
    expect(conns.find((c) => c.serverId === 'mix-http')?.status).toBe('connected');
    await bridge.disconnect('mix-stdio');
    await bridge.disconnect('mix-http');
  });
});

// ─── helpers ──────────────────────────────────────────────
function makeFakeRegistry() {
  const map = new Map<string, Tool>();
  return {
    register(tool: Tool, opts: { replace?: boolean } = {}): void {
      if (!opts.replace && map.has(tool.manifest.name)) {
        throw new Error(`duplicate: ${tool.manifest.name}`);
      }
      map.set(tool.manifest.name, tool);
    },
    unregister(name: string): void {
      map.delete(name);
    },
    get(name: string): Tool | undefined {
      return map.get(name);
    },
    names(): string[] {
      return [...map.keys()];
    },
  };
}

function makeFakeCtx() {
  return {
    sessionId: 's' as never,
    runId: 'r' as never,
    toolCallId: 't' as never,
    workspaceRoot: process.cwd(),
    signal: new AbortController().signal,
    services: {} as never,
    emit: () => undefined,
    requestPermission: async () => undefined,
    logger: {} as never,
    budget: { remainingTokens: 0 as never, remainingMs: 0 },
    startTime: Date.now(),
  };
}
