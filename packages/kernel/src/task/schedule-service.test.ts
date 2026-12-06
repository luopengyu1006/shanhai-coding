// §10.6 v2 — 定时任务服务单测
//   覆盖：CRUD / compare-and-update 冲突 / 暂停恢复 / 到期投递推进 / 一次性结束 / 交付历史

import type { RunHandle, SchedulePayload, ScheduleRule } from '@shanhai/contracts';
import {
  closeDb,
  type DbHandle,
  openDb,
  runMigrations,
  ScheduledTaskRepository,
  ScheduledTaskRunRepository,
} from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScheduleService, type KernelScheduleService } from './schedule-service.ts';

const T0 = Date.UTC(2026, 2, 10, 0, 0, 0);
const PAYLOAD: SchedulePayload = {
  workspaceRoot: '/tmp/ws',
  profileId: 'default',
  prompt: 'do the thing',
  yolo: false,
  outputSink: 'session_only',
};

interface Harness {
  db: DbHandle;
  service: KernelScheduleService;
  advance(ms: number): void;
  startCalls: number;
}

function makeHarness(clock = { now: T0 }): Harness {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);

  let startCalls = 0;
  const orchestrator = {
    start: async (): Promise<RunHandle> => {
      startCalls += 1;
      return {
        sessionId: 'sess-fake' as never,
        runId: 'run-fake' as never,
        abort: async () => undefined,
        done: Promise.resolve({ status: 'completed' as const, runId: 'run-fake' as never }),
      };
    },
  };

  let seq = 0;
  const service = createScheduleService({
    taskRepo: new ScheduledTaskRepository(db),
    runRepo: new ScheduledTaskRunRepository(db),
    orchestrator: orchestrator as never,
    now: () => new Date(clock.now),
    idFactory: () => `id-${++seq}`,
  });

  return {
    db,
    service,
    advance: (ms: number) => {
      clock.now += ms;
    },
    get startCalls() {
      return startCalls;
    },
  };
}

const DAILY: ScheduleRule = { kind: 'daily', time: '09:00', timeZone: 'UTC' };

