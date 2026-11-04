// SPEC §16.2 / §19 M5-19 — GlobalCostCap 单测
//   覆盖：
//     1) null caps → 永远放行
//     2) daily 窗口超限 → 拒绝 + scope='daily'
//     3) monthly 窗口超限 → 拒绝 + scope='monthly'
//     4) daily 与 monthly 都未超 → 放行，remaining 正确
//     5) cap=0 → 即时超过 → 拒绝
//     6) 时间边界（UTC 日切换）正确识别窗口
//     7) buildCapEventPayload 生成正确的 cost.cap.exceeded 事件

import type { IsoTimestamp, Usd } from '@shanhai/contracts';
import type {
  CacheHitPoint,
  DailyCostSummary,
  MonthlyCostSummary,
  UsageAggregate,
  UsageByModelRow,
  UsageByRoleRow,
  UsageRepositoryHandle,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import type { CapDecision } from './global-cost-cap.ts';
import {
  buildCapEventPayload,
  createGlobalCostCap,
  endOfUtcDay,
  endOfUtcMonth,
  GlobalCostCap,
  startOfUtcDay,
  startOfUtcMonth,
} from './global-cost-cap.ts';

// ─── 1. In-memory usage repo ─────────────────────────
class InMemoryUsageRepo implements UsageRepositoryHandle {
  rows: Array<{ at: IsoTimestamp; costUsd: number }> = [];

  add(at: string, costUsd: number): void {
    this.rows.push({ at: at as IsoTimestamp, costUsd });
  }

  byRole(_opts: { from: IsoTimestamp; to: IsoTimestamp }): readonly UsageByRoleRow[] {
    return [];
  }

  byModel(_opts: { from: IsoTimestamp; to: IsoTimestamp }): readonly UsageByModelRow[] {
    return [];
  }

  cacheHitSeries(_opts: { from: IsoTimestamp; to: IsoTimestamp }): readonly CacheHitPoint[] {
    return [];
  }

  // §C-rightpane-session-agg：会话级聚合在 cost-cap 测试里不关心，直接返空
  sessionAggregate(_sessionId: string): import('@shanhai/storage').SessionAggregate {
    return {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalCostUsd: 0,
      recordCount: 0,
      lastModel: null,
      // §C-rightpane-context-correct：默认 null
      lastPromptTokens: null,
    };
  }
  sessionCacheHit(_sessionId: string): import('@shanhai/storage').SessionCacheHit | null {
    return null;
  }
  // §Cache-diag / P1：逐次请求明细（本用例未用）
  sessionCacheHitByRequest(
    _sessionId: string,
  ): import('@shanhai/storage').SessionCacheHitRequestRow[] {
    return [];
  }

  // J-2.8 / ADR-0033 §2 L2.8：实现 UsageRepositoryHandle.addRecord（kernel.ConsumeChatStream 会调）。
  addRecord(input: Parameters<UsageRepositoryHandle['addRecord']>[0]): {
    changes: number;
    lastInsertRowid: number | bigint;
  } {
    this.rows.push({ at: input.at, costUsd: input.costUsd });
    return { changes: 1, lastInsertRowid: this.rows.length };
  }

  aggregate(opts: { from: IsoTimestamp; to: IsoTimestamp }): UsageAggregate {
    let totalCost = 0;
    let totalPrompt = 0;
    let totalCompletion = 0;
    let count = 0;
    for (const r of this.rows) {
      if (r.at >= opts.from && r.at < opts.to) {
        totalCost += r.costUsd;
        totalPrompt += 100; // fake
        totalCompletion += 50; // fake
        count += 1;
      }
    }
    return {
      totalCostUsd: totalCost as Usd,
      totalPromptTokens: totalPrompt,
      totalCompletionTokens: totalCompletion,
      recordCount: count,
      windowStart: opts.from,
      windowEnd: opts.to,
    };
  }

  dailyCost(dateIso: string): DailyCostSummary {
    const from = startOfUtcDay(dateIso);
    const to = endOfUtcDay(dateIso);
    const agg = this.aggregate({ from, to });
    return {
      date: dateIso.slice(0, 10),
      totalCostUsd: agg.totalCostUsd,
      totalPromptTokens: agg.totalPromptTokens,
      totalCompletionTokens: agg.totalCompletionTokens,
      recordCount: agg.recordCount,
    };
  }

  monthlyCost(dateIso: string): MonthlyCostSummary {
    const from = startOfUtcMonth(dateIso);
    const to = endOfUtcMonth(dateIso);
    const agg = this.aggregate({ from, to });
    return {
      month: dateIso.slice(0, 7),
      totalCostUsd: agg.totalCostUsd,
      totalPromptTokens: agg.totalPromptTokens,
      totalCompletionTokens: agg.totalCompletionTokens,
      recordCount: agg.recordCount,
    };
  }
}

// 固定时间：2026-09-23T12:00:00.000Z（UTC 月 09，日 23）
const FIXED_NOW = new Date('2026-09-23T12:00:00.000Z');

describe('GlobalCostCap — §16.2 全局费用上限', () => {
  it('null caps → always allowed', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-23T01:00:00.000Z', 999.99);
    const cap = new GlobalCostCap({ dailyCapUsd: null, monthlyCapUsd: null });
    const d: CapDecision = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(true);
    expect(d.scope).toBe(null);
    expect(d.capCostUsd).toBe(null);
    expect(d.remainingUsd).toBe(null);
  });

  it('daily within cap → allowed with remaining', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-23T01:00:00.000Z', 1.5);
    repo.add('2026-09-23T05:00:00.000Z', 0.5);
    const cap = new GlobalCostCap({ dailyCapUsd: 5.0 as Usd, monthlyCapUsd: null });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(true);
    expect(d.scope).toBe(null);
    // remaining = 5.0 − 2.0 = 3.0
    expect(d.remainingUsd).toBe(3.0);
  });

  it('daily exceeded → rejected with scope=daily', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-23T01:00:00.000Z', 3.0);
    repo.add('2026-09-23T05:00:00.000Z', 2.5);
    const cap = new GlobalCostCap({ dailyCapUsd: 5.0 as Usd, monthlyCapUsd: 100.0 as Usd });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('daily');
    expect(d.usedCostUsd).toBe(5.5);
    expect(d.capCostUsd).toBe(5.0);
    expect(d.reason).toMatch(/daily cost cap exceeded/);
  });

  it('daily at cap (≥ threshold) → rejected', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-23T01:00:00.000Z', 5.0);
    const cap = new GlobalCostCap({ dailyCapUsd: 5.0 as Usd, monthlyCapUsd: null });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('daily');
  });

  it('monthly exceeded while daily within → rejected with scope=monthly', () => {
    const repo = new InMemoryUsageRepo();
    // daily total only 0.5 (under daily cap)
    repo.add('2026-09-23T01:00:00.000Z', 0.5);
    // but monthly total = 95 (under monthly cap 100)
    repo.add('2026-09-10T01:00:00.000Z', 50);
    repo.add('2026-09-15T01:00:00.000Z', 44.5);
    const cap = new GlobalCostCap({ dailyCapUsd: 5.0 as Usd, monthlyCapUsd: 100.0 as Usd });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(true);
    // now add 5 more to push monthly over
    repo.add('2026-09-22T01:00:00.000Z', 6);
    const d2 = cap.check(repo, FIXED_NOW);
    expect(d2.allowed).toBe(false);
    expect(d2.scope).toBe('monthly');
    expect(d2.usedCostUsd).toBeGreaterThanOrEqual(100);
    expect(d2.capCostUsd).toBe(100.0);
    expect(d2.reason).toMatch(/monthly cost cap exceeded/);
  });

  it('cap=0 → immediately rejected', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-23T01:00:00.000Z', 0.001);
    const cap = new GlobalCostCap({ dailyCapUsd: 0 as Usd, monthlyCapUsd: null });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('daily');
  });

  it('only current UTC day counted for daily', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-22T23:00:00.000Z', 4.0); // 昨日 23:00 UTC
    const cap = new GlobalCostCap({ dailyCapUsd: 5.0 as Usd, monthlyCapUsd: null });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(true);
    expect(d.daily.totalCostUsd).toBe(0);
  });

  it('only current UTC month counted for monthly', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-08-31T23:30:00.000Z', 200.0); // 上月
    const cap = new GlobalCostCap({ dailyCapUsd: null, monthlyCapUsd: 100.0 as Usd });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(true);
    expect(d.monthly.totalCostUsd).toBe(0);
  });

  it('decision payload includes both window summaries', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-23T01:00:00.000Z', 1.0);
    repo.add('2026-09-10T01:00:00.000Z', 10.0);
    const cap = new GlobalCostCap({ dailyCapUsd: 5.0 as Usd, monthlyCapUsd: 100.0 as Usd });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.daily.date).toBe('2026-09-23');
    expect(d.daily.totalCostUsd).toBe(1.0);
    expect(d.monthly.month).toBe('2026-09');
    expect(d.monthly.totalCostUsd).toBe(11.0);
  });

  it('getDailyCap / getMonthlyCap', () => {
    const cap = new GlobalCostCap({ dailyCapUsd: 10 as Usd, monthlyCapUsd: 200 as Usd });
    expect(cap.getDailyCap()).toBe(10);
    expect(cap.getMonthlyCap()).toBe(200);
  });
});

