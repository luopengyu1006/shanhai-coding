import { asRunId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { BudgetGovernor } from './budget-governor.ts';

describe('budget governor (M2-05)', () => {
  // 提取 BudgetEvent 的 action（仅 budget.alert / budget.exceeded 有 action）
  const actionOf = (e: { type: string; action?: string }): string | undefined =>
    e.type === 'budget.alert' || e.type === 'budget.exceeded' ? e.action : undefined;

  it('warns at ≥ 60%', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const events: string[] = [];
    g.subscribe((e) => {
      const a = actionOf(e);
      if (a) events.push(a);
    });
    g.observe({
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      promptTokens: 60,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 100,
    });
    expect(events).toContain('warn');
  });

  it('downgrades at ≥ 80%', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const events: string[] = [];
    g.subscribe((e) => {
      const a = actionOf(e);
      if (a) events.push(a);
    });
    g.observe({
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      promptTokens: 80,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 100,
    });
    expect(events).toContain('downgrade_model');
  });

  it('compacts at ≥ 90%', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const events: string[] = [];
    g.subscribe((e) => {
      const a = actionOf(e);
      if (a) events.push(a);
    });
    g.observe({
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      promptTokens: 90,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 100,
    });
    expect(events).toContain('compact');
  });

  it('aborts at ≥ 100% when onExceed=abort', () => {
    const g = new BudgetGovernor({ onExceed: 'abort' });
    const events: string[] = [];
    g.subscribe((e) => {
      const a = actionOf(e);
      if (a) events.push(a);
    });
    g.observe({
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      promptTokens: 100,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 100,
    });
    expect(events).toContain('abort');
  });

  it('pauses at ≥ 100% when onExceed=pause (default)', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const events: string[] = [];
    g.subscribe((e) => {
      const a = actionOf(e);
      if (a) events.push(a);
    });
    g.observe({
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      promptTokens: 200,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 100,
    });
    expect(events).toContain('pause');
  });

  it('evaluate returns current usageRatio', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    g.observe({
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      promptTokens: 50,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 100,
    });
    const r = g.evaluate({ sessionId: asSessionId('s'), runId: asRunId('r'), windowTokens: 100 });
    expect(r.usageRatio).toBe(0.5);
    expect(r.actions[0]?.action).toBe('none');
  });

  it('evaluate returns compact decision at 90%+', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    g.observe({
      sessionId: asSessionId('s'),
      runId: asRunId('r'),
      promptTokens: 90,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 100,
    });
    const r = g.evaluate({ sessionId: asSessionId('s'), runId: asRunId('r'), windowTokens: 100 });
    expect(r.actions.some((d) => d.action === 'compact')).toBe(true);
  });

  it('snapshotRun returns cumulative usage', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const sid = asSessionId('s');
    const rid = asRunId('r');
    g.observe({
      sessionId: sid,
      runId: rid,
      promptTokens: 30,
      completionTokens: 20,
      costUsd: 0.1,
      windowTokens: 1000,
    });
    g.observe({
      sessionId: sid,
      runId: rid,
      promptTokens: 10,
      completionTokens: 5,
      costUsd: 0.05,
      windowTokens: 1000,
    });
    const u = g.snapshotRun(sid, rid);
    expect(u.promptTokens).toBe(40);
    expect(u.completionTokens).toBe(25);
    expect(u.costUsd).toBeCloseTo(0.15, 8);
  });

  it('resetRun clears the run usage', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const sid = asSessionId('s');
    const rid = asRunId('r');
    g.observe({
      sessionId: sid,
      runId: rid,
      promptTokens: 100,
      completionTokens: 0,
      costUsd: 0,
      windowTokens: 1000,
    });
    g.resetRun(sid, rid);
    expect(g.snapshotRun(sid, rid).promptTokens).toBe(0);
  });

  it('subscribe returns unsubscribe function', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const off = g.subscribe(() => undefined);
    expect(typeof off).toBe('function');
    off();
  });
});
