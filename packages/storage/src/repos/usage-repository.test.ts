// SPEC §12.1 / §16.2 / §19 M5-19 — UsageRepository 单测
//   覆盖：
//     1) record：写入 usage_record（占位 + 返回值）
//     2) UTC 窗口 helpers（不依赖 SQL）
//   注：aggregate / dailyCost / monthlyCost 的 SQL 执行需要真 SQLite，
//   端到端行为通过 kernel/cost/global-cost-cap.test.ts 的 InMemoryUsageRepo 覆盖。

import type { IsoTimestamp } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import {
  endOfUtcDay,
  endOfUtcMonth,
  startOfUtcDay,
  startOfUtcMonth,
  UsageRepository,
} from './usage-repository.ts';

// ─── 1. In-memory DbHandle 桩（仅支持 row 增删）────────
class InMemoryDbHandle {
  public rows: Array<Record<string, unknown>> = [];
  public nextId = 1;

  insert(row: Record<string, unknown>): void {
    this.rows.push({ id: this.nextId++, ...row });
  }

  prepare(_sql: string) {
    const self = this;
    return {
      all(_params: Record<string, unknown>): Array<Record<string, unknown>> {
        return [...self.rows];
      },
      get(_params: Record<string, unknown>): Record<string, unknown> | undefined {
        return self.rows[0];
      },
      run(params: Record<string, unknown>): { changes: number; lastInsertRowid: number | bigint } {
        self.rows.push({ id: self.nextId++, ...params });
        return { changes: 1, lastInsertRowid: self.nextId - 1 };
      },
    };
  }

  exec(_sql: string): void {
    void _sql;
  }
}

function setupRepo(): {
  db: InMemoryDbHandle;
  repo: UsageRepository;
} {
  const db = new InMemoryDbHandle();
  const repo = new UsageRepository(db as never);
  return { db, repo };
}

describe('UsageRepository — record', () => {
  it('写入 usage_record 并返回 changes=1', () => {
    const { repo, db } = setupRepo();
    expect(db.rows.length).toBe(0);
    const r = repo.record({
      sessionId: 'sess_1',
      runId: 'run_1',
      at: '2026-09-23T12:00:00.000Z' as IsoTimestamp,
      providerId: 'openai',
      modelId: 'gpt-4',
      role: 'executor',
      promptTokens: 100,
      completionTokens: 50,
      costUsd: 0.001,
      status: 'ok',
    });
    expect(r.changes).toBe(1);
    expect(db.rows.length).toBe(1);
    const [row] = db.rows;
    if (!row) throw new Error('expected row[0]');
    expect(row['at']).toBe('2026-09-23T12:00:00.000Z');
    expect(row['cost_usd']).toBe(0.001);
    expect(row['provider_id']).toBe('openai');
    expect(row['role']).toBe('executor');
  });

  it('默认值：cached_tokens=0, attempt=1', () => {
    const { repo, db } = setupRepo();
    repo.record({
      sessionId: null,
      runId: null,
      at: '2026-09-23T12:00:00.000Z' as IsoTimestamp,
      providerId: 'anthropic',
      modelId: 'claude-3',
      role: 'compactor',
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      status: 'ok',
    });
    expect(db.rows[0]?.['cached_tokens']).toBe(0);
    expect(db.rows[0]?.['attempt']).toBe(1);
    expect(db.rows[0]?.['session_id']).toBe(null);
    expect(db.rows[0]?.['run_id']).toBe(null);
  });

  it('可选字段透传', () => {
    const { repo, db } = setupRepo();
    repo.record({
      sessionId: 's',
      runId: 'r',
      at: '2026-09-23T12:00:00.000Z' as IsoTimestamp,
      providerId: 'openai',
      modelId: 'gpt-4',
      role: 'executor',
      purpose: 'reasoning',
      promptTokens: 100,
      completionTokens: 50,
      cachedTokens: 80,
      costUsd: 0.001,
      latencyMs: 250,
      ttftMs: 120,
      attempt: 3,
      status: 'ok',
      errorCode: null,
    });
    expect(db.rows.length).toBe(1);
    const [row] = db.rows;
    if (!row) throw new Error('expected row[0]');
    expect(row['purpose']).toBe('reasoning');
    expect(row['cached_tokens']).toBe(80);
    expect(row['latency_ms']).toBe(250);
    expect(row['ttft_ms']).toBe(120);
    expect(row['attempt']).toBe(3);
    expect(row['error_code']).toBe(null);
  });
});