describe('buildCapEventPayload', () => {
  it('generates a cost.cap.exceeded event from a rejected decision', () => {
    const repo = new InMemoryUsageRepo();
    repo.add('2026-09-23T01:00:00.000Z', 6.0);
    const cap = new GlobalCostCap({ dailyCapUsd: 5.0 as Usd, monthlyCapUsd: null });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(false);
    const ev = buildCapEventPayload(d, 'sess_xyz', '2026-09-23T12:00:00.000Z' as IsoTimestamp);
    expect(ev.type).toBe('cost.cap.exceeded');
    expect(ev.scope).toBe('daily');
    expect(ev.usedCostUsd).toBe(6.0);
    expect(ev.capCostUsd).toBe(5.0);
    expect(ev.sessionId).toBe('sess_xyz');
    expect(ev.reason).toMatch(/daily cost cap exceeded/);
  });

  it('throws when called on an allowed decision', () => {
    const repo = new InMemoryUsageRepo();
    const cap = new GlobalCostCap({ dailyCapUsd: null, monthlyCapUsd: null });
    const d = cap.check(repo, FIXED_NOW);
    expect(d.allowed).toBe(true);
    expect(() =>
      buildCapEventPayload(d, 'sess_xyz', '2026-09-23T12:00:00.000Z' as IsoTimestamp),
    ).toThrowError(/allowed decision/);
  });
});

