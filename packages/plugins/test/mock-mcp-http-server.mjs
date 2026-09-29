#!/usr/bin/env node
// H-2 / ADR-0029：test 用的 mock MCP HTTP/SSE server
//   1) 命令行模式：`node mock-mcp-http-server.mjs [mode]`
//        mode = 'streamable'（默认）：单端点 POST/GET streamable_http
//        mode = 'sse'                 ：双端点 SSE（GET /sse + POST /message）
//        启动后第一行 stdout = `PORT=<port>`，vitest 解析拿端口
//   2) 复用模式：vitest 测试用 `import { createStreamableHandler, createSseHandler }` 启本地 server
//      （避免 PowerShell spawn 子进程的 socket ENOTSOCK 问题——直接 vitest 主进程起监听）
//
//   实现最小 MCP JSON-RPC over HTTP 子集：
//     - initialize 响应 + 下发 Mcp-Session-Id（streamable）或 endpoint event（sse）
//     - tools/list / tools/call / resources/list / resources/read / prompts/list
//
//   这是 plugins 包的集成测试辅助脚本；不是产品代码。

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const SESSION_ID = randomUUID();

function sseEvent(id, data) {
  return `id: ${id}\ndata: ${JSON.stringify(data)}\n\n`;
}

function jsonRpcResponse(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function handleInitialize(id) {
  return jsonRpcResponse(id, {
    protocolVersion: '2024-11-05',
    capabilities: { tools: {}, resources: {}, prompts: {} },
    serverInfo: { name: `mock-http-${mode}`, version: '0.0.0' },
  });
}

function handleToolsList(id) {
  return jsonRpcResponse(id, {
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
  });
}

function handleToolsCall(id, params) {
  const args = params?.arguments ?? {};
  if (params?.name === 'add') {
    const sum = Number(args.a ?? 0) + Number(args.b ?? 0);
    return jsonRpcResponse(id, {
      content: [{ type: 'text', text: String(sum) }],
      structuredContent: { sum },
    });
  }
  return jsonRpcResponse(id, {
    content: [{ type: 'text', text: JSON.stringify(args) }],
    structuredContent: args,
  });
}

function handleResourcesList(id) {
  return jsonRpcResponse(id, {
    resources: [
      {
        uri: 'mock://greeting',
        name: 'greeting',
        description: 'a sample greeting',
        mimeType: 'text/plain',
      },
    ],
  });
}

function handleResourcesRead(id, params) {
  if (params?.uri === 'mock://greeting') {
    return jsonRpcResponse(id, {
      contents: [
        {
          uri: 'mock://greeting',
          text: 'Hello from mock MCP HTTP server',
          mimeType: 'text/plain',
        },
      ],
    });
  }
  return jsonRpcError(id, -32602, `resource not found: ${params?.uri}`);
}

function handlePromptsList(id) {
  return jsonRpcResponse(id, {
    prompts: [{ name: 'review', description: 'code review prompt', arguments: [] }],
  });
}

let mode = 'streamable';

export function setModeForTests(newMode) {
  mode = newMode;
}

export function routeRequest(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return handleInitialize(id);
    case 'notifications/initialized':
      return null;
    case 'tools/list':
      return handleToolsList(id);
    case 'tools/call':
      return handleToolsCall(id, params);
    case 'resources/list':
      return handleResourcesList(id);
    case 'resources/read':
      return handleResourcesRead(id, params);
    case 'prompts/list':
      return handlePromptsList(id);
    default:
      return jsonRpcError(id, -32601, `method not found: ${method}`);
  }
}

function handleJsonRpcPost(req, res) {
  let body = '';
  req.setEncoding('utf-8');
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(jsonRpcError(null, -32700, 'parse error')));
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
      res.setHeader('Mcp-Session-Id', SESSION_ID);
    }
    res.end(JSON.stringify(out));
  });
}

// ─── streamable_http handler（POST /mcp + GET /mcp SSE listen stream）────
export function createStreamableHandler() {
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
      const ka = setInterval(() => res.write(`: ka\n\n`), 15000);
      req.on('close', () => clearInterval(ka));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  };
}

// ─── SSE handler（GET /sse + POST /message）────────────
//   SDK SSE 协议：
//     1) 客户端 GET /sse → 服务端返回 text/event-stream
//     2) 服务端立刻推 `event: endpoint` 给出 POST URL
//     3) 客户端 POST 到那个 URL（必须 Accept: text/event-stream + 携带 sessionId）
//     4) 服务端 POST 返 202 Accepted（不返响应内容）
//     5) 服务端通过 GET SSE 流推 `event: message` + `data: <JSON-RPC 响应>`
//
//   实现：维护 Map<sessionId, res>，POST 时根据 sessionId 找到 GET 流推送响应。
const sseStreams = new Map();

function pushSseResponse(sessionId, out, msgId) {
  const res = sseStreams.get(sessionId);
  if (res && !res.writableEnded) {
    res.write(sseEvent(msgId ?? 1, out));
  }
}

export function createSseHandler() {
  return (req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      // endpoint event（SDK 用此发现 POST URL，含 sessionId）
      res.write(`event: endpoint\ndata: ${JSON.stringify(`/message?sessionId=${SESSION_ID}`)}\n\n`);
      sseStreams.set(SESSION_ID, res);
      const ka = setInterval(() => {
        if (!res.writableEnded) res.write(`: ka\n\n`);
      }, 15000);
      req.on('close', () => {
        clearInterval(ka);
        sseStreams.delete(SESSION_ID);
      });
      return;
    }
    if (req.method === 'POST' && req.url?.startsWith('/message')) {
      let body = '';
      req.setEncoding('utf-8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const msg = JSON.parse(body);
          const out = routeRequest(msg);
          if (out === null) {
            res.statusCode = 202;
            res.end();
            return;
          }
          // POST 立即 202 + 通过 SSE 流推响应
          res.statusCode = 202;
          res.end();
          pushSseResponse(SESSION_ID, out, msg.id);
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

// ─── 命令行模式（spawn 出去用）─────────────────
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const argMode = process.argv[2] ?? 'streamable';
  setModeForTests(argMode);
  const server = createServer(argMode === 'sse' ? createSseHandler() : createStreamableHandler());
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr !== null ? addr.port : 0;
    process.stdout.write(`PORT=${actualPort}\n`);
    process.stdout.write(`SESSION_ID=${SESSION_ID}\n`);
    process.stdout.write(`MODE=${argMode}\n`);
  });

  function shutdown() {
    server.close(() => process.exit(0));
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
