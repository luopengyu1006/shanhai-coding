// J-4 / ADR-0033 §2 L2.7：buildOpenAiChatBody 透传 cacheControl.breakpoints。
//   验证 messages[breakpoints[i]] 被标注 cache_control: { type: 'ephemeral' }
//   且 systemPrefixStable=true 时附加 prompt_cache_key。
import { describe, expect, it } from 'vitest';
import { buildOpenAiChatBody } from './sse.ts';

describe('buildOpenAiChatBody cacheControl (J-4 / ADR-0033 L2.7)', () => {
  it('marks messages at breakpoints with cache_control field', () => {
    const req = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'system', content: 'sys2' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
      cacheControl: { breakpoints: [1, 2], systemPrefixStable: true },
    };
    const body = buildOpenAiChatBody(req, 'gpt-4o-mini');
    expect(body.messages).toHaveLength(4);
    // breakpoint[0]=1 → 第二条 system 应带 cache_control
    const sys2 = body.messages[1] as Record<string, unknown>;
    expect(sys2['cache_control']).toEqual({ type: 'ephemeral' });
    // breakpoint[1]=2 → 第一条 user 应带 cache_control
    const user = body.messages[2] as Record<string, unknown>;
    expect(user['cache_control']).toEqual({ type: 'ephemeral' });
    // 其它消息不应带 cache_control
    const sys1 = body.messages[0] as Record<string, unknown>;
    expect(sys1['cache_control']).toBeUndefined();
    const assistant = body.messages[3] as Record<string, unknown>;
    expect(assistant['cache_control']).toBeUndefined();
  });

  it('emits prompt_cache_key when systemPrefixStable=true', () => {
    const req = {
      messages: [{ role: 'system', content: 'sys' }],
      cacheControl: { breakpoints: [0], systemPrefixStable: true },
    };
    const body = buildOpenAiChatBody(req, 'gpt-4o-mini');
    expect((body as unknown as Record<string, unknown>)['prompt_cache_key']).toBe(
      'shanhai:gpt-4o-mini',
    );
  });

  it('omits prompt_cache_key when systemPrefixStable=false', () => {
    const req = {
      messages: [{ role: 'system', content: 'sys' }],
      cacheControl: { breakpoints: [0], systemPrefixStable: false },
    };
    const body = buildOpenAiChatBody(req, 'gpt-4o-mini');
    expect((body as unknown as Record<string, unknown>)['prompt_cache_key']).toBeUndefined();
  });

  // docs/PLAN-multi-session-parallel P9：cacheKey 透传到 prompt_cache_key
  it('PLAN P9: cacheControl.cacheKey 透传到 prompt_cache_key（替代默认 key）', () => {
    const out = buildOpenAiChatBody(
      {
        messages: [],
        cacheControl: {
          breakpoints: [0],
          systemPrefixStable: true,
          cacheKey: 'shanhai:gpt-4o:abc12345:s1abcdef:c0ffee01',
        },
      },
      'gpt-4o',
    );
    expect((out as unknown as Record<string, unknown>)['prompt_cache_key']).toBe(
      'shanhai:gpt-4o:abc12345:s1abcdef:c0ffee01',
    );
  });

  it('PLAN P9: 缺省 cacheKey → fallback 到旧 shanhai:<modelId>', () => {
    const out = buildOpenAiChatBody(
      {
        messages: [],
        cacheControl: { breakpoints: [0], systemPrefixStable: true },
      },
      'claude-3.5',
    );
    expect((out as unknown as Record<string, unknown>)['prompt_cache_key']).toBe(
      'shanhai:claude-3.5',
    );
  });

  it('no cacheControl → no cache_control on any message, no prompt_cache_key', () => {
    const req = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
    };
    const body = buildOpenAiChatBody(req, 'gpt-4o-mini');
    for (const m of body.messages) {
      expect((m as Record<string, unknown>)['cache_control']).toBeUndefined();
    }
    expect((body as unknown as Record<string, unknown>)['prompt_cache_key']).toBeUndefined();
  });

  it('out-of-range breakpoint indices are ignored (no negative / beyond)', () => {
    const req = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
      cacheControl: { breakpoints: [-1, 5, 0], systemPrefixStable: false },
    };
    const body = buildOpenAiChatBody(req, 'gpt-4o-mini');
    // -1 与 5 被忽略；0 有效
    const sys = body.messages[0] as Record<string, unknown>;
    expect(sys['cache_control']).toEqual({ type: 'ephemeral' });
    const user = body.messages[1] as Record<string, unknown>;
    expect(user['cache_control']).toBeUndefined();
  });
});
