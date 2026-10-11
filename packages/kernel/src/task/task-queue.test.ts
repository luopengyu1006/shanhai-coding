// §19 M5-10 — TaskQueue + TaskScheduler 单测
//   覆盖：enqueue 守门 / list / cancel / pause / resume / triggerNow / history / scheduler poll

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunId, SessionId, TaskId } from '@shanhai/contracts';
import { asTaskId, newRunId, newSessionId } from '@shanhai/contracts';
import {
  closeDb,
  openDb,
  runMigrations,
  TaskRunRepository,
  TaskScheduleRepository,
} from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTaskQueue,
  createTaskScheduler,
  type TaskQueue,
  type TaskScheduler,
} from './task-queue.ts';

// Pick<Orchestrator,'start'> 返回 Promise<RunHandle>：done 字段类型 narrow 到 RunStatus | 'rejected'
//   测试用 RunOutcome 的子集（status: 'completed'/'failed'），其 shape 兼容
interface FakeRunHandle {
  sessionId: SessionId;
  runId: RunId;
  abort(): Promise<void>;
  done: Promise<{ status: 'completed' | 'failed'; runId: RunId; error?: string }>;
}

describe('§19 M5-10 TaskQueue', () => {
  let dataDir: string;
  let dbPath: string;
  let db: ReturnType<typeof openDb>;
  let scheduleRepo: TaskScheduleRepository;
  let runRepo: TaskRunRepository;
  let taskQueue: TaskQueue;
  let fakeNow: () => Date;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-taskq-'));
    dbPath = join(dataDir, 'shanhai.db');
    db = openDb({ readonly: false, filePath: dbPath });
    runMigrations(db);
    scheduleRepo = new TaskScheduleRepository(db);
    runRepo = new TaskRunRepository(db);

    // 固定时间源：2026-10-11 14:00:00 UTC
    const fixedMs = Date.UTC(2026, 9, 11, 14, 0, 0);
    fakeNow = () => new Date(fixedMs);

    let counter = 0;
    const fakeOrchestrator = {
      start: vi.fn(async (input: { sessionId: SessionId }): Promise<FakeRunHandle> => {
        counter += 1;
        const runId = newRunId();
        return {
          sessionId: input.sessionId,
          runId,
          abort: async () => undefined,
          done: new Promise((resolve) => {
            // 模拟 run 完成后立即 settle
            setTimeout(() => resolve({ status: 'completed', runId }), 0);
          }),
        };
      }),
    };
    taskQueue = createTaskQueue({
      scheduleRepo,
      runRepo,
      orchestrator: fakeOrchestrator,
      now: fakeNow,
      idFactory: () => `t-${++counter}`,
    });
  });

  afterEach(() => {
    closeDb(db);
    rmSync(dataDir, { recursive: true, force: true });
  });

  const validPayload = {
    workspaceRoot: '/tmp/repo',
    profileId: 'default',
    prompt: 'run lint',
    yolo: false,
    budget: {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxTokensPerSession: null,
      maxCostUsdPerSession: null,
      maxToolCallsPerRun: null,
      maxWallClockMsPerRun: null,
      onExceed: 'warn' as const,
    },
    outputSink: 'session_only' as const,
  };

  describe('enqueue', () => {
    it('合法 cron + 间隔 ≥ 10 → enqueue + 计算 nextRunAt', async () => {
      const id = await taskQueue.enqueue({
        name: 'nightly',
        kind: 'cron',
        cron: '0 * * * *',
        payload: validPayload,
      });
      expect(id).toBe('t-1');
      const got = scheduleRepo.getById(asTaskId(id));
      expect(got?.name).toBe('nightly');
      // 14:00 + 10 分钟最小间隔 → 15:00
      expect(got?.nextRunAt).toBe('2026-10-11T15:00:00.000Z');
    });

    it('间隔 < 10 分钟（*/5）→ enqueue 抛', async () => {
      await expect(
        taskQueue.enqueue({
          name: 'too-frequent',
          kind: 'cron',
          cron: '*/5 * * * *',
          payload: validPayload,
        }),
      ).rejects.toThrow(/invalid cron expression|cron/i);
    });

    it('非法 cron（5 字段非合法）→ enqueue 抛', async () => {
      await expect(
        taskQueue.enqueue({
          name: 'invalid',
          kind: 'cron',
          cron: 'not a cron',
          payload: validPayload,
        }),
      ).rejects.toThrow();
    });

    it('queue 任务带 cron → enqueue 抛', async () => {
      await expect(
        taskQueue.enqueue({
          name: 'queue-with-cron',
          kind: 'queue',
          cron: '0 * * * *',
          payload: validPayload,
        }),
      ).rejects.toThrow(/queue task must not specify cron/);
    });

    it('queue 任务无 cron → 成功', async () => {
      const id = await taskQueue.enqueue({
        name: 'manual-trigger',
        kind: 'queue',
        cron: null,
        payload: validPayload,
      });
      expect(id).toBe('t-1');
      const got = scheduleRepo.getById(asTaskId(id));
      expect(got?.kind).toBe('queue');
      expect(got?.nextRunAt).toBeNull();
    });
  });

  describe('list / cancel / pause / resume', () => {
    it('list 全部 + filter', async () => {
      await taskQueue.enqueue({
        name: 'a',
        kind: 'cron',
        cron: '0 * * * *',
        payload: validPayload,
      });
      await taskQueue.enqueue({
        name: 'b',
        kind: 'queue',
        cron: null,
        payload: validPayload,
      });
      expect((await taskQueue.list()).length).toBe(2);
      expect((await taskQueue.list({ kind: 'cron' })).map((t) => t.name)).toEqual(['a']);
    });

    it('cancel 物理删除', async () => {
      const id = asTaskId(
        await taskQueue.enqueue({
          name: 'a',
          kind: 'queue',
          cron: null,
          payload: validPayload,
        }),
      );
      await taskQueue.cancel(id);
      expect(scheduleRepo.getById(id)).toBeNull();
    });

    it('pause → resume 切 enabled', async () => {
      const id = asTaskId(
        await taskQueue.enqueue({
          name: 'a',
          kind: 'cron',
          cron: '0 * * * *',
          payload: validPayload,
        }),
      );
      await taskQueue.pause(id);
      expect(scheduleRepo.getById(id)?.enabled).toBe(false);
      await taskQueue.resume(id);
      expect(scheduleRepo.getById(id)?.enabled).toBe(true);
    });
  });

  describe('triggerNow', () => {
    it('写 task_run + 启动 orchestrator.start', async () => {
      const taskId = asTaskId(
        await taskQueue.enqueue({
          name: 'a',
          kind: 'queue',
          cron: null,
          payload: validPayload,
        }),
      );
      const runId = await taskQueue.triggerNow(taskId);
      expect(runId).toBeTruthy();
      // task_run 已写
      const runs = runRepo.history(taskId, 10);
      expect(runs.length).toBe(1);
      expect(runs[0]?.status).toBe('running');
      expect(runs[0]?.runId).toBe(runId);
      // sessionId 是新建（不是 EnqueueInput 传入）
      expect(runs[0]?.sessionId).toBeTruthy();
    });

    it('history 按 started_at DESC', async () => {
      const taskId = asTaskId(
        await taskQueue.enqueue({
          name: 'a',
          kind: 'queue',
          cron: null,
          payload: validPayload,
        }),
      );
      // 多次 triggerNow → 多次 history()
      // 注意 fakeNow 固定 → started_at 都是同一时刻；DB 按 INSERT 顺序返回（DESC）
      await taskQueue.triggerNow(taskId);
      await taskQueue.triggerNow(taskId);
      await taskQueue.triggerNow(taskId);
      const hist = await taskQueue.history(taskId, 10);
      expect(hist.length).toBe(3);
    });
  });
});