describe('UTC window helpers', () => {
  it('startOfUtcDay', () => {
    expect(startOfUtcDay('2026-09-23T15:30:00.000Z')).toBe('2026-09-23T00:00:00.000Z');
    expect(startOfUtcDay('2026-01-01T00:00:00.000Z')).toBe('2026-01-01T00:00:00.000Z');
  });

  it('endOfUtcDay', () => {
    expect(endOfUtcDay('2026-09-23T15:30:00.000Z')).toBe('2026-09-23T23:59:59.999Z');
    expect(endOfUtcDay('2026-12-31T00:00:00.000Z')).toBe('2026-12-31T23:59:59.999Z');
  });

  it('startOfUtcMonth', () => {
    expect(startOfUtcMonth('2026-09-23T15:30:00.000Z')).toBe('2026-09-01T00:00:00.000Z');
    expect(startOfUtcMonth('2026-12-31T15:30:00.000Z')).toBe('2026-12-01T00:00:00.000Z');
    expect(startOfUtcMonth('2026-02-15T00:00:00.000Z')).toBe('2026-02-01T00:00:00.000Z');
  });

  it('endOfUtcMonth — September 2026 (30 days)', () => {
    expect(endOfUtcMonth('2026-09-23T15:30:00.000Z')).toBe('2026-09-30T23:59:59.999Z');
  });

  it('endOfUtcMonth — December 2026 (31 days)', () => {
    expect(endOfUtcMonth('2026-12-15T00:00:00.000Z')).toBe('2026-12-31T23:59:59.999Z');
  });

  it('endOfUtcMonth — February non-leap (28 days)', () => {
    expect(endOfUtcMonth('2025-02-15T00:00:00.000Z')).toBe('2025-02-28T23:59:59.999Z');
  });

  it('endOfUtcMonth — February leap (29 days)', () => {
    expect(endOfUtcMonth('2024-02-15T00:00:00.000Z')).toBe('2024-02-29T23:59:59.999Z');
  });

  it('endOfUtcMonth — 跨年：January → February', () => {
    expect(endOfUtcMonth('2026-01-15T00:00:00.000Z')).toBe('2026-01-31T23:59:59.999Z');
  });
});

// ─── 3. SQL 聚合 (byRole / byModel / cacheHitSeries) — 真 SQLite :memory: ──
// SPEC §19 M5-16 → §M5-18 仪表盘 v2：
//   按 role 堆叠柱状 / 按模型表格 / 缓存命中率折线 三类实时聚合。
//   既有 UsageRepositoryHandle 仅有 aggregate / dailyCost / monthlyCost / addRecord。
//   本卡新增 3 个只读聚合方法，签名严格遵循"窗口起止入参 + readonly 返回"
function setupSqliteRepo(): {
  db: ReturnType<typeof openDb>;
  repo: UsageRepository;
  cleanup(): void;
} {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const repo = new UsageRepository(db);
  return {
    db,
    repo,
    cleanup: () => {
      closeDb(db);
    },
  };
}

function insertUsage(
  repo: UsageRepository,
  input: {
    sessionId: string | null;
    runId: string | null;
    at: IsoTimestamp;
    providerId: string;
    modelId: string;
    role: string;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    costUsd: number;
  },
): void {
  repo.record({
    sessionId: input.sessionId,
    runId: input.runId,
    at: input.at,
    providerId: input.providerId,
    modelId: input.modelId,
    role: input.role,
    promptTokens: input.promptTokens,
    completionTokens: input.completionTokens,
    cachedTokens: input.cachedTokens,
    costUsd: input.costUsd,
    status: 'ok',
  });
}

