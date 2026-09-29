// SPEC §12.1 / §16.2 / §19 M5-19 — UsageRepository 单测
//   覆盖：
//     1) record：写入 usage_record（占位 + 返回值）
//     2) UTC 窗口 helpers（不依赖 SQL）
//   注：aggregate / dailyCost / monthlyCost 的 SQL 执行需要真 SQLite，
//   端到端行为通过 kernel/cost/global-cost-cap.test.ts 的 InMemoryUsageRepo 覆盖。

import type { IsoTimestamp } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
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
