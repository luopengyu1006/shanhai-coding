// §llm-resilience P1：provider 传输层的重试 / 熔断接线。
//
// 事故现场是「厂商一抖动，run 直接 failed」：chatStream 只调一次 fetch，
// undici 默认 connectTimeout 10s，抛 ConnectTimeoutError 后无人重试。
// 这里锁死三件事：
//   1. 建连阶段的可重试错误 → 自动退避重试（不需要 kernel 介入）；
//   2. 重试用尽 → 仍走既有 errorFinish chunk（overflow 自愈依赖这条路径）；
//   3. 已经产出内容 / 熔断打开 → 绝不重试。

import {
  asProviderId,
  type LlmRequest,
  type LlmRequestMeta,
  type LlmStreamChunk,
  type ProviderConfig,
} from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../retry/circuit-breaker.ts';
import { OpenAiCompatibleProvider } from './provider.ts';

function providerConfig(): ProviderConfig {
  return {
    id: asProviderId('test-provider'),
    kind: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-test',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z' as never,
    updatedAt: '2026-01-01T00:00:00.000Z' as never,
  };
}

function chatMeta(): LlmRequestMeta {
  return {
    sessionId: 's' as never,
    runId: 'r' as never,
    purpose: 'execute',
    attempt: 1,
  };
}

function makeRequest(over: Partial<LlmRequest> = {}): LlmRequest {
  return {
    role: 'executor',
    messages: [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'hi' },
    ],
    meta: chatMeta(),
    ...over,
  };
}

function sseChunkLine(delta: unknown, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    id: 'x',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}`;
}

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const payload = [
        sseChunkLine({ role: 'assistant', content: '' }, null),
        sseChunkLine({ content: text }, null),
        sseChunkLine({}, 'stop'),
        'data: [DONE]',
      ].join('\n\n');
      controller.enqueue(encoder.encode(`${payload}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** 先吐一个 delta 再断流：模拟「已产出内容后上游挂掉」。 */
function sseResponseThenBreak(text: string): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`${sseChunkLine({ content: text }, null)}\n\n`));
      controller.error(new Error('socket hang up'));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function networkError(code: string): Error {
  const err = new Error(`fetch failed: ${code}`);
  (err as unknown as { code: string }).code = code;
  return err;
}

async function collect(stream: AsyncIterable<LlmStreamChunk>): Promise<LlmStreamChunk[]> {
  const out: LlmStreamChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

function joinedText(chunks: LlmStreamChunk[]): string {
  return chunks
    .filter((c): c is Extract<LlmStreamChunk, { type: 'text_delta' }> => c.type === 'text_delta')
    .map((c) => c.text)
    .join('');
}

describe('OpenAiCompatibleProvider retry / circuit (§llm-resilience P1)', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      'SHANHAI_LLM_RETRY_MAX_ATTEMPTS',
      'SHANHAI_LLM_RETRY_BASE_DELAY_MS',
      'SHANHAI_LLM_RETRY_MAX_DELAY_MS',
    ]) {
      savedEnv[key] = process.env[key];
    }
    // 单测不真的等退避
    process.env['SHANHAI_LLM_RETRY_BASE_DELAY_MS'] = '1';
    process.env['SHANHAI_LLM_RETRY_MAX_DELAY_MS'] = '1';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('建连超时 → 自动重试后成功（不再一次抖动就整轮 failed）', async () => {
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls += 1;
      if (calls <= 2) throw networkError('UND_ERR_CONNECT_TIMEOUT');
      return sseResponse('hello');
    }) as unknown as typeof fetch;

    const provider = new OpenAiCompatibleProvider({
      config: providerConfig(),
      modelId: 'm',
      fetchImpl,
      circuitBreaker: new CircuitBreaker(),
    });

    const chunks = await collect(provider.chatStream(makeRequest()));
    expect(calls).toBe(3);
    expect(joinedText(chunks)).toBe('hello');
  });

  it('重试用尽后仍发 errorFinish chunk（保留 overflow 自愈路径）', async () => {
    process.env['SHANHAI_LLM_RETRY_MAX_ATTEMPTS'] = '2';
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    }) as unknown as typeof fetch;

    const provider = new OpenAiCompatibleProvider({
      config: providerConfig(),
      modelId: 'm',
      fetchImpl,
      circuitBreaker: new CircuitBreaker(),
    });

    const chunks = await collect(provider.chatStream(makeRequest()));
    expect(calls).toBe(2);
    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish).toMatchObject({ type: 'finish', finishReason: 'error', httpStatus: 503 });
    expect((finish as { providerMessage?: string }).providerMessage).toBe('overloaded');
  });

  it('已产出内容后断流 → 不重试（避免回答重复）', async () => {
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls += 1;
      return sseResponseThenBreak('partial');
    }) as unknown as typeof fetch;

    const provider = new OpenAiCompatibleProvider({
      config: providerConfig(),
      modelId: 'm',
      fetchImpl,
      circuitBreaker: new CircuitBreaker(),
    });

    await expect(collect(provider.chatStream(makeRequest()))).rejects.toThrow('socket hang up');
    expect(calls).toBe(1);
  });

  it('熔断打开 → 直接抛可重试的 E_PROVIDER_UNAVAILABLE，且不发请求', async () => {
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls += 1;
      return sseResponse('should not happen');
    }) as unknown as typeof fetch;

    const breaker = new CircuitBreaker({ consecutiveFailThreshold: 1 });
    const key = { providerId: 'test-provider', modelId: 'm' };
    breaker.recordFailure(key);

    const provider = new OpenAiCompatibleProvider({
      config: providerConfig(),
      modelId: 'm',
      fetchImpl,
      circuitBreaker: breaker,
    });

    await expect(collect(provider.chatStream(makeRequest()))).rejects.toMatchObject({
      code: 'E_PROVIDER_UNAVAILABLE',
      retryable: true,
    });
    expect(calls).toBe(0);
  });

  it('req.onRetry 收到重试通知（P2 用它发 llm.retry 事件）', async () => {
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls += 1;
      if (calls === 1) throw networkError('ECONNRESET');
      return sseResponse('ok');
    }) as unknown as typeof fetch;

    const notices: Array<{ attempt: number; code?: string }> = [];
    const provider = new OpenAiCompatibleProvider({
      config: providerConfig(),
      modelId: 'm',
      fetchImpl,
      circuitBreaker: new CircuitBreaker(),
    });

    await collect(
      provider.chatStream(
        makeRequest({
          onRetry: (info) => {
            notices.push({ attempt: info.attempt, ...(info.code ? { code: info.code } : {}) });
          },
        }),
      ),
    );

    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ attempt: 2, code: 'ECONNRESET' });
  });

  it('用户 abort → 不重试、不改写错误类型', async () => {
    const ac = new AbortController();
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls += 1;
      ac.abort();
      throw networkError('UND_ERR_CONNECT_TIMEOUT');
    }) as unknown as typeof fetch;

    const provider = new OpenAiCompatibleProvider({
      config: providerConfig(),
      modelId: 'm',
      fetchImpl,
      circuitBreaker: new CircuitBreaker(),
    });

    await expect(
      collect(provider.chatStream(makeRequest({ signal: ac.signal }))),
    ).rejects.toBeDefined();
    expect(calls).toBe(1);
  });
});