describe('UsageRepository — byRole (§19 M5-18 仪表盘 v2 / §14.2.2 堆叠柱状)', () => {
  it('按 role 聚合 + 按 totalCostUsd DESC 排序', () => {
    const ctx = setupSqliteRepo();
    try {
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4',
        role: 'executor',
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 200,
        costUsd: 0.05,
      });
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:05:00.000Z' as IsoTimestamp,
        providerId: 'anthropic',
        modelId: 'claude-3',
        role: 'executor',
        promptTokens: 800,
        completionTokens: 400,
        cachedTokens: 100,
        costUsd: 0.04,
      });
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:10:00.000Z' as IsoTimestamp,
        providerId: 'mock',
        modelId: 'mock',
        role: 'compactor',
        promptTokens: 300,
        completionTokens: 100,
        cachedTokens: 0,
        costUsd: 0.005,
      });
      const rows = ctx.repo.byRole({
        from: '2026-09-23T00:00:00.000Z' as IsoTimestamp,
        to: '2026-09-24T00:00:00.000Z' as IsoTimestamp,
      });
      expect(rows).toHaveLength(2);
      expect(rows[0]?.role).toBe('executor');
      expect(rows[0]?.totalCostUsd).toBeCloseTo(0.09, 6);
      expect(rows[0]?.totalPromptTokens).toBe(1800);
      expect(rows[0]?.totalCompletionTokens).toBe(900);
      expect(rows[0]?.totalCachedTokens).toBe(300);
      expect(rows[0]?.callCount).toBe(2);
      expect(rows[1]?.role).toBe('compactor');
      expect(rows[1]?.callCount).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it('窗口外的数据不计入', () => {
    const ctx = setupSqliteRepo();
    try {
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-22T23:59:59.999Z' as IsoTimestamp,
        providerId: 'mock',
        modelId: 'mock',
        role: 'executor',
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 0,
        costUsd: 0.01,
      });
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T00:00:00.000Z' as IsoTimestamp,
        providerId: 'mock',
        modelId: 'mock',
        role: 'executor',
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 0,
        costUsd: 0.01,
      });
      const rows = ctx.repo.byRole({
        from: '2026-09-23T00:00:00.000Z' as IsoTimestamp,
        to: '2026-09-24T00:00:00.000Z' as IsoTimestamp,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.callCount).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it('空窗口 → 空数组', () => {
    const ctx = setupSqliteRepo();
    try {
      const rows = ctx.repo.byRole({
        from: '2026-09-23T00:00:00.000Z' as IsoTimestamp,
        to: '2026-09-24T00:00:00.000Z' as IsoTimestamp,
      });
      expect(rows).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });
});

describe('UsageRepository — byModel (§19 M5-18 仪表盘 v2 / §14.2.2 表格)', () => {
  it('按 (providerId, modelId) 聚合 + 按 totalCostUsd DESC', () => {
    const ctx = setupSqliteRepo();
    try {
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4',
        role: 'executor',
        promptTokens: 1000,
        completionTokens: 500,
        cachedTokens: 200,
        costUsd: 0.05,
      });
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:05:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-3.5',
        role: 'classifier',
        promptTokens: 200,
        completionTokens: 50,
        cachedTokens: 0,
        costUsd: 0.001,
      });
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:10:00.000Z' as IsoTimestamp,
        providerId: 'anthropic',
        modelId: 'claude-3',
        role: 'executor',
        promptTokens: 800,
        completionTokens: 400,
        cachedTokens: 100,
        costUsd: 0.04,
      });
      const rows = ctx.repo.byModel({
        from: '2026-09-23T00:00:00.000Z' as IsoTimestamp,
        to: '2026-09-24T00:00:00.000Z' as IsoTimestamp,
      });
      expect(rows).toHaveLength(3);
      expect(rows[0]?.providerId).toBe('openai');
      expect(rows[0]?.modelId).toBe('gpt-4');
      expect(rows[0]?.totalCostUsd).toBeCloseTo(0.05, 6);
      expect(rows[1]?.providerId).toBe('anthropic');
      expect(rows[1]?.modelId).toBe('claude-3');
      expect(rows[1]?.totalCostUsd).toBeCloseTo(0.04, 6);
      expect(rows[2]?.providerId).toBe('openai');
      expect(rows[2]?.modelId).toBe('gpt-3.5');
      expect(rows[2]?.totalCostUsd).toBeCloseTo(0.001, 6);
      // 同一 provider 不同 model 分行（不合并）
      expect(rows[0]?.providerId).toBe(rows[2]?.providerId); // 都是 openai
      expect(rows[0]?.modelId).not.toBe(rows[2]?.modelId); // gpt-4 vs gpt-3.5
    } finally {
      ctx.cleanup();
    }
  });

  it('空窗口 → 空数组', () => {
    const ctx = setupSqliteRepo();
    try {
      const rows = ctx.repo.byModel({
        from: '2026-09-23T00:00:00.000Z' as IsoTimestamp,
        to: '2026-09-24T00:00:00.000Z' as IsoTimestamp,
      });
      expect(rows).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });
});