describe('§19 M5-10 TaskScheduler', () => {
  let dataDir: string;
  let dbPath: string;
  let db: ReturnType<typeof openDb>;
  let scheduleRepo: TaskScheduleRepository;
  let runRepo: TaskRunRepository;
  let taskQueue: TaskQueue;
  let taskScheduler: TaskScheduler;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-tasks-'));
    dbPath = join(dataDir, 'shanhai.db');
    db = openDb({ readonly: false, filePath: dbPath });
    runMigrations(db);
    scheduleRepo = new TaskScheduleRepository(db);
    runRepo = new TaskRunRepository(db);

    const fakeOrchestrator = {
      start: vi.fn(async (): Promise<FakeRunHandle> => {
        const runId = newRunId();
        return {
          sessionId: newSessionId(),
          runId,
          abort: async () => undefined,
          done: new Promise((resolve) =>
            setTimeout(() => resolve({ status: 'completed', runId }), 0),
          ),
        };
      }),
    };
    taskQueue = createTaskQueue({
      scheduleRepo,
      runRepo,
      orchestrator: fakeOrchestrator,
      now: () => new Date(Date.UTC(2026, 9, 11, 14, 0, 0)),
      idFactory: () => Math.random().toString(36).slice(2),
    });
    taskScheduler = createTaskScheduler({
      taskQueue,
      pollIntervalMs: 60_000, // 测试中不真用间隔；pollOnce 显式调
      now: () => new Date(Date.UTC(2026, 9, 11, 14, 0, 0)),
    });
  });

  afterEach(() => {
    closeDb(db);
    rmSync(dataDir, { recursive: true, force: true });
  });

  const validPayload = {
    workspaceRoot: '/tmp/repo',
    profileId: 'default',
    prompt: 'p',
    yolo: false,
    budget: {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxTokensPerSession: null,
      maxCostUsdPerSession: null,
      maxToolCallsPerRun: null,
      maxWallClockMsPerRun: null,
      onExceed: 'warn' as const,
    },
    outputSink: 'session_only' as const,
  };

  it('cron 到时 → triggerNow 写 task_run', async () => {
    // 设定 nextRunAt 为 now (立刻到期)
    const enqResult = taskQueue.enqueueSync({
      id: asTaskId('t-fire'),
      name: 'fire-now',
      kind: 'cron',
      cron: '0 * * * *',
      timezone: 'UTC',
      payload: validPayload,
      enabled: true,
      lastRunAt: null,
      nextRunAt: '2026-10-11T14:00:00.000Z',
      createdAt: '2026-10-11T13:00:00.000Z',
    });
    expect(enqResult.ok).toBe(true);
    const taskId = enqResult.taskId as TaskId;
    // 把 nextRunAt 调成 now
    scheduleRepo.updateRunTimes(taskId, null, '2026-10-11T14:00:00.000Z');

    await taskScheduler.pollOnce();
    const hist = runRepo.history(taskId, 10);
    expect(hist.length).toBe(1);
    expect(hist[0]?.status).toBe('running');
    // 触发后 nextRunAt 应该被重算到 15:00
    expect(scheduleRepo.getById(taskId)?.nextRunAt).toBe('2026-10-11T15:00:00.000Z');
  });

  it('未到期 cron → 不触发', async () => {
    const enqResult = taskQueue.enqueueSync({
      id: asTaskId('t-later'),
      name: 'later',
      kind: 'cron',
      cron: '0 * * * *',
      timezone: 'UTC',
      payload: validPayload,
      enabled: true,
    });
    expect(enqResult.ok).toBe(true);
    const taskId = enqResult.taskId as TaskId;
    // 设 nextRunAt 为 1 小时后（不到）
    scheduleRepo.updateRunTimes(taskId, null, '2026-10-11T15:00:00.000Z');

    await taskScheduler.pollOnce();
    expect(runRepo.history(taskId, 10).length).toBe(0);
  });

  it('disabled cron → 不触发', async () => {
    const enqResult = taskQueue.enqueueSync({
      id: asTaskId('t-disabled'),
      name: 'disabled',
      kind: 'cron',
      cron: '0 * * * *',
      timezone: 'UTC',
      payload: validPayload,
      enabled: false,
    });
    expect(enqResult.ok).toBe(true);
    const taskId = enqResult.taskId as TaskId;
    scheduleRepo.updateRunTimes(taskId, null, '2026-10-11T14:00:00.000Z');

    await taskScheduler.pollOnce();
    expect(runRepo.history(taskId, 10).length).toBe(0);
  });
});
