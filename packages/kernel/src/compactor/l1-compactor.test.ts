import type { Message } from '@shanhai/contracts';
import { asMessageId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { buildInputFromMessages, L1Compactor, planL1Trigger, shouldRunL1 } from './l1-compactor.ts';

describe('L1Compactor', () => {
  it('summarizes a turn and drops the original message ids', async () => {
    const c = new L1Compactor({
      async summarize(messages) {
        const summary = messages.map((m) => `${m.role}: ${m.content}`).join(' | ');
        return {
          summary,
          preservedFacts: [{ kind: 'decision', text: 'use pnpm', refs: [] }],
          confidence: 0.9,
        };
      },
    });
    const messages: Message[] = [
      {
        id: asMessageId('m1'),
        role: 'user',
        parts: [{ type: 'text', text: 'hi' }],
        tokens: 1,
        createdAt: '2026-09-23T10:00:00.000Z',
        compactionLevel: 0,
        meta: {},
      },
      {
        id: asMessageId('m2'),
        role: 'assistant',
        parts: [{ type: 'text', text: 'hello' }],
        tokens: 1,
        createdAt: '2026-09-23T10:00:01.000Z',
        compactionLevel: 0,
        meta: {},
      },
    ];
    const out = await c.compact(buildInputFromMessages(messages, 'demo goal', 1));
    expect(out.summary.startsWith('[L1 轮次摘要]')).toBe(true);
    expect(out.droppedMessageIds.length).toBe(0);
    expect(out.tokens).toBeGreaterThan(0);
    expect(out.preservedFacts.some((f) => f.kind === 'decision')).toBe(true);
  });

  it('keeps the last 6 untouched and compacts the rest', async () => {
    const c = new L1Compactor({
      async summarize(messages) {
        return {
          summary: `summary of ${messages.length} msgs`,
          preservedFacts: [],
          confidence: 0.5,
        };
      },
    });
    const messages: Message[] = Array.from({ length: 12 }, (_, i) => ({
      id: asMessageId(`m${i + 1}`),
      role: i % 2 === 0 ? 'user' : 'assistant',
      parts: [{ type: 'text', text: `msg-${i}` }],
      tokens: 1,
      createdAt: '2026-09-23T10:00:00.000Z',
      compactionLevel: 0,
      meta: {},
    }));
    const out = await c.compact(buildInputFromMessages(messages, 'goal', 3));
    expect(out.droppedMessageIds.length).toBe(6);
  });

  it('planL1Trigger returns none below warn watermark', () => {
    expect(
      planL1Trigger({
        usageRatio: 0.5,
        historyTokens: 100,
        protectRecentTurns: 3,
        historyBudget: 1000,
        watermarkWarn: 0.7,
        watermarkForce: 0.85,
      }),
    ).toBe('none');
  });

  it('planL1Trigger returns plan at warn watermark', () => {
    expect(
      planL1Trigger({
        usageRatio: 0.75,
        historyTokens: 100,
        protectRecentTurns: 3,
        historyBudget: 1000,
        watermarkWarn: 0.7,
        watermarkForce: 0.85,
      }),
    ).toBe('plan');
  });

  it('planL1Trigger returns execute at force watermark', () => {
    expect(
      planL1Trigger({
        usageRatio: 0.86,
        historyTokens: 100,
        protectRecentTurns: 3,
        historyBudget: 1000,
        watermarkWarn: 0.7,
        watermarkForce: 0.85,
      }),
    ).toBe('execute');
  });

  it('planL1Trigger returns execute when history over budget even under warn', () => {
    expect(
      planL1Trigger({
        usageRatio: 0.5,
        historyTokens: 2000,
        protectRecentTurns: 3,
        historyBudget: 1000,
        watermarkWarn: 0.7,
        watermarkForce: 0.85,
      }),
    ).toBe('execute');
  });

  it('shouldRunL1 respects protectRecentTurns', () => {
    const msgs: Message[] = Array.from({ length: 5 }, (_, i) => ({
      id: asMessageId(`m${i}`),
      role: 'user',
      parts: [{ type: 'text', text: 'x' }],
      tokens: 1,
      createdAt: '2026-09-23T10:00:00.000Z',
      compactionLevel: 0,
      meta: {},
    }));
    expect(shouldRunL1(msgs, 3)).toBe(true);
    expect(shouldRunL1(msgs, 10)).toBe(false);
  });
});
