import type { Message } from '@shanhai/contracts';
import { asMessageId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { healOverflow, shouldHeal } from './overflow-healer.ts';

function mk(
  role: 'user' | 'assistant' | 'tool',
  parts: Array<Record<string, unknown>>,
  ts = '2026-09-23T10:00:00.000Z',
): Message {
  return {
    id: asMessageId(`m_${Math.random().toString(36).slice(2, 8)}`),
    role,
    parts: parts as never,
    tokens: 1,
    createdAt: ts,
    compactionLevel: 0,
    meta: {},
  };
}

describe('overflow healer (M2-04)', () => {
  it('shouldHeal triggers on provider 400 with overflow regex', () => {
    expect(shouldHeal({ error: 'context length exceeded' })).toBe(true);
    expect(shouldHeal({ error: 'token limit exceeded' })).toBe(true);
  });

  it('shouldHeal triggers when local estimate > window', () => {
    expect(shouldHeal({ used: 100, window: 50 })).toBe(true);
  });

  it('shouldHeal returns false on irrelevant signals', () => {
    expect(shouldHeal({ error: 'rate limit' })).toBe(false);
    expect(shouldHeal({})).toBe(false);
  });

  it('step 1 externalizes large tool_result (>2KB)', async () => {
    const big = 'x'.repeat(3000);
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'go' }]),
      mk('tool', [
        {
          type: 'tool_result',
          toolCallId: 'tc1',
          content: { kind: 'inline', text: big },
          isError: false,
        },
      ]),
      mk('assistant', [{ type: 'text', text: 'done' }]),
    ];
    const r = await healOverflow({ messages: msgs, trigger: 'local_estimate' });
    expect(r.ok).toBe(true);
    expect(r.step).toBe(1);
    expect(r.externalized).toBe(1);
  });

  it('step 2 compacts when externalization is not enough', async () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 20; i += 1)
      msgs.push(mk(i % 2 === 0 ? 'user' : 'assistant', [{ type: 'text', text: `m${i}` }]));
    const r = await healOverflow({
      messages: msgs,
      trigger: 'provider_400',
      protectRecentTurns: 3,
      async summarizer(m) {
        return m.map((mm) => ({ summary: `sum of ${mm.id}` }));
      },
    });
    expect(r.ok).toBe(true);
    expect([2, 3]).toContain(r.step);
    expect(r.compacted).toBeGreaterThan(0);
  });

  it('step 4 spawns subagent when earlier steps cannot recover', async () => {
    const msgs: Message[] = [
      mk('user', [{ type: 'text', text: 'a' }]),
      mk('assistant', [{ type: 'text', text: 'b' }]),
    ];
    const r = await healOverflow({
      messages: msgs,
      trigger: 'provider_400',
      protectRecentTurns: 3,
      async summarizer() {
        return [];
      },
      async spawnSubagent() {
        return { summary: 'sub did x' };
      },
    });
    expect(r.step).toBe(4);
    expect(r.subagentSummary).toBe('sub did x');
    expect(r.ok).toBe(true);
  });

  it('step 5 fails and persists long term note when nothing else works', async () => {
    let persisted = '';
    let failed = '';
    const r = await healOverflow({
      messages: [mk('user', [{ type: 'text', text: 'hi' }])],
      trigger: 'provider_400',
      async persistLongTerm(n) {
        persisted = n;
      },
      async fail(reason) {
        failed = reason;
      },
    });
    expect(r.ok).toBe(false);
    expect(r.step).toBe(5);
    expect(persisted).toContain('context_overflow');
    expect(failed).toContain('任务过大');
  });

  it('externalize step preserves last assistant+user (does not drop protectRecentTurns)', async () => {
    const msgs: Message[] = [];
    for (let i = 0; i < 8; i += 1)
      msgs.push(mk(i % 2 === 0 ? 'user' : 'assistant', [{ type: 'text', text: `t${i}` }]));
    msgs.push(
      mk('tool', [
        {
          type: 'tool_result',
          toolCallId: 'tc1',
          content: { kind: 'inline', text: 'x'.repeat(3000) },
          isError: false,
        },
      ]),
    );
    const r = await healOverflow({
      messages: msgs,
      trigger: 'local_estimate',
      protectRecentTurns: 6,
    });
    expect(r.messages.length).toBe(msgs.length);
  });
});
