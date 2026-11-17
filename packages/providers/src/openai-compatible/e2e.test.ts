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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
      tools: Array<{ function: { name: string; strict?: boolean; parameters?: unknown } }>;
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

  // ─── ADR-0093：不可转换 schema 按工具级降级（不再整体失败） ──────────────
  //   真实会话教训：browser_plan 的 program: z.unknown()（无 type 节点）曾把
  //   MiniMax-M3.1-Flash 整个 run 在 0 token 处打死（E_INTERNAL）。

  it('ADR-0093：单个不可转换工具降级为非 strict（参数透传 + warn），其余工具保持 strict', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const provider = makeProvider(baseUrl);
      const looseSchema = {
        type: 'object',
        properties: {
          program: { description: 'Program IR（free-form，服务端宽容校验）' },
          origin: { type: 'string' },
        },
      };
      for await (const _ of provider.chatStream({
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
          {
            // browser_plan 实测失败形状：$.program 无 type / enum / const
            name: 'mcp__browser__browser_plan',
            description: 'validate program IR',
            parameters: looseSchema,
          },
        ],
        meta: chatMeta(),
      })) {
        // drain（此前这里直接抛 ToolSchemaIncompatibleError，请求都发不出去）
      }
      expect(recorded.length).toBe(1);
      const body = recorded[0]?.body as {
        tools: Array<{ function: { name: string; strict?: boolean; parameters?: unknown } }>;
      };
      expect(body.tools).toHaveLength(2);
      const good = body.tools?.find((t) => t.function.name === 'read_file');
      expect(good?.function.strict).toBe(true);
      const bad = body.tools?.find((t) => t.function.name === 'mcp__browser__browser_plan');
      // strict 字段缺省 = OpenAI 标准函数调用（非 strict）
      expect(bad?.function.strict).toBeUndefined();
      // 参数原样透传（不被转换器改写）
      expect(bad?.function.parameters).toEqual(looseSchema);
      // 显式降级可见：一次性 warn 日志（ADR-0018 不静默）
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('browser_plan');
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('ADR-0093');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('ADR-0093：parameters 缺失时透传兜底为 {type:"object"}；请求仍可发出', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const provider = makeProvider(baseUrl);
      for await (const _ of provider.chatStream({
        role: 'executor',
        messages: [
          { role: 'system', content: '你是测试助手' },
          { role: 'user', content: 'hi' },
        ],
        tools: [
          {
            name: 'no_params_tool',
            description: 'tool without parameters',
            parameters: null,
          },
        ],
        meta: chatMeta(),
      })) {
        // drain
      }
      expect(recorded.length).toBe(1);
      const body = recorded[0]?.body as {
        tools: Array<{ function: { name: string; strict?: boolean; parameters?: unknown } }>;
      };
      expect(body.tools?.[0]?.function.name).toBe('no_params_tool');
      expect(body.tools?.[0]?.function.strict).toBeUndefined();
      expect(body.tools?.[0]?.function.parameters).toEqual({ type: 'object' });
    } finally {
      warnSpy.mockRestore();
    }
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

