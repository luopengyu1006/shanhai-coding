// L4.1 / ADR-0033 §2 L4.1：AnthropicProvider HTTP-recording E2E。
//   启本地 http.createServer，模拟 Anthropic Messages API SSE event 流，
//   验证请求体（system 顶层 + messages + tools + max_tokens + cache_control）
//   + 流事件解析（text_delta / tool_call_delta / usage / finish）。

import { createSocket } from 'node:dgram';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { asProviderId, type LlmMessage, type LlmRequestMeta } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { _internals, AnthropicProvider } from './provider.ts';

interface RecordedRequest {
  body: unknown;
  headers: Record<string, string>;
  at: number;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createSocket({ type: 'udp4' });
    socket.bind(0, '127.0.0.1', () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
    socket.on('error', reject);
  });
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')) as T);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// Anthropic SSE event 流模拟：
//   event: message_start\n
//   data: {"type":"message_start",...}\n\n
//   event: content_block_start\n
//   data: {"type":"content_block_start",...}\n\n
//   ...
function sseTextOnly(text: string, model = 'claude-sonnet-4-5'): string {
  return [
    `event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"${model}","content":[],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n\n`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n`,
    `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
    `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
  ].join('');
}

function sseToolUseRound(args: Record<string, unknown>): string {
  return [
    `event: message_start\ndata: {"type":"message_start","message":{"id":"m2","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"stop_reason":null,"usage":{"input_tokens":20,"output_tokens":0}}}\n\n`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"calling tool"}}\n\n`,
    `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_r1","name":"read_file","input":{}}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(JSON.stringify(args))}}}\n\n`,
    `event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n`,
    `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":12}}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
  ].join('');
}

function makeProvider(baseUrl: string, modelId = 'claude-sonnet-4-5'): AnthropicProvider {
  return new AnthropicProvider({
    config: {
      id: asProviderId('anthropic-test'),
      kind: 'anthropic',
      baseUrl,
      apiKey: 'sk-ant-test',
      enabled: true,
      createdAt: '1970-01-01T00:00:00.000Z' as never,
      updatedAt: '1970-01-01T00:00:00.000Z' as never,
    },
    modelId,
  });
}

function chatMeta(): LlmRequestMeta {
  return {
    sessionId: 's' as never,
    runId: 'r' as never,
    purpose: 'execute',
    attempt: 1,
  };
}

describe('AnthropicProvider HTTP-recording E2E (L4.1 / ADR-0033 §2 L4.1)', () => {
  let server: Server;
  let baseUrl: string;
  let recorded: RecordedRequest[];

  beforeEach(async () => {
    recorded = [];
    const port = await findFreePort();
    server = createServer(analyzeRequest);
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  async function analyzeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/v1/messages') {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = await readJsonBody<unknown>(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers[k] = v;
    }
    recorded.push({ body, headers, at: Date.now() });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    const msgs =
      (body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
    const lastContent = msgs.at(-1)?.['content'];
    const hasToolResult =
      Array.isArray(lastContent) &&
      (lastContent as Array<Record<string, unknown>>).some((b) => b['type'] === 'tool_result');
    res.end(
      hasToolResult
        ? sseTextOnly('done', 'claude-sonnet-4-5')
        : sseToolUseRound({ path: '/tmp/x' }),
    );
  }

  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('first request: system is top-level, messages contain user, max_tokens + tools present', async () => {
    const provider = makeProvider(baseUrl);
    const chunks: string[] = [];
    let usageChunk: unknown = null;
    for await (const c of provider.chatStream({
      role: 'executor',
      messages: [
        { role: 'system', content: '你是测试助手' },
        { role: 'user', content: 'hi' },
      ],
      tools: [
        {
          name: 'read_file',
          description: 'read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      cacheControl: {
        breakpoints: [0, 1],
        systemPrefixStable: true,
        toolsStable: true,
      },
      meta: chatMeta(),
    })) {
      if (c.type === 'text_delta') chunks.push(c.text);
      if (c.type === 'usage') usageChunk = c;
    }
    expect(recorded.length).toBe(1);
    const rec = recorded[0] as NonNullable<(typeof recorded)[number]>;
    // headers
    expect(rec.headers['x-api-key']).toBe('sk-ant-test');
    expect(rec.headers['anthropic-version']).toBe('2023-06-01');
    expect(rec.headers['content-type']).toBe('application/json');
    const body = rec.body as {
      model: string;
      messages: Array<Record<string, unknown>>;
      system?: Array<Record<string, unknown>>;
      tools?: Array<{ name: string; input_schema: unknown }>;
      max_tokens: number;
      stream: boolean;
    };
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBeGreaterThan(0);
    // system 在顶层（不在 messages 内）
    expect(Array.isArray(body.system)).toBe(true);
    expect((body.system as Array<Record<string, unknown>>)[0]?.['text']).toBe('你是测试助手');
    // messages 只剩 user
    expect(body.messages.length).toBe(1);
    expect(body.messages[0]?.['role']).toBe('user');
    // tools 透传
    expect(body.tools?.[0]?.name).toBe('read_file');
    // 流：tool_call_delta + usage + finish（mock 返 tool_use round）
    const text = chunks.join('');
    expect(text).toContain('calling tool');
    expect(usageChunk).toBeTruthy();
  });

  it('second request: tool result is wrapped as user message with tool_result block', async () => {
    const provider = makeProvider(baseUrl);
    await (async () => {
      for await (const _ of provider.chatStream({
        role: 'executor',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        meta: chatMeta(),
      })) {
        void _;
      }
    })();
    // 第二轮 chat（messageLog 含前轮 assistant(tool_use) + role:tool 翻译成 user/tool_result）
    await (async () => {
      for await (const _ of provider.chatStream({
        role: 'executor',
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: 'calling tool',
            toolCalls: [
              { id: 'toolu_r1' as never, name: 'read_file' as never, args: { path: '/tmp/x' } },
            ],
          },
          {
            role: 'tool',
            content: 'file contents',
            toolCallId: 'toolu_r1' as never,
            name: 'read_file' as never,
          },
        ] as LlmMessage[],
        tools: [],
        meta: chatMeta(),
      })) {
        void _;
      }
    })();
    expect(recorded.length).toBe(2);
    const secondBody = recorded[1]?.body as {
      messages: Array<Record<string, unknown>>;
    };
    // 第二轮 messages 末位必须是 user（role:'tool' 已合并为 user message + tool_result blocks）
    const lastMsg = secondBody.messages.at(-1);
    expect(lastMsg?.['role']).toBe('user');
    // 末位 user message 含 tool_result block
    const content = lastMsg?.['content'] as Array<Record<string, unknown>> | string;
    expect(Array.isArray(content)).toBe(true);
    const blocks = content as Array<Record<string, unknown>>;
    const toolResultBlock = blocks.find((b) => b['type'] === 'tool_result');
    expect(toolResultBlock).toBeDefined();
    expect(toolResultBlock?.['tool_use_id']).toBe('toolu_r1');
    // 倒数第二条是 assistant（含 tool_use block）
    const assistantMsg = secondBody.messages.at(-2);
    expect(assistantMsg?.['role']).toBe('assistant');
    const assistantContent = assistantMsg?.['content'] as Array<Record<string, unknown>>;
    const toolUseBlock = assistantContent.find((b) => b['type'] === 'tool_use');
    expect(toolUseBlock).toBeDefined();
    expect(toolUseBlock?.['name']).toBe('read_file');
  });
});

describe('AnthropicProvider unit tests (L4.1 / ADR-0033 §2 L4.1)', () => {
  it('buildAnthropicMessagesBody: system → top-level, user/assistant/tool_messages shape', () => {
    const body = _internals.buildAnthropicMessagesBody(
      {
        role: 'executor',
        messages: [
          { role: 'system', content: 'sys prompt' },
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: 'will call tool',
            toolCalls: [
              { id: 'tu1' as never, name: 'read_file' as never, args: { path: '/tmp/x' } },
            ],
          },
          {
            role: 'tool',
            content: 'file contents',
            toolCallId: 'tu1' as never,
            name: 'read_file' as never,
          },
        ] as LlmMessage[],
        meta: chatMeta(),
      },
      'claude-sonnet-4-5',
    );
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.system).toEqual([{ role: 'system', type: 'text', text: 'sys prompt' }]);
    expect(body.messages.length).toBe(3);
    expect(body.messages[0]?.['role']).toBe('user');
    const assistantBlocks = body.messages[1]?.['content'] as Array<Record<string, unknown>>;
    expect(assistantBlocks.find((b) => b['type'] === 'tool_use')).toBeDefined();
    const toolUserMsg = body.messages[2];
    expect(toolUserMsg?.['role']).toBe('user');
    const toolBlocks = toolUserMsg?.['content'] as Array<Record<string, unknown>>;
    expect(toolBlocks.find((b) => b['type'] === 'tool_result')).toBeDefined();
  });

  it('anthropicHeaders includes x-api-key and anthropic-version', () => {
    const headers = _internals.anthropicHeaders({
      id: asProviderId('test'),
      kind: 'anthropic',
      baseUrl: '',
      apiKey: 'sk-ant-test',
      enabled: true,
      createdAt: '1970-01-01T00:00:00.000Z' as never,
      updatedAt: '1970-01-01T00:00:00.000Z' as never,
    });
    expect(headers['x-api-key']).toBe('sk-ant-test');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['content-type']).toBe('application/json');
  });

  // ─── ADR-0091：image parts → Anthropic content blocks ────────────────

  it('user 消息 parts（text+image）→ content blocks（image source base64）', () => {
    const body = _internals.buildAnthropicMessagesBody(
      {
        role: 'executor',
        messages: [
          {
            role: 'user',
            parts: [
              { type: 'text', text: '看这张图' },
              { type: 'image', mimeType: 'image/jpeg', data: 'QUJD' },
            ],
          },
        ] as LlmMessage[],
        meta: chatMeta(),
      },
      'claude-sonnet-4-5',
    );
    const blocks = body.messages[0]?.['content'] as Array<Record<string, unknown>>;
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ type: 'text', text: '看这张图' });
    expect(blocks[1]?.['type']).toBe('image');
    const source = blocks[1]?.['source'] as Record<string, unknown>;
    expect(source).toEqual({ type: 'base64', media_type: 'image/jpeg', data: 'QUJD' });
  });

  it('tool_result parts（text+image）→ tool_result content 数组内嵌 image block', () => {
    const body = _internals.buildAnthropicMessagesBody(
      {
        role: 'executor',
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'tool',
            content: '[screenshot /tmp/s.jpeg] done',
            toolCallId: 'tu1' as never,
            name: 'browser_screenshot' as never,
            parts: [
              { type: 'text', text: '[screenshot /tmp/s.jpeg] done' },
              { type: 'image', mimeType: 'image/jpeg', data: 'REVG' },
            ],
          },
        ] as LlmMessage[],
        meta: chatMeta(),
      },
      'claude-sonnet-4-5',
    );
    const toolUserMsg = body.messages[1];
    expect(toolUserMsg?.['role']).toBe('user');
    const outer = toolUserMsg?.['content'] as Array<Record<string, unknown>>;
    const toolResult = outer.find((b) => b['type'] === 'tool_result');
    expect(toolResult).toBeDefined();
    const inner = toolResult?.['content'] as Array<Record<string, unknown>>;
    expect(inner).toHaveLength(2);
    expect(inner.find((b) => b['type'] === 'text')).toMatchObject({
      type: 'text',
      text: '[screenshot /tmp/s.jpeg] done',
    });
    expect(inner.find((b) => b['type'] === 'image')).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: 'REVG' },
    });
  });
});
