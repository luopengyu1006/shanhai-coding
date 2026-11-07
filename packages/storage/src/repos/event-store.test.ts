import type { SessionEvent } from '@shanhai/contracts';
import {
  asProjectKeyId,
  asProviderId,
  asRunId,
  asSessionId,
  EMPTY_RUN_USAGE,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from './../db/connection.ts';
import { runMigrations } from './../db/migration-runner.ts';
import { EventStore } from './event-store.ts';
import { SessionRepository } from './session-repository.ts';

describe('EventStore', () => {
  function setup() {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    const store = new EventStore(db);
    const sid = asSessionId('s_test_0000000000000000000000000000');
    sessionRepo.create({
      id: sid,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
      budget: {
        maxTokensPerRun: null,
        maxCostUsdPerRun: null,
        maxTokensPerSession: null,
        maxCostUsdPerSession: null,
        maxToolCallsPerRun: null,
        maxWallClockMsPerRun: null,
        onExceed: 'warn',
      },
    });
    return { db, sid, store, sessionRepo };
  }

  it('append projects last_event_seq and status onto the session row', () => {
    const { db, sid, store, sessionRepo } = setup();
    store.append(sid, {
      type: 'session.created',
      sessionId: sid,
      workspaceRoot: '/tmp',
      profileId: 'default',
      at: '2026-09-23T10:00:00.000Z',
    });
    expect(sessionRepo.getById(sid)?.status).toBe('running');
    expect(sessionRepo.getById(sid)?.lastEventSeq).toBe(1);

    store.append(sid, {
      type: 'run.completed',
      runId: asRunId('r1'),
      status: 'completed',
      usage: EMPTY_RUN_USAGE,
      at: '2026-09-23T10:00:02.000Z',
    });
    const reloaded = sessionRepo.getById(sid);
    expect(reloaded?.status).toBe('idle');
    expect(reloaded?.lastEventSeq).toBe(2);
    closeDb(db);
  });

  it('append assigns monotonically increasing seqs and lastSeq matches', () => {
    const { db, sid, store } = setup();
    const runId = asRunId('r1');
    const ev1: SessionEvent = {
      type: 'run.started',
      runId,
      sessionId: sid,
      trigger: 'user',
      at: '2026-09-23T10:00:00.000Z',
    };
    const ev2: SessionEvent = {
      type: 'run.completed',
      runId,
      status: 'completed',
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        llmCalls: 0,
        toolCalls: 0,
        durationMs: 0,
        byRole: {
          planner: { tokens: 0, costUsd: 0, calls: 0 },
          executor: { tokens: 0, costUsd: 0, calls: 0 },
          compactor: { tokens: 0, costUsd: 0, calls: 0 },
          classifier: { tokens: 0, costUsd: 0, calls: 0 },
          embedder: { tokens: 0, costUsd: 0, calls: 0 },
          vision: { tokens: 0, costUsd: 0, calls: 0 },
          fallback: { tokens: 0, costUsd: 0, calls: 0 },
        },
      },
      at: '2026-09-23T10:00:01.000Z',
    };
    const s1 = store.append(sid, ev1);
    const s2 = store.append(sid, ev2);
    expect(s2).toBe(s1 + 1);
    expect(store.lastSeq(sid)).toBe(s2);

    const all = store.read(sid);
    expect(all.length).toBe(2);
    expect(all[0]?.type).toBe('run.started');
    expect(all[1]?.type).toBe('run.completed');
    closeDb(db);
  });

  it('fold is idempotent and reflects event stream', () => {
    const { db, sid, store } = setup();
    const runId = asRunId('r2');
    store.append(sid, {
      type: 'run.started',
      runId,
      sessionId: sid,
      trigger: 'user',
      at: '2026-09-23T10:00:00.000Z',
    });
    store.append(sid, {
      type: 'permission.requested',
      requestId: 'p1',
      toolCallId: 'tc1' as never,
      tier: 'write',
      detail: { toolName: 'write_file', tier: 'write', argsSummary: '' },
      at: '2026-09-23T10:00:00.500Z',
    });
    const state1 = store.fold(sid);
    const state2 = store.fold(sid);
    expect(state1).toEqual(state2);
    expect(state1.status).toBe('awaiting_permission');

    store.append(sid, {
      type: 'permission.decided',
      requestId: 'p1',
      decision: { effect: 'allow', scope: 'once', remembered: false },
      scope: 'once',
      at: '2026-09-23T10:00:01.000Z',
    });
    const state3 = store.fold(sid);
    expect(state3.status).toBe('running');
    closeDb(db);
  });

  it('readEventsForSession 的 fromSeq 是排他边界（只返回 seq > fromSeq）', () => {
    const { db, sid, store } = setup();
    for (let i = 1; i <= 3; i += 1) {
      store.append(sid, {
        type: 'run.started',
        runId: asRunId(`r${i}`),
        sessionId: sid,
        trigger: 'user',
        at: '2026-09-23T10:00:00.000Z',
      });
    }
    // 传「已见过的最大 seq」，边界事件（seq===fromSeq）不得再返回，
    // 否则 renderer catch-up 会把 message.appended(user) 追加成两条。
    const page = store.readEventsForSession(sid, { fromSeq: 1 });
    expect(page.map((r) => r.seq)).toEqual([2, 3]);
    expect(store.readEventsForSession(sid, { fromSeq: 0 }).map((r) => r.seq)).toEqual([1, 2, 3]);
    closeDb(db);
  });

  it('truncateAfter removes events strictly greater than seq', () => {
    const { db, sid, store } = setup();
    store.append(sid, {
      type: 'session.created',
      sessionId: sid,
      workspaceRoot: '/tmp',
      profileId: 'default',
      at: '2026-09-23T10:00:00.000Z',
    });
    store.append(sid, {
      type: 'session.created',
      sessionId: sid,
      workspaceRoot: '/tmp',
      profileId: 'default',
      at: '2026-09-23T10:00:00.000Z',
    });
    store.append(sid, {
      type: 'session.created',
      sessionId: sid,
      workspaceRoot: '/tmp',
      profileId: 'default',
      at: '2026-09-23T10:00:00.000Z',
    });
    expect(store.lastSeq(sid)).toBe(3);
    store.truncateAfter(sid, 2);
    expect(store.lastSeq(sid)).toBe(2);
    closeDb(db);
  });

  it('listRecentEvents：按 type 过滤 + 时间倒序 + 反序列化 payload', () => {
    const { db, sid, store } = setup();
    store.append(sid, {
      type: 'permission.requested',
      requestId: 'r1',
      toolCallId: 'tc1' as never,
      tier: 'write',
      detail: { toolName: 'write_file', tier: 'write', args: { path: 'a.ts' } },
      at: '2026-09-23T10:00:00.000Z',
    });
    store.append(sid, {
      type: 'permission.decided',
      requestId: 'r1',
      decision: { effect: 'allow', scope: 'session', remembered: true },
      scope: 'session',
      at: '2026-09-23T10:00:01.000Z',
    });
    const rows = store.listRecentEvents({
      types: ['permission.requested', 'permission.decided'],
      limit: 10,
    });
    expect(rows.map((r) => r.type)).toEqual(['permission.decided', 'permission.requested']);
    expect(rows[0]?.sessionId).toBe(sid);
    expect(rows[0]?.payload).toMatchObject({ requestId: 'r1' });
    expect(store.listRecentEvents({ types: [] })).toEqual([]);
    closeDb(db);
  });
});