describe('UTC window helpers', () => {
  it('startOfUtcDay / endOfUtcDay', () => {
    expect(startOfUtcDay('2026-09-23T15:30:00.000Z')).toBe('2026-09-23T00:00:00.000Z');
    expect(endOfUtcDay('2026-09-23T15:30:00.000Z')).toBe('2026-09-23T23:59:59.999Z');
  });

  it('startOfUtcMonth / endOfUtcMonth — September 2026', () => {
    expect(startOfUtcMonth('2026-09-23T15:30:00.000Z')).toBe('2026-09-01T00:00:00.000Z');
    expect(endOfUtcMonth('2026-09-23T15:30:00.000Z')).toBe('2026-09-30T23:59:59.999Z');
  });

  it('startOfUtcMonth / endOfUtcMonth — February (non-leap)', () => {
    expect(startOfUtcMonth('2025-02-15T00:00:00.000Z')).toBe('2025-02-01T00:00:00.000Z');
    expect(endOfUtcMonth('2025-02-15T00:00:00.000Z')).toBe('2025-02-28T23:59:59.999Z');
  });

  it('startOfUtcMonth / endOfUtcMonth — February (leap)', () => {
    expect(endOfUtcMonth('2024-02-15T00:00:00.000Z')).toBe('2024-02-29T23:59:59.999Z');
  });
});

describe('createGlobalCostCap — factory', () => {
  it('returns a GlobalCostCap instance', () => {
    const cap = createGlobalCostCap({ dailyCapUsd: 5 as Usd, monthlyCapUsd: null });
    expect(cap).toBeInstanceOf(GlobalCostCap);
  });
});
