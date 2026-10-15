import { asProviderId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { createSseState, finalizeAccumulator, parseSseLine } from './openai-compatible/sse.ts';

function apply(state: ReturnType<typeof createSseState>, lines: string[]): void {
  for (const line of lines) parseSseLine({ rawLine: line, state });
}

describe('SSE parser', () => {
  it('handles incremental text deltas', () => {
    const s = createSseState();
    apply(s, [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      'data: {"choices":[{"finish_reason":"stop"}]}',
    ]);
    expect(s.textBuf).toBe('Hello');
    const r = finalizeAccumulator(s, 'm', asProviderId('p'), 0);
    expect(r.toolCalls).toEqual([]);
    expect(r.chunks.find((c) => c.type === 'finish')).toBeTruthy();
  });

  it('merges tool_call fragments into a single call with parsed args', () => {
    const s = createSseState();
    apply(s, [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\""}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"path\\":"}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"/tmp/a\\""}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]}',
      'data: {"choices":[{"finish_reason":"tool_calls"}]}',
    ]);
    const r = finalizeAccumulator(s, 'm', asProviderId('p'), 0);
    expect(r.toolCalls.length).toBe(1);
    expect(r.toolCalls[0]?.id).toBe('call_1');
    expect(r.toolCalls[0]?.name).toBe('read_file');
    expect(r.toolCalls[0]?.args).toEqual({ path: '/tmp/a' });
    expect(r.argsErrors).toEqual([]);
  });

  it('reports args parse failure but keeps going', () => {
    const s = createSseState();
    apply(s, [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"write_file","arguments":"not json"}}]}}]}',
      'data: {"choices":[{"finish_reason":"tool_calls"}]}',
    ]);
    const r = finalizeAccumulator(s, 'm', asProviderId('p'), 0);
    expect(r.toolCalls.length).toBe(0);
    expect(r.argsErrors.length).toBe(1);
    const err = r.argsErrors[0]?.error as { code?: string } | undefined;
    expect(err?.code).toBe('E_MODEL_TOOL_ARGS_INVALID');
  });

  it('ignores [DONE] sentinel and produces finish when none set', () => {
    const s = createSseState();
    apply(s, ['data: [DONE]']);
    const r = finalizeAccumulator(s, 'm', asProviderId('p'), 0);
    expect(r.chunks.some((c) => c.type === 'finish')).toBe(true);
  });

  it('emits usage chunk when provider sends usage', () => {
    const s = createSseState();
    apply(s, [
      'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"cached_prompt_tokens":4}}',
    ]);
    const r = finalizeAccumulator(s, 'm', asProviderId('p'), 0);
    const u = r.chunks.find((c) => c.type === 'usage');
    expect(u).toBeTruthy();
    if (u && u.type === 'usage') {
      expect(u.usage.promptTokens).toBe(10);
      expect(u.usage.cachedPromptTokens).toBe(4);
    }
  });
});
