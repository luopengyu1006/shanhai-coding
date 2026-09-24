import type { Message } from '@shanhai/contracts';
import { asMessageId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { allocateContextBudget, evaluateUsage, planRecovery } from './context-budget.ts';

describe('context budget', () => {
  it('allocates history from remainder', () => {
    const b = allocateContextBudget({
      contextWindow: 100_000,
      minHistoryTokens: 4000,
      safetyMarginRatio: 0.03,
      minOutputReserve: 8192,
      maxOutputReserve: 16384,
      systemCoreTokens: 2000,
      systemProjectTokens: 4000,
      systemMemoryTokens: 2000,
      toolsTokens: 6000,
      currentTurnTokens: 1000,
    });
    expect(b.contextWindow).toBe(100_000);
    expect(b.allocations.outputReserve).toBe(15_000);
    expect(b.allocations.safetyMargin).toBe(3000);
    const expectedHistory = 100_000 - 3000 - 15_000 - 2000 - 4000 - 2000 - 6000 - 1000;
    expect(b.allocations.history).toBe(expectedHistory);
  });

  it('does not produce negative history', () => {
    const b = allocateContextBudget({
      contextWindow: 4096,
      minHistoryTokens: 0,
      safetyMarginRatio: 0.5,
      minOutputReserve: 8192,
      maxOutputReserve: 16384,
      systemCoreTokens: 0,
      systemProjectTokens: 0,
      systemMemoryTokens: 0,
      toolsTokens: 0,
      currentTurnTokens: 0,
    });
    expect(b.allocations.history).toBeGreaterThanOrEqual(0);
  });

  it('evaluateUsage triggers abort at emergency watermark', () => {
    const b = allocateContextBudget({
      contextWindow: 100_000,
      minHistoryTokens: 0,
      safetyMarginRatio: 0,
      minOutputReserve: 0,
      maxOutputReserve: 0,
      systemCoreTokens: 0,
      systemProjectTokens: 0,
      systemMemoryTokens: 0,
      toolsTokens: 0,
      currentTurnTokens: 0,
    });
    const d = evaluateUsage(b, 96_000, 0);
    expect(d[0]?.action).toBe('abort');
  });

  it('evaluateUsage triggers compact at compactForce', () => {
    const b = allocateContextBudget({
      contextWindow: 100_000,
      minHistoryTokens: 0,
      safetyMarginRatio: 0,
      minOutputReserve: 0,
      maxOutputReserve: 0,
      systemCoreTokens: 0,
      systemProjectTokens: 0,
      systemMemoryTokens: 0,
      toolsTokens: 0,
      currentTurnTokens: 0,
    });
    const d = evaluateUsage(b, 90_000, 0);
    expect(d.some((x) => x.action === 'compact')).toBe(true);
  });

  it('planRecovery produces ordered steps for over-budget history', () => {
    const plan = planRecovery({
      historyTokens: 50_000,
      historyBudget: 10_000,
      minHistoryTokens: 4000,
      toolsTokens: 12_000,
      maxToolsTokens: 20_000,
      maxExternalizeBytes: 1024,
      messages: [],
    });
    expect(plan.steps[0]?.step).toBe(1);
    expect(plan.abort).toBe(true);
  });

  it('planRecovery returns no steps when within budget', () => {
    const plan = planRecovery({
      historyTokens: 5000,
      historyBudget: 50_000,
      minHistoryTokens: 4000,
      toolsTokens: 6000,
      maxToolsTokens: 20_000,
      maxExternalizeBytes: 1024,
      messages: [],
    });
    expect(plan.steps.length).toBe(0);
    expect(plan.abort).toBe(false);
  });

  it('planRecovery keeps messages reference stable', () => {
    const msgs: Message[] = [
      {
        id: asMessageId('m1'),
        role: 'user',
        parts: [{ type: 'text', text: 'hi' }],
        tokens: 1,
        createdAt: '2026-09-23T10:00:00.000Z',
        compactionLevel: 0,
        meta: {},
      },
    ];
    const plan = planRecovery({
      historyTokens: 1000,
      historyBudget: 50_000,
      minHistoryTokens: 4000,
      toolsTokens: 6000,
      maxToolsTokens: 20_000,
      maxExternalizeBytes: 1024,
      messages: msgs,
    });
    expect(plan.steps.length).toBe(0);
  });
});
