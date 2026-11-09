// §Effort：思考深度档位 → 请求体 `output_config: { effort }`。
//
//   协议（MiniMax / OpenAI 兼容）：
//     { "model": "...", "max_tokens": 4096, "output_config": { "effort": "max" } }
//
//   关键约束（回归点）：
//     1) **未设置 effort → 请求体不带 output_config** —— 与本项目既有行为逐字节一致
//        （服务端省略时按 max 档处理）。
//     2) **绝不注入 `thinking: { type: "disabled" }`** —— 深度思考不支持关闭，
//        服务端对 disabled / effort:'none' 一律返 400。
//     3) 合法档位只有 low / medium / high / xhigh / max（不含 'none'）。

import { asProviderId, type LlmRequestMeta } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { OpenAiCompatibleProvider } from './provider.ts';
import { buildOpenAiChatBody } from './sse.ts';

const REQ = { messages: [{ role: 'user', content: 'hi' }] };

function chatMeta(): LlmRequestMeta {
  return {
    sessionId: 's' as never,
    runId: 'r' as never,
    purpose: 'execute',
    attempt: 1,
  };
}

describe('buildOpenAiChatBody — effort (§Effort)', () => {
  it('未设置 effort → 不注入 output_config（默认行为不变）', () => {
    const body = buildOpenAiChatBody(REQ, 'gpt-4o-mini');
    expect(body.output_config).toBeUndefined();
    // 整个请求体里不应出现 output_config 键
    expect(Object.keys(body)).not.toContain('output_config');
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(
    '设置 effort=%s → output_config.effort 透传',
    (effort) => {
      const body = buildOpenAiChatBody(REQ, 'gpt-4o-mini', undefined, effort);
      expect(body.output_config).toEqual({ effort });
    },
  );

  it('注入后仍不带 thinking.disabled（深度思考不支持关闭）', () => {
    const body = buildOpenAiChatBody(REQ, 'gpt-4o-mini', undefined, 'high');
    const raw = body as unknown as Record<string, unknown>;
    expect(raw['thinking']).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('disabled');
  });

  it('effort 只影响 output_config，不污染其它字段', () => {
    const plain = buildOpenAiChatBody(REQ, 'gpt-4o-mini');
    const withEffort = buildOpenAiChatBody(REQ, 'gpt-4o-mini', undefined, 'max');
    const plainKeys = Object.keys(plain).sort();
    const effortKeys = Object.keys(withEffort).sort();
    expect(effortKeys).toEqual([...plainKeys, 'output_config'].sort());
  });
});

describe('OpenAiCompatibleProvider — effort 透传 (§Effort)', () => {
  /** 构造一个记录请求体的假 fetch。 */
  function recordingFetch(recorded: unknown[]): typeof fetch {
    return (async (_url: string, init?: RequestInit) => {
      if (init?.body !== undefined) recorded.push(JSON.parse(String(init.body)));
      const encoder = new TextEncoder();
      const body =
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n` +
        `data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n` +
        `data: [DONE]\n\n`;
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(encoder.encode(body));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;
  }

  function makeProvider(
    recorded: unknown[],
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max',
  ): OpenAiCompatibleProvider {
    return new OpenAiCompatibleProvider({
      config: {
        id: asProviderId('test'),
        kind: 'openai_compatible',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'sk-test',
        ...(effort !== undefined ? { effort } : {}),
        enabled: false,
        createdAt: '1970-01-01T00:00:00.000Z' as never,
        updatedAt: '1970-01-01T00:00:00.000Z' as never,
      },
      modelId: 'm-test',
      fetchImpl: recordingFetch(recorded),
    });
  }

  it('ProviderConfig.effort=high → HTTP 请求体带 output_config.effort=high', async () => {
    const recorded: unknown[] = [];
    const provider = makeProvider(recorded, 'high');
    for await (const _ of provider.chatStream({
      role: 'executor',
      messages: [{ role: 'user', content: 'hi' }],
      meta: chatMeta(),
    })) {
      void _;
    }
    expect(recorded).toHaveLength(1);
    const body = recorded[0] as { output_config?: { effort: string } };
    expect(body.output_config).toEqual({ effort: 'high' });
  });

  it('ProviderConfig 未设 effort → HTTP 请求体不带 output_config', async () => {
    const recorded: unknown[] = [];
    const provider = makeProvider(recorded);
    for await (const _ of provider.chatStream({
      role: 'executor',
      messages: [{ role: 'user', content: 'hi' }],
      meta: chatMeta(),
    })) {
      void _;
    }
    expect(recorded).toHaveLength(1);
    const body = recorded[0] as Record<string, unknown>;
    expect(body['output_config']).toBeUndefined();
    expect(Object.keys(body)).not.toContain('output_config');
  });

  it('请求体永不含 thinking.disabled / effort:none（服务端会返 400）', async () => {
    const recorded: unknown[] = [];
    const provider = makeProvider(recorded, 'max');
    for await (const _ of provider.chatStream({
      role: 'executor',
      messages: [{ role: 'user', content: 'hi' }],
      meta: chatMeta(),
    })) {
      void _;
    }
    const raw = JSON.stringify(recorded[0]);
    expect(raw).not.toContain('disabled');
    expect(raw).not.toContain('"none"');
    expect(raw).not.toContain('thinking');
  });
});
