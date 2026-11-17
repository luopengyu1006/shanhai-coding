#!/usr/bin/env node
// H-1 / ADR-0028 + H-3 / ADR-0030：test 用的 mock MCP stdio server
//   用法：node mock-mcp-server.mjs [scenario]
//     scenario = 'echo'（默认）：tools/list 返两个工具（echo / add）；call 时直接 echo 入参
//     scenario = 'slow'           ：tools/list 返 echo_slow（每次响应 sleep 200ms），用于测超时
//     scenario = 'crash'          ：tools/list 后立即 exit（不送任何响应）→ 测 child.on('exit')
//     scenario = 'notify'          ：echo 工具响应前先推自定义 notification（ADR-0092 通知路由测试）
//
//   H-3 加：resources/list + resources/read + prompts/list + prompts/get
//   实现最小 MCP JSON-RPC over stdio 子集。
//
//   这是 plugins 包的集成测试辅助脚本；不是产品代码。

import { createInterface } from 'node:readline';

const scenario = process.argv[2] ?? 'echo';

// ADR-0092：notify 场景的自定义 notification 序号
let notifySeq = 0;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// 把每条请求路由到对应 handler —— 主函数 cognitive complexity < 15
function routeRequest(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return null; // notification
  switch (method) {
    case 'initialize':
      return handleInitialize(id);
    case 'tools/list':
      return handleToolsList(id);
    case 'tools/call':
      return handleToolsCall(id, params); // async; rl.on('line') 已处理 Promise
    case 'resources/list':
      return handleResourcesList(id);
    case 'resources/read':
      return handleResourcesRead(id, params);
    case 'prompts/list':
      return handlePromptsList(id);
    case 'prompts/get':
      return handlePromptsGet(id, params);
    default:
      return handleMethodNotFound(id, method);
  }
}

function handleInitialize(id) {
  send({
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: `mock-${sanitizeId(scenario)}`, version: '0.0.0' },
    },
  });
  return null;
}

function handleToolsList(id) {
  if (scenario === 'crash') {
    // 不响应，直接退出（测 client side child.on('exit') 处理）
    process.exit(2);
  }
  const tools =
    scenario === 'slow'
      ? [
          {
            name: 'echo_slow',
            description: 'sleeps 200ms then echoes',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ]
      : [
          {
            name: 'echo',
            description: 'echoes the input',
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
        ];
  send({ jsonrpc: '2.0', id, result: { tools } });
  if (scenario === 'crash-after-ready') {
    // 让客户端完成 handshake + tools/list + resources/prompts 后再退出，用于测 watchdog 自动重启。
    setTimeout(() => process.exit(3), 80);
  }
  return null;
}

async function handleToolsCall(id, params) {
  if (scenario === 'slow' && params?.name === 'echo_slow') {
    await sleep(200);
  }
  const args = params?.arguments ?? {};
  if (scenario === 'notify' && params?.name === 'echo') {
    // ADR-0092：响应前先推自定义 notification（带递增 seq，测试可断言订阅/退订/异常隔离）
    notifySeq += 1;
    send({
      jsonrpc: '2.0',
      method: 'notifications/codel/test_frame',
      params: { seq: notifySeq },
    });
  }
  if (params?.name === 'add') {
    const sum = Number(args.a ?? 0) + Number(args.b ?? 0);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: String(sum) }],
        structuredContent: { sum },
      },
    });
    return null;
  }
  // echo: 透传 input
  send({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(args) }],
      structuredContent: args,
    },
  });
  return null;
}

function handleResourcesList(id) {
  send({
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
  });
  return null;
}

function handleResourcesRead(id, params) {
  if (params?.uri !== 'mock://greeting') {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `resource not found: ${String(params?.uri)}` },
    });
    return null;
  }
  send({
    jsonrpc: '2.0',
    id,
    result: {
      contents: [
        {
          uri: 'mock://greeting',
          mimeType: 'text/plain',
          text: 'Hello from mock MCP stdio server',
        },
      ],
    },
  });
  return null;
}

function handlePromptsList(id) {
  send({
    jsonrpc: '2.0',
    id,
    result: {
      prompts: [
        {
          name: 'review',
          description: 'code review prompt',
          arguments: [
            { name: 'path', required: true, description: 'file path to review' },
            { name: 'focus', required: false, description: 'review focus area' },
          ],
        },
      ],
    },
  });
  return null;
}

function handlePromptsGet(id, params) {
  const name = params?.name;
  if (name !== 'review') {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `prompt not found: ${String(name)}` },
    });
    return null;
  }
  send({
    jsonrpc: '2.0',
    id,
    result: {
      description: 'Review the code at the given path',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Please review the code at: ${String(params?.arguments?.path ?? 'unknown')}` +
              (params?.arguments?.focus ? `\nFocus on: ${String(params.arguments.focus)}` : ''),
          },
        },
      ],
    },
  });
  return null;
}

function handleMethodNotFound(id, method) {
  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `method not found: ${method}` },
  });
  return null;
}

function sanitizeId(s) {
  return String(s).replace(/[^a-z0-9_-]/gi, '_');
}

rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return; // 忽略坏行
  }
  const result = routeRequest(msg);
  if (result instanceof Promise) {
    result.catch(() => undefined);
  }
});

// 兼容性：避免父进程在子进程未关闭 stdio 时残留；显式挂空信号
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