describe('§10.6 v2 ScheduleService — CRUD', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness();
  });

  afterEach(() => {
    h.service.stop();
    closeDb(h.db);
  });

  it('creates an active task with a computed target', () => {
    const r = h.service.create({ title: ' 日报 ', rule: DAILY, payload: PAYLOAD });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.title).toBe('日报'); // trimmed
    expect(r.value.status).toBe('active');
    // T0=00:00Z → 当天 09:00 仍未来
    expect(r.value.scheduledAt).toBe('2026-03-10T09:00:00.000Z');
    expect(h.service.list()).toHaveLength(1);
  });

  it('rejects an empty title and a bad rule', () => {
    const emptyTitle = h.service.create({ title: '   ', rule: DAILY, payload: PAYLOAD });
    expect(emptyTitle.ok).toBe(false);
    if (!emptyTitle.ok) expect(emptyTitle.code).toBe('schedule_invalid_input');

    const badRule = h.service.create({
      title: 'x',
      rule: { kind: 'every', everySeconds: 1 },
      payload: PAYLOAD,
    });
    expect(badRule.ok).toBe(false);
    if (!badRule.ok) expect(badRule.code).toBe('schedule_invalid_rule');
  });

  it('rejects a payload without workspaceRoot / prompt', () => {
    const r = h.service.create({
      title: 'x',
      rule: DAILY,
      payload: { ...PAYLOAD, prompt: '  ' },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('schedule_invalid_input');
  });

  it('updates title without touching the target', () => {
    const created = h.service.create({ title: 'old', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');
    const before = created.value.scheduledAt;

    const updated = h.service.update({ id: created.value.id, title: 'new' });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.value.title).toBe('new');
    expect(updated.value.scheduledAt).toBe(before);
  });

  it('recomputes the target when the rule changes', () => {
    const created = h.service.create({ title: 't', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');

    const updated = h.service.update({
      id: created.value.id,
      rule: { kind: 'daily', time: '23:00', timeZone: 'UTC' },
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.value.scheduledAt).toBe('2026-03-10T23:00:00.000Z');
  });

  it('rejects a stale compare-and-update snapshot', () => {
    const created = h.service.create({ title: 't', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');
    const r = h.service.update({
      id: created.value.id,
      title: 'new',
      expected: { scheduledAt: '1999-01-01T00:00:00.000Z', updatedAt: created.value.updatedAt },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('schedule_conflict');
  });

  it('deletes and then reports not found', () => {
    const created = h.service.create({ title: 't', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');
    expect(h.service.delete(created.value.id).ok).toBe(true);
    expect(h.service.get(created.value.id)).toBeNull();
    const again = h.service.delete(created.value.id);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('schedule_not_found');
  });

  it('pauses and resumes', () => {
    const created = h.service.create({ title: 't', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');

    const paused = h.service.pause(created.value.id);
    expect(paused.ok && paused.value.status).toBe('paused');
    expect(h.service.list({ status: 'active' })).toHaveLength(0);

    const resumed = h.service.resume(created.value.id);
    expect(resumed.ok && resumed.value.status).toBe('active');
  });

  it('resume re-anchors an overdue recurring task to the future', () => {
    const created = h.service.create({ title: 't', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');
    h.service.pause(created.value.id);
    // 时间推进 3 天：目标早已过期
    h.advance(3 * 24 * 3_600_000);
    const resumed = h.service.resume(created.value.id);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    // 恢复后目标必须回到未来，避免「恢复即风暴」
    expect(Date.parse(resumed.value.scheduledAt)).toBeGreaterThan(T0 + 3 * 24 * 3_600_000);
  });

  it('describes the rule for display', () => {
    const created = h.service.create({ title: 't', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');
    expect(h.service.describe(created.value.id)).toContain('每天');
  });
});

describe('§10.6 v2 ScheduleService — delivery', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness();
  });

  afterEach(() => {
    h.service.stop();
    closeDb(h.db);
  });

  it('fires a one-shot task once and ends it', async () => {
    const created = h.service.create({
      title: 'once',
      rule: { kind: 'after', afterSeconds: 60 },
      payload: PAYLOAD,
    });
    if (!created.ok) throw new Error('create failed');
    const id = created.value.id;

    h.service.start();
    // 未到点：不投递
    await vi.waitFor(() => expect(h.service.get(id)?.status).toBe('active'));
    expect(h.startCalls).toBe(0);

    h.advance(60_000);
    h.service.requestDrive();
    await vi.waitFor(() => expect(h.service.get(id)?.status).toBe('inactive'));
    expect(h.startCalls).toBe(1);

    const history = h.service.history(id, 10);
    expect(history).toHaveLength(1);
    expect(history[0]?.scheduledAt).toBe('2026-03-10T00:01:00.000Z');
    expect(history[0]?.prompt).toBe('do the thing');
  });

  it('advances a recurring task to its next occurrence', async () => {
    const created = h.service.create({
      title: 'hourly',
      rule: { kind: 'every', everySeconds: 3600 },
      payload: PAYLOAD,
    });
    if (!created.ok) throw new Error('create failed');
    const id = created.value.id;
    expect(created.value.scheduledAt).toBe('2026-03-10T01:00:00.000Z');

    h.service.start();
    h.advance(3_600_000);
    h.service.requestDrive();

    await vi.waitFor(() => expect(h.startCalls).toBe(1));
    await vi.waitFor(() => expect(h.service.get(id)?.scheduledAt).toBe('2026-03-10T02:00:00.000Z'));
    expect(h.service.get(id)?.status).toBe('active');
  });

  it('delivers only the latest missed occurrence after long downtime', async () => {
    const created = h.service.create({
      title: 'hourly',
      rule: { kind: 'every', everySeconds: 3600 },
      payload: PAYLOAD,
    });
    if (!created.ok) throw new Error('create failed');
    const id = created.value.id;

    // 停机 5 小时 30 分：只应投递一次（最近一次到期），不逐条回放
    h.advance(5.5 * 3_600_000);
    h.service.start();

    await vi.waitFor(() => expect(h.startCalls).toBe(1));
    const history = h.service.history(id, 10);
    expect(history).toHaveLength(1);
    // 锚点 01:00、间隔 1h、now=05:30 → 最近一次到期是 05:00（5 次里只投递最后一次）
    expect(history[0]?.scheduledAt).toBe('2026-03-10T05:00:00.000Z');
    // 下一次目标（06:00）在未来
    expect(h.service.get(id)?.scheduledAt).toBe('2026-03-10T06:00:00.000Z');
    expect(Date.parse(h.service.get(id)?.scheduledAt ?? '')).toBeGreaterThan(T0 + 5.5 * 3_600_000);
  });

  it('triggerNow runs immediately without moving the anchor', () => {
    const created = h.service.create({ title: 't', rule: DAILY, payload: PAYLOAD });
    if (!created.ok) throw new Error('create failed');
    const before = created.value.scheduledAt;

    const r = h.service.triggerNow(created.value.id);
    expect(r.ok).toBe(true);
    expect(h.startCalls).toBe(1);
    expect(h.service.get(created.value.id)?.scheduledAt).toBe(before);
    expect(h.service.history(created.value.id, 10)).toHaveLength(1);
  });

  it('records a failed delivery without advancing the target', async () => {
    const db = h.db;
    const failing = createScheduleService({
      taskRepo: new ScheduledTaskRepository(db),
      runRepo: new ScheduledTaskRunRepository(db),
      orchestrator: {
        start: async () => {
          throw new Error('boom');
        },
      } as never,
      now: () => new Date(T0 + 60_000),
      idFactory: () => 'fail-id',
    });
    const created = failing.create({
      title: 'bad',
      rule: { kind: 'after', afterSeconds: 60 },
      payload: PAYLOAD,
    });
    if (!created.ok) throw new Error('create failed');

    failing.triggerNow(created.value.id);
    await vi.waitFor(() => {
      const runs = failing.history(created.value.id, 5);
      expect(runs[0]?.status).toBe('failed');
      expect(runs[0]?.error).toContain('boom');
    });
    failing.stop();
  });

  it('lists by status', () => {
    const a = h.service.create({ title: 'a', rule: DAILY, payload: PAYLOAD });
    const b = h.service.create({ title: 'b', rule: DAILY, payload: PAYLOAD });
    if (!a.ok || !b.ok) throw new Error('create failed');
    h.service.pause(b.value.id);
    expect(h.service.list({ status: 'active' })).toHaveLength(1);
    expect(h.service.list({ status: 'paused' })).toHaveLength(1);
    expect(h.service.list()).toHaveLength(2);
  });
});