describe('UsageRepository — cacheHitSeries (§19 M5-18 仪表盘 v2 / §14.2.2 折线)', () => {
  it('按 UTC 日聚合 cached/prompt 命中率（≥ 0 ≤ 1）', () => {
    const ctx = setupSqliteRepo();
    try {
      // 2026-09-21: 100 prompt / 50 cached → ratio 0.5
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-21T10:00:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4',
        role: 'executor',
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 50,
        costUsd: 0.01,
      });
      // 2026-09-22: 200 prompt / 150 cached → ratio 0.75
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-22T10:00:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4',
        role: 'executor',
        promptTokens: 200,
        completionTokens: 100,
        cachedTokens: 150,
        costUsd: 0.02,
      });
      // 2026-09-23: 0 prompt → 不应计入（或 ratio=0）
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
        providerId: 'mock',
        modelId: 'mock',
        role: 'classifier',
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
      });
      const series = ctx.repo.cacheHitSeries({
        from: '2026-09-20T00:00:00.000Z' as IsoTimestamp,
        to: '2026-09-24T00:00:00.000Z' as IsoTimestamp,
      });
      expect(series).toHaveLength(2);
      expect(series[0]?.date).toBe('2026-09-21');
      expect(series[0]?.totalPromptTokens).toBe(100);
      expect(series[0]?.totalCachedTokens).toBe(50);
      expect(series[0]?.hitRatio).toBeCloseTo(0.5, 6);
      expect(series[1]?.date).toBe('2026-09-22');
      expect(series[1]?.hitRatio).toBeCloseTo(0.75, 6);
      // 2026-09-23: prompt=0 应跳过（避免除零 + 业务上不算入）
      expect(series.find((s) => s.date === '2026-09-23')).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it('全 prompt=0 的日期被跳过（防除零）', () => {
    const ctx = setupSqliteRepo();
    try {
      insertUsage(ctx.repo, {
        sessionId: null,
        runId: null,
        at: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
        providerId: 'mock',
        modelId: 'mock',
        role: 'classifier',
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
      });
      const series = ctx.repo.cacheHitSeries({
        from: '2026-09-23T00:00:00.000Z' as IsoTimestamp,
        to: '2026-09-24T00:00:00.000Z' as IsoTimestamp,
      });
      expect(series).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });
});

