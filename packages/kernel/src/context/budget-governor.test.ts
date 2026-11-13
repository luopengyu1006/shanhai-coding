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

  it('上下文占用取最近一次调用，而不是本 run 累计（成本仍累计）', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const sid = asSessionId('s');
    const rid = asRunId('r');
    g.observe({
      sessionId: sid,
      runId: rid,
      promptTokens: 300,
      completionTokens: 0,
      costUsd: 0.1,
      windowTokens: 1000,
    });
    g.observe({
      sessionId: sid,
      runId: rid,
      promptTokens: 100,
      completionTokens: 0,
      costUsd: 0.1,
      windowTokens: 1000,
    });

    // 占用 = 最近一次 100/1000 = 10%，不应是累计 400/1000 = 40%
    const r = g.evaluate({ sessionId: sid, runId: rid, windowTokens: 1000 });
    expect(r.usageRatio).toBeCloseTo(0.1, 8);
    expect(r.used).toBe(100);

    // 报表口径仍是累计（成本 / 用量）
    const u = g.snapshotRun(sid, rid);
    expect(u.promptTokens).toBe(400);
    expect(u.costUsd).toBeCloseTo(0.2, 8);
  });

  // 回归：旧实现把累计 prompt 当占用，长 agentic run 会恒超 100% →
  //   每轮都触发 compact，把压缩阈值提前到 75% 且绕过冷却。
  it('多次调用累计不再误触发 compact（单次占用仅 30%）', () => {
    const g = new BudgetGovernor({ onExceed: 'pause' });
    const sid = asSessionId('s');
    const rid = asRunId('r');
    for (let i = 0; i < 10; i += 1) {
      g.observe({
        sessionId: sid,
        runId: rid,
        promptTokens: 300,
        completionTokens: 0,
        costUsd: 0.01,
        windowTokens: 1000,
      });
    }
    const r = g.evaluate({ sessionId: sid, runId: rid, windowTokens: 1000 });
    expect(r.usageRatio).toBeCloseTo(0.3, 8);
    expect(r.actions[0]?.action).toBe('none');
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