// §Usage-fallback：很多 OpenAI 兼容端（自建网关 / 转发代理 / 模型聚合层）不识别
//   `stream_options: {include_usage: true}` 这个 OpenAI 扩展 —— 流全程不 push usage chunk。
//   兜底：用累积的 text/reasoning 文本长度按 text.length / 4 估 token 数。
describe('OpenAiCompatibleProvider §Usage-fallback', () => {
  // 自定义 sse：只 yield text_delta + finish，**无 usage chunk** —— 模拟不兼容端
  function sseNoUsage(text: string, finishReason = 'stop'): string {
    return [
      `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
      `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}},"finish_reason":null}]}`,
      `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"${finishReason}"}]}`,
      `data: [DONE]`,
    ].join('\n\n');
  }

  it('endpoint 不发 usage chunk → finalize 阶段 fallback 出 usage chunk（估算非 0）', async () => {
    const port = await findFreePort();
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseNoUsage('hi from server'));
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
    const localBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const provider = makeProvider(localBaseUrl);
    let usageChunk: { promptTokens: number; completionTokens: number } | null = null;
    let textChunks = 0;
    for await (const c of provider.chatStream({
      role: 'executor',
      messages: [{ role: 'user', content: 'hi' }],
      meta: chatMeta(),
    })) {
      if (c.type === 'text_delta') textChunks += 1;
      if (c.type === 'usage') {
        usageChunk = {
          promptTokens: c.usage.promptTokens,
          completionTokens: c.usage.completionTokens,
        };
      }
    }
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );

    // §Usage-fallback 关键断言：usage chunk 必须存在
    expect(usageChunk).not.toBeNull();
    // 文本 'hi from server' 共 14 chars → ceil(14/4) = 4 completion tokens
    expect(usageChunk?.completionTokens).toBe(Math.ceil('hi from server'.length / 4));
    // 文本 chunk 照常 yield
    expect(textChunks).toBeGreaterThan(0);
  });

  it('endpoint 发真 usage chunk → fallback 不覆盖（真实数据优先）', async () => {
    // 标准 sse（sseResponse 内已经含 finish，无 usage） —— 这里手写一个带 usage 的 sse
    function sseWithUsage(text: string): string {
      return [
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}},"finish_reason":null}]}`,
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1523,"completion_tokens":246,"total_tokens":1769}}`,
        `data: [DONE]`,
      ].join('\n\n');
    }
    const port = await findFreePort();
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseWithUsage('hi'));
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
    const localBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const provider = makeProvider(localBaseUrl);
    let usageChunk: { promptTokens: number; completionTokens: number } | null = null;
    for await (const c of provider.chatStream({
      role: 'executor',
      messages: [{ role: 'user', content: 'hi' }],
      meta: chatMeta(),
    })) {
      if (c.type === 'usage') {
        usageChunk = {
          promptTokens: c.usage.promptTokens,
          completionTokens: c.usage.completionTokens,
        };
      }
    }
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );

    // §Usage-fallback 关键断言：真数字优先，不被估算覆盖
    expect(usageChunk).not.toBeNull();
    expect(usageChunk?.promptTokens).toBe(1523);
    expect(usageChunk?.completionTokens).toBe(246);
  });

  it('DeepSeek 风格 payload（含 hit + miss + reasoning）→ 完整真实字段透传', async () => {
    // DeepSeek-R1 payload：包含 hit + miss（不变量 hit+miss=total）+ reasoning_tokens
    // §Usage-multi-source 端到端验证：从 provider 解析到 LlmUsage 完整透传
    function sseDeepSeekR1(text: string): string {
      return [
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"deepseek-r1","choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}},"finish_reason":null}]}`,
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"deepseek-r1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1523,"completion_tokens":1000,"total_tokens":2523,"prompt_cache_hit_tokens":800,"prompt_cache_miss_tokens":723,"completion_tokens_details":{"reasoning_tokens":700}}}`,
        `data: [DONE]`,
      ].join('\n\n');
    }
    const port = await findFreePort();
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseDeepSeekR1('answer'));
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
    const localBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const provider = makeProvider(localBaseUrl);
    let usageChunk: {
      promptTokens: number;
      completionTokens: number;
      cachedPromptTokens: number;
      reasoningTokens: number | undefined;
    } | null = null;
    for await (const c of provider.chatStream({
      role: 'executor',
      messages: [{ role: 'user', content: 'hi' }],
      meta: chatMeta(),
    })) {
      if (c.type === 'usage') {
        usageChunk = {
          promptTokens: c.usage.promptTokens,
          completionTokens: c.usage.completionTokens,
          cachedPromptTokens: c.usage.cachedPromptTokens,
          reasoningTokens: c.usage.reasoningTokens,
        };
      }
    }
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );

    // §Reasoning-fix 关键断言：DeepSeek-R1 reasoning_tokens 真透传到 LlmUsage
    expect(usageChunk).not.toBeNull();
    expect(usageChunk?.promptTokens).toBe(1523);
    expect(usageChunk?.completionTokens).toBe(1000);
    expect(usageChunk?.cachedPromptTokens).toBe(800); // 平铺 hit 优先
    expect(usageChunk?.reasoningTokens).toBe(700); // 推理 token 透传
  });

  it('MiniMax 风格 payload（OpenAI 嵌套 details）→ cached 从 details 拿', async () => {
    function sseMinimax(text: string): string {
      return [
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"minimax-m3","choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}},"finish_reason":null}]}`,
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"minimax-m3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":50,"total_tokens":150,"prompt_tokens_details":{"cached_tokens":30}}}`,
        `data: [DONE]`,
      ].join('\n\n');
    }
    const port = await findFreePort();
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseMinimax('hello'));
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
    const localBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const provider = makeProvider(localBaseUrl);
    let usageChunk: { promptTokens: number; cachedPromptTokens: number } | null = null;
    for await (const c of provider.chatStream({
      role: 'executor',
      messages: [{ role: 'user', content: 'hi' }],
      meta: chatMeta(),
    })) {
      if (c.type === 'usage') {
        usageChunk = {
          promptTokens: c.usage.promptTokens,
          cachedPromptTokens: c.usage.cachedPromptTokens,
        };
      }
    }
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );

    expect(usageChunk).not.toBeNull();
    expect(usageChunk?.promptTokens).toBe(100);
    expect(usageChunk?.cachedPromptTokens).toBe(30); // 从嵌套 details 拿
  });
});
