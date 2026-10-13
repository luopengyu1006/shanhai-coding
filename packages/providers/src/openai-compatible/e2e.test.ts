// J-5 / ADR-0033 §6：HTTP-recording E2E 回归。
//   启本地 http.createServer，recording 每个 /v1/chat/completions 请求 body，
//   让 OpenAiCompatibleProvider 真发 HTTP，断言 system prompt + tools +
//   cacheControl.breakpoints + 多轮 message log 完整链路。
//
//   这是 J-2 / J-2.8 / J-3 / J-4 落地后的真接 LLM 实证 — mock 之外的端到端。
//   注意：本测试不发真实网络请求，只走 node http 自连接（127.0.0.1 随机端口）。

import { createSocket } from 'node:dgram';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { asProviderId, type LlmMessage, type LlmRequestMeta } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpenAiCompatibleProvider } from './provider.ts';

interface RecordedRequest {
  body: unknown;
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

function sseResponse(text: string, finishReason = 'stop'): string {
  return [
    `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
    `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}},"finish_reason":null}]}`,
    `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"${finishReason}"}]}`,
    `data: [DONE]`,
  ].join('\n\n');
}

function sseToolCallRound(): string {
  return [
    `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}`,
    `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_r1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"/tmp/x\\"}"}}]},"finish_reason":null}]}`,
    `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
    `data: [DONE]`,
  ].join('\n\n');
}

function chatMeta(): LlmRequestMeta {
  return {
    sessionId: 's' as never,
    runId: 'r' as never,
    purpose: 'execute',
    attempt: 1,
  };
}

function makeProvider(baseUrl: string): OpenAiCompatibleProvider {
  return new OpenAiCompatibleProvider({
    config: {
      id: asProviderId('test'),
      kind: 'openai_compatible',
      baseUrl,
      apiKey: 'sk-test',
      enabled: false,
      createdAt: '1970-01-01T00:00:00.000Z' as never,
      updatedAt: '1970-01-01T00:00:00.000Z' as never,
    },
    modelId: 'm-test',
  });
}

async function drainChat(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iter) {
    void _;
  }
}

describe('OpenAiCompatibleProvider HTTP-recording E2E (J-5 / ADR-0033 §6)', () => {
  let server: Server;
  let baseUrl: string;
  let recorded: RecordedRequest[];

  beforeEach(async () => {
    recorded = [];
    const port = await findFreePort();
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = await readJsonBody<unknown>(req);
      recorded.push({ body, at: Date.now() });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseResponse('hi from server', 'stop'));
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('first chat body has system + tools + cacheControl.breakpoints', async () => {
    const provider = makeProvider(baseUrl);
    const chunks: string[] = [];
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
      cacheControl: { breakpoints: [0, 1], systemPrefixStable: true, toolsStable: true },
      meta: chatMeta(),
    })) {
      if (c.type === 'text_delta') chunks.push(c.text);
    }
    expect(recorded.length).toBe(1);
    const body = recorded[0]?.body as {
      messages: Array<Record<string, unknown>>;
      tools: Array<{ function: { name: string; strict?: boolean; parameters?: unknown } }>;
      prompt_cache_key?: string;
    };
    expect(body.messages[0]?.['role']).toBe('system');
    expect(body.messages[0]?.['content']).toBe('你是测试助手');
    expect(body.messages[0]?.['cache_control']).toEqual({ type: 'ephemeral' });
    expect(body.messages[1]?.['cache_control']).toEqual({ type: 'ephemeral' });
    expect(body.tools?.[0]?.function.name).toBe('read_file');
    // [PROGRESS §81] / [ADR-0063] / §34.4.1 L4.2：OpenAI strict: true 接真验证
    expect(body.tools?.[0]?.function.strict).toBe(true);
    expect(body.prompt_cache_key).toBe('shanhai:m-test');
    expect(chunks.join('')).toContain('hi from server');
  });

  it('strict: true produced even when tool params lack required/properties (L4.2)', async () => {
    const provider = makeProvider(baseUrl);
    for await (const _ of provider.chatStream({
      role: 'executor',
      messages: [
        { role: 'system', content: '你是测试助手' },
        { role: 'user', content: 'hi' },
      ],
      tools: [
        {
          name: 'minimal_tool',
          description: 'tool with no schema fields',
          parameters: { type: 'object' },
        },
      ],
      meta: chatMeta(),
    })) {
      // drain
    }
    expect(recorded.length).toBe(1);
    const body = recorded[0]?.body as {
      tools: Array<{ function: { strict?: boolean; parameters?: unknown } }>;
    };
    expect(body.tools?.[0]?.function.strict).toBe(true);
    const params = body.tools?.[0]?.function.parameters as {
      type: string;
      additionalProperties: boolean;
      required: string[];
    };
    expect(params.type).toBe('object');
    // OpenAI strict 兼容：additionalProperties=false + required 全列
    expect(params.additionalProperties).toBe(false);
    expect(params.required).toEqual([]);
  });

  it('tool_calls and tool_call_id fields are translated to OpenAI shape (J-4)', async () => {
    const provider = makeProvider(baseUrl);
    await drainChat(
      provider.chatStream({
        role: 'executor',
        messages: [
          { role: 'user', content: 'read it' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'call_r1' as never, name: 'read_file' as never, args: { path: '/tmp/x' } },
            ],
          },
          {
            role: 'tool',
            content: 'file contents',
            toolCallId: 'call_r1' as never,
            name: 'read_file' as never,
          },
        ] as LlmMessage[],
        tools: [],
        meta: chatMeta(),
      }),
    );
    expect(recorded.length).toBe(1);
    const body = recorded[0]?.body as { messages: Array<Record<string, unknown>> };
    const assistant = body.messages[1] as Record<string, unknown>;
    expect(assistant['tool_calls']).toBeDefined();
    expect(assistant['toolCalls']).toBeUndefined();
    const toolCalls = assistant['tool_calls'] as Array<Record<string, unknown>>;
    expect(toolCalls[0]?.['id']).toBe('call_r1');
    expect((toolCalls[0]?.['function'] as Record<string, unknown>)?.['name']).toBe('read_file');
    const tool = body.messages[2] as Record<string, unknown>;
    expect(tool['role']).toBe('tool');
    expect(tool['tool_call_id']).toBe('call_r1');
    expect(tool['name']).toBe('read_file');
    expect(tool['content']).toBe('file contents');
    expect(tool['toolCallId']).toBeUndefined();
  });

  it('multi-turn: second chat body contains prior assistant + tool result (J-2)', async () => {
    const { provider, firstMessages, tools, secondMessages } = buildMultiTurnScenario(
      server,
      recorded,
      baseUrl,
    );
    const { toolCallId, toolCallName } = await runMultiTurnChat(
      server,
      provider,
      firstMessages,
      tools,
      secondMessages,
    );
    assertMultiTurnRecorded(recorded, toolCallId, toolCallName);
  });
});

// J-5 / ADR-0033 §6：多轮 helper — 拆出以让测试用例 ≤ 15 complexity。
function buildMultiTurnScenario(
  server: Server,
  recorded: RecordedRequest[],
  baseUrl: string,
): {
  provider: OpenAiCompatibleProvider;
  firstMessages: LlmMessage[];
  tools: Array<{ name: string; description: string; parameters: unknown }>;
  secondMessages: (id: string | null, name: string | null) => LlmMessage[];
} {
  server.removeAllListeners('request');
  let callIndex = 0;
  server.on('request', async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = await readJsonBody<unknown>(req);
    recorded.push({ body, at: Date.now() });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(callIndex === 0 ? sseToolCallRound() : sseResponse('done', 'stop'));
    callIndex += 1;
  });
  const tools = [
    {
      name: 'read_file',
      description: 'read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ];
  const firstMessages: LlmMessage[] = [{ role: 'user', content: 'read it' }];
  const provider = makeProvider(baseUrl);
  return { provider, firstMessages, tools, secondMessages: buildSecondMessages };
}

function buildSecondMessages(toolCallId: string | null, toolCallName: string | null): LlmMessage[] {
  return [
    { role: 'user', content: 'read it' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: toolCallId as never,
          name: toolCallName as never,
          args: { path: '/tmp/x' },
        },
      ],
    },
    {
      role: 'tool',
      content: 'file contents',
      toolCallId: toolCallId as never,
      name: toolCallName as never,
    },
  ];
}

async function runMultiTurnChat(
  _server: Server,
  provider: OpenAiCompatibleProvider,
  firstMessages: LlmMessage[],
  tools: Array<{ name: string; description: string; parameters: unknown }>,
  secondMessages: (id: string | null, name: string | null) => LlmMessage[],
): Promise<{ toolCallId: string | null; toolCallName: string | null }> {
  let toolCallId: string | null = null;
  let toolCallName: string | null = null;
  for await (const c of provider.chatStream({
    role: 'executor',
    messages: firstMessages,
    tools,
    meta: chatMeta(),
  })) {
    if (c.type === 'tool_call_delta') {
      if (c.id) toolCallId = c.id;
      if (c.name) toolCallName = c.name;
    }
  }
  await drainChat(
    provider.chatStream({
      role: 'executor',
      messages: secondMessages(toolCallId, toolCallName),
      tools,
      meta: chatMeta(),
    }),
  );
  void _server;
  return { toolCallId, toolCallName };
}

function assertMultiTurnRecorded(
  recorded: RecordedRequest[],
  _toolCallId: string | null,
  _toolCallName: string | null,
): void {
  expect(recorded.length).toBeGreaterThanOrEqual(2);
  const secondBody = recorded[1]?.body as { messages: Array<Record<string, unknown>> };
  expect(secondBody.messages.at(-1)?.['role']).toBe('tool');
  const messages = secondBody.messages;
  let lastAssistant: Record<string, unknown> | undefined;
  for (let i = messages.length - 2; i >= 0; i -= 1) {
    const m = messages[i] as Record<string, unknown> | undefined;
    if (m && m['role'] === 'assistant') {
      lastAssistant = m;
      break;
    }
  }
  expect(lastAssistant).toBeDefined();
  expect(lastAssistant?.['tool_calls']).toBeDefined();
}
