// SPEC §12.1 / §15.2 / §19 M5-17 / ADR-0051 — TraceRepository 测试
//
//   覆盖：
//     1) append 落表 → queryByRun 返 summary
//     2) getById 返完整 Span（含 attrs / events / tokens）
//     3) queryByTraceId 过滤
//     4) append 幂等：id 重复 INSERT OR REPLACE
//     5) queryByRun 排序：started_at ASC
//     6) §0.10 守门：attrs 超过 10 KB 拒绝 → append 返 false
//     7) §0.10 守门：events 超过 1000 拒绝 → append 返 false

import type { Span, SpanStatus } from '@shanhai/contracts';
import { asRunId, asSessionId } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbHandle } from '../db/connection.ts';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { TraceRepository } from './trace-repository.ts';

let db: DbHandle;
let repo: TraceRepository;

beforeEach(() => {
  db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  repo = new TraceRepository(db);
});

afterEach(() => {
  closeDb(db);
});

describe('TraceRepository — §12.1 / §19 M5-17', () => {
  it('append 落表 → queryByRun 返 summary', () => {
    const runId = asRunId('run-1');
    const ok = repo.append({
      id: 'sp-1',
      parentId: null,
      traceId: 'trace-A',
      name: 'llm.call',
      kind: 'llm',
      startedAt: '2026-10-12T00:00:00.000Z' as Span['startedAt'],
      durationMs: 100,
      status: 'ok' as SpanStatus,
      attrs: { model: 'gpt-4' },
      tokens: { prompt: 10, completion: 5, cached: 0 },
      costUsd: 0.0001,
      events: [],
      sessionId: asSessionId('sess-1'),
      runId,
    });
    expect(ok).toBe(true);
    const list = repo.queryByRun(runId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'sp-1',
      parentId: null,
      name: 'llm.call',
      kind: 'llm',
      status: 'ok',
      durationMs: 100,
      sessionId: 'sess-1',
      runId: 'run-1',
    });
  });

  it('getById 返完整 Span（含 attrs / events / tokens）', () => {
    repo.append({
      id: 'sp-2',
      parentId: null,
      traceId: 'trace-B',
      name: 'tool.exec',
      kind: 'tool',
      startedAt: '2026-10-12T00:01:00.000Z' as Span['startedAt'],
      durationMs: 50,
      status: 'ok' as SpanStatus,
      attrs: { toolName: 'read_file', path: '/tmp/x' },
      tokens: { prompt: 0, completion: 0, cached: 0 },
      costUsd: 0,
      events: [{ at: '2026-10-12T00:01:00.500Z' as Span['startedAt'], name: 'file_open' }],
      sessionId: null,
      runId: asRunId('run-2'),
    });
    const span = repo.getById('sp-2');
    expect(span).not.toBeNull();
    expect(span?.name).toBe('tool.exec');
    expect(span?.attrs).toEqual({ toolName: 'read_file', path: '/tmp/x' });
    expect(span?.events).toHaveLength(1);
    expect(span?.events[0]?.name).toBe('file_open');
    expect(span?.tokens).toEqual({ prompt: 0, completion: 0, cached: 0 });
  });

  it('queryByTraceId 过滤', () => {
    repo.append({
      id: 'sp-A',
      parentId: null,
      traceId: 'trace-A',
      name: 'n1',
      kind: 'internal',
      startedAt: '2026-10-12T00:00:00.000Z' as Span['startedAt'],
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: {},
      events: [],
      sessionId: null,
      runId: asRunId('r1'),
    });
    repo.append({
      id: 'sp-B',
      parentId: null,
      traceId: 'trace-B',
      name: 'n2',
      kind: 'internal',
      startedAt: '2026-10-12T00:00:01.000Z' as Span['startedAt'],
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: {},
      events: [],
      sessionId: null,
      runId: asRunId('r2'),
    });
    expect(repo.queryByTraceId('trace-A')).toHaveLength(1);
    expect(repo.queryByTraceId('trace-A')[0]?.id).toBe('sp-A');
    expect(repo.queryByTraceId('trace-B')).toHaveLength(1);
  });

  it('append 幂等：id 重复 INSERT OR REPLACE', () => {
    const base = {
      id: 'sp-dup',
      parentId: null,
      traceId: 'trace-X',
      name: 'x',
      kind: 'internal' as const,
      startedAt: '2026-10-12T00:00:00.000Z' as Span['startedAt'],
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: {},
      events: [],
      sessionId: null,
      runId: asRunId('r'),
    };
    expect(repo.append(base)).toBe(true);
    expect(repo.append({ ...base, durationMs: 999, status: 'error' as SpanStatus })).toBe(true);
    const span = repo.getById('sp-dup');
    expect(span?.durationMs).toBe(999);
    expect(span?.status).toBe('error');
  });

  it('queryByRun 排序：started_at ASC（火焰图按时间排）', () => {
    const runId = asRunId('r-order');
    const t = (s: string) => s as Span['startedAt'];
    repo.append({
      id: 's3',
      parentId: null,
      traceId: 't',
      name: 'late',
      kind: 'internal',
      startedAt: t('2026-10-12T00:00:03.000Z'),
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: {},
      events: [],
      sessionId: null,
      runId,
    });
    repo.append({
      id: 's1',
      parentId: null,
      traceId: 't',
      name: 'early',
      kind: 'internal',
      startedAt: t('2026-10-12T00:00:01.000Z'),
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: {},
      events: [],
      sessionId: null,
      runId,
    });
    repo.append({
      id: 's2',
      parentId: null,
      traceId: 't',
      name: 'mid',
      kind: 'internal',
      startedAt: t('2026-10-12T00:00:02.000Z'),
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: {},
      events: [],
      sessionId: null,
      runId,
    });
    const list = repo.queryByRun(runId);
    expect(list.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
  });

  it('§0.10 守门：attrs 超过 10 KB 拒绝 → append 返 false', () => {
    const big = 'x'.repeat(11 * 1024);
    const ok = repo.append({
      id: 'sp-big',
      parentId: null,
      traceId: 't',
      name: 'big',
      kind: 'internal',
      startedAt: '2026-10-12T00:00:00.000Z' as Span['startedAt'],
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: { k: big },
      events: [],
      sessionId: null,
      runId: asRunId('r'),
    });
    expect(ok).toBe(false);
  });

  it('§0.10 守门：events 超过 1000 拒绝 → append 返 false', () => {
    const events = Array.from({ length: 1001 }, (_, i) => ({
      at: '2026-10-12T00:00:00.000Z' as Span['startedAt'],
      name: `e${i}`,
    }));
    const ok = repo.append({
      id: 'sp-ev',
      parentId: null,
      traceId: 't',
      name: 'ev',
      kind: 'internal',
      startedAt: '2026-10-12T00:00:00.000Z' as Span['startedAt'],
      durationMs: 1,
      status: 'ok' as SpanStatus,
      attrs: {},
      events,
      sessionId: null,
      runId: asRunId('r'),
    });
    expect(ok).toBe(false);
  });
});
