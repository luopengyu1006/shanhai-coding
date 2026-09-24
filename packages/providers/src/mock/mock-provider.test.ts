import { describe, expect, it } from 'vitest';
import { createMockProvider, MockProvider } from './mock-provider.ts';

describe('MockProvider', () => {
  it('emits text then finishes', async () => {
    const p = new MockProvider({ scenario: { id: 's1', steps: [{ kind: 'text', text: 'hi' }] } });
    const chunks = [];
    for await (const c of p.chatStream({
      role: 'executor',
      messages: [],
      meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
    }))
      chunks.push(c);
    expect(chunks.some((c) => c.type === 'text_delta')).toBe(true);
    expect(chunks.some((c) => c.type === 'finish' && c.finishReason === 'stop')).toBe(true);
  });

  it('emits tool_calls finish reason', async () => {
    const p = createMockProvider({
      id: 's2',
      steps: [
        { kind: 'tool_calls', calls: [{ id: 'c1', name: 'read_file', args: { path: '/x' } }] },
      ],
    });
    const chunks = [];
    for await (const c of p.chatStream({
      role: 'executor',
      messages: [],
      meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
    }))
      chunks.push(c);
    expect(chunks.filter((c) => c.type === 'tool_call_delta').length).toBe(1);
    expect(chunks.some((c) => c.type === 'finish' && c.finishReason === 'tool_calls')).toBe(true);
  });

  it('emits malformed_args verbatim so repair can handle it', async () => {
    const p = new MockProvider({
      scenario: { id: 's3', steps: [{ kind: 'malformed_args', raw: '{not json' }] },
    });
    const chunks = [];
    for await (const c of p.chatStream({
      role: 'executor',
      messages: [],
      meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
    }))
      chunks.push(c);
    expect(
      chunks.some((c) => c.type === 'tool_call_delta' && c.argsJsonFragment === '{not json'),
    ).toBe(true);
  });

  it('emits length cutoff and finish=length', async () => {
    const p = new MockProvider({
      scenario: { id: 's4', steps: [{ kind: 'length_cutoff', partial: 'hel' }] },
    });
    const chunks = [];
    for await (const c of p.chatStream({
      role: 'executor',
      messages: [],
      meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
    }))
      chunks.push(c);
    expect(chunks.some((c) => c.type === 'finish' && c.finishReason === 'length')).toBe(true);
  });

  it('onFailure short-circuits to finish=error when triggered', async () => {
    const p = new MockProvider({
      scenario: {
        id: 's5',
        steps: [{ kind: 'text', text: 'unused' }],
        onFailure: { atStep: 0, error: { status: 500, body: {} } },
      },
    });
    const chunks = [];
    for await (const c of p.chatStream({
      role: 'executor',
      messages: [],
      meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
    }))
      chunks.push(c);
    expect(chunks.every((c) => !(c.type === 'text_delta'))).toBe(true);
    expect(chunks.some((c) => c.type === 'finish' && c.finishReason === 'error')).toBe(true);
  });
});