// ─── 4. §Cache-diag / P1：逐次请求的缓存命中明细 ──────────────────────────
//   用途：会话级 Σcached/Σprompt 看不出「哪一轮断链」，
//   逐次明细能直接定位冷启动（第 1 次）与断链发生的位置。
describe('UsageRepository — sessionCacheHitByRequest (§Cache-diag / P1 逐次明细)', () => {
  function seedSession(ctx: { db: ReturnType<typeof openDb> }, id: string): void {
    // usage_record.session_id 有 FK → 先建 session 行
    ctx.db.exec(
      `INSERT INTO session (id, workspace_root, project_key, profile_id, status, budget_json, totals_json, created_at, updated_at)
       VALUES ('${id}', '/tmp', 'p', 'default', 'idle', '{}', '{}', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
    );
  }

  it('按时间升序返回每次请求的覆盖率 / 断链标记 + 冷启动标记', () => {
    const ctx = setupSqliteRepo();
    try {
      const sid = 'sess_cache';
      seedSession(ctx, sid);
      ctx.repo.record({
        sessionId: sid,
        runId: 'run_1',
        at: '2026-10-01T10:00:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4o',
        role: 'executor',
        promptTokens: 12_000,
        completionTokens: 100,
        cachedTokens: 0,
        cacheableTokens: 2_000,
        costUsd: 0,
        status: 'ok',
      });
      ctx.repo.record({
        sessionId: sid,
        runId: 'run_2',
        at: '2026-10-01T10:00:05.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4o',
        role: 'executor',
        promptTokens: 13_000,
        completionTokens: 100,
        cachedTokens: 2_000,
        cacheableTokens: 2_000,
        costUsd: 0,
        status: 'ok',
      });
      const rows = ctx.repo.sessionCacheHitByRequest(sid);
      expect(rows).toHaveLength(2);
      // 第 1 次 = 冷启动（没有上一条 → 不构成断链）
      expect(rows[0]?.seq).toBe(1);
      expect(rows[0]?.isColdStart).toBe(true);
      expect(rows[0]?.coverageRatio).toBe(0);
      expect(rows[0]?.prevPromptTokens).toBeNull();
      expect(rows[0]?.isChainBreak).toBe(false);
      // 第 2 次：覆盖率 = cached/prompt；命中量 2000 < 上一条 prompt 12000 的 20% → 断链
      expect(rows[1]?.seq).toBe(2);
      expect(rows[1]?.isColdStart).toBe(false);
      expect(rows[1]?.coverageRatio).toBeCloseTo(2_000 / 13_000, 6);
      expect(rows[1]?.prevPromptTokens).toBe(12_000);
      expect(rows[1]?.isChainBreak).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('命中量接近上一条 prompt → 不是断链', () => {
    const ctx = setupSqliteRepo();
    try {
      const sid = 'sess_chain';
      seedSession(ctx, sid);
      ctx.repo.record({
        sessionId: sid,
        runId: 'run_1',
        at: '2026-10-01T10:00:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4o',
        role: 'executor',
        promptTokens: 12_000,
        completionTokens: 100,
        cachedTokens: 0,
        cacheableTokens: 2_000,
        costUsd: 0,
        status: 'ok',
      });
      ctx.repo.record({
        sessionId: sid,
        runId: 'run_2',
        at: '2026-10-01T10:00:05.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4o',
        role: 'executor',
        promptTokens: 13_000,
        completionTokens: 100,
        cachedTokens: 12_000,
        cacheableTokens: 2_000,
        costUsd: 0,
        status: 'ok',
      });
      const rows = ctx.repo.sessionCacheHitByRequest(sid);
      expect(rows).toHaveLength(2);
      // 命中 12000 ≥ 12000 × 20% → 链没断
      expect(rows[1]?.prevPromptTokens).toBe(12_000);
      expect(rows[1]?.isChainBreak).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it('cacheable_tokens=0（未知）→ 仍能算覆盖率；首条不算断链', () => {
    const ctx = setupSqliteRepo();
    try {
      const sid = 'sess_unknown';
      seedSession(ctx, sid);
      ctx.repo.record({
        sessionId: sid,
        runId: 'run_1',
        at: '2026-10-01T10:00:00.000Z' as IsoTimestamp,
        providerId: 'openai',
        modelId: 'gpt-4o',
        role: 'executor',
        promptTokens: 100,
        completionTokens: 10,
        cachedTokens: 30,
        costUsd: 0,
        status: 'ok',
      });
      const rows = ctx.repo.sessionCacheHitByRequest(sid);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.cacheableTokens).toBe(0);
      expect(rows[0]?.prevPromptTokens).toBeNull();
      expect(rows[0]?.isChainBreak).toBe(false);
      expect(rows[0]?.coverageRatio).toBeCloseTo(0.3, 6);
    } finally {
      ctx.cleanup();
    }
  });

  it('无记录 → 空数组（合法空态）', () => {
    const ctx = setupSqliteRepo();
    try {
      expect(ctx.repo.sessionCacheHitByRequest('sess_none')).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });
});
