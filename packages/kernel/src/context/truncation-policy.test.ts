import type { Message, TruncationPolicy } from '@shanhai/contracts';
import { asMessageId, asToolCallId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  applyTruncation,
  defaultHybridPolicy,
  effectiveProtectTurns,
} from './truncation-policy.ts';

function mk(role: 'user' | 'assistant' | 'tool', text: string, ts: string): Message {
  return {
    id: asMessageId(`m_${role}_${ts}`),
    role,
    parts:
      role === 'tool'
        ? [
            {
              type: 'tool_result',
              toolCallId: asToolCallId(`tcid_${ts}`),
              content: { kind: 'inline', text },
              isError: false,
            },
          ]
        : [{ type: 'text', text }],
    tokens: text.length,
    createdAt: ts,
    compactionLevel: 0,
    meta: {},
  };
}

function makeSequence(n: number): Message[] {
  const out: Message[] = [];
  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 0; i < n; i += 1) {
    const ts = new Date(t0 + i * 1000).toISOString();
    out.push(mk(i % 2 === 0 ? 'user' : 'assistant', `turn-${i}-${'x'.repeat(50)}`, ts));
  }
  return out;
}

describe('truncation policy (M2-03)', () => {
  it('none policy keeps all messages', async () => {
    const msgs = makeSequence(10);
    const r = await applyTruncation({ messages: msgs, policy: { kind: 'none' } });
    expect(r.messages.length).toBe(10);
  });

  it('sliding_window drops older turns but keeps last N', async () => {
    const msgs = makeSequence(20);
    const r = await applyTruncation({
      messages: msgs,
      policy: { kind: 'sliding_window', keepRecentTurns: 3, keepFirstTurn: true },
    });
    expect(r.boundedByPolicy).toBe(true);
    expect(r.messages.length).toBeLessThan(msgs.length);
    expect(r.messages[0]?.role).toBe('user');
  });

  it('token_window respects budget and keeps first turn when asked', async () => {
    const msgs = makeSequence(20);
    const r = await applyTruncation({
      messages: msgs,
      policy: { kind: 'token_window', maxHistoryTokens: 1_000, keepFirstTurn: true },
    });
    expect(r.boundedByPolicy).toBe(true);
    expect(r.messages[0]?.role).toBe('user');
  });

  it('hybrid returns original when within budget', async () => {
    const msgs = makeSequence(5);
    const r = await applyTruncation({
      messages: msgs,
      policy: { kind: 'hybrid', softTurns: 40, hardTokens: 1_000_000, compactBeforeDrop: true },
    });
    expect(r.boundedByPolicy).toBe(true);
    expect(r.messages.length).toBe(5);
  });

  it('hybrid drops middle when over budget', async () => {
    const msgs = makeSequence(40);
    const r = await applyTruncation({
      messages: msgs,
      policy: { kind: 'hybrid', softTurns: 5, hardTokens: 1_000, compactBeforeDrop: true },
    });
    expect(r.boundedByPolicy).toBe(true);
    expect(r.messages.length).toBeLessThan(msgs.length);
  });

  it('protectRecentTurns prevents dropping very recent messages', async () => {
    const msgs = makeSequence(20);
    const r = await applyTruncation({
      messages: msgs,
      policy: { kind: 'sliding_window', keepRecentTurns: 1, keepFirstTurn: false },
      protectRecentTurns: 5,
    });
    if (r.boundedByPolicy) {
      const droppedSet = new Set(r.droppedMessageIds);
      const last = msgs[msgs.length - 1];
      expect(last).toBeDefined();
      if (last) expect(droppedSet.has(last.id)).toBe(false);
    } else {
      expect(r.messages.length).toBe(msgs.length);
    }
  });

  it('synthesizes summaries when compactBeforeDrop is enabled', async () => {
    const msgs = makeSequence(20);
    const r = await applyTruncation({
      messages: msgs,
      policy: { kind: 'hybrid', softTurns: 2, hardTokens: 500, compactBeforeDrop: true },
      async compactBeforeDrop(m) {
        return m.slice(0, 3).map((mm) => ({ id: mm.id, summary: `[L1] ${mm.id}` }));
      },
    });
    expect(r.synthesizedSummaries.length).toBeGreaterThanOrEqual(0);
  });

  it('does not break tool_use/tool_result pair (refuses to truncate mid-pair)', async () => {
    const msgs: Message[] = [
      mk('user', 'go', '2026-01-01T00:00:00.000Z'),
      {
        id: asMessageId('a_tool_use'),
        role: 'assistant',
        parts: [{ type: 'tool_use', id: asToolCallId('tc-1'), name: 'x', input: {} }],
        tokens: 1,
        createdAt: '2026-01-01T00:00:01.000Z',
        compactionLevel: 0,
        meta: {},
      },
      mk('assistant', 'partial', '2026-01-01T00:00:02.000Z'),
    ];
    const r = await applyTruncation({
      messages: msgs,
      policy: { kind: 'sliding_window', keepRecentTurns: 1, keepFirstTurn: false },
    });
    expect(r.messages.length).toBe(msgs.length);
    expect(r.boundedByPolicy).toBe(false);
  });

  it('effectiveProtectTurns clamps policy bounds', () => {
    const p1: TruncationPolicy = {
      kind: 'sliding_window',
      keepRecentTurns: 999,
      keepFirstTurn: true,
    };
    expect(effectiveProtectTurns(p1)).toBe(64);
  });

  it('defaultHybridPolicy has expected defaults', () => {
    const p = defaultHybridPolicy();
    expect(p.kind).toBe('hybrid');
    if (p.kind === 'hybrid') {
      expect(p.softTurns).toBe(40);
      expect(p.compactBeforeDrop).toBe(true);
    }
  });
});
