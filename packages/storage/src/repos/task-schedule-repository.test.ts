// §19 M5-10 / §10.6 — TaskScheduleRepository + TaskRunRepository 单测
//   SQLite 真连接；task_schedule + task_run 表 已在 migration 001_init 创建。
//   §0.5 DoD：纯 SQLite in-memory；CRUD + list filter + cascade delete all pass。

import { asTaskId, asTaskRunId, EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  closeDb,
  openDb,
  runMigrations,
  TaskRunRepository,
  TaskScheduleRepository,
} from '../index.ts';

describe('§19 M5-10 TaskScheduleRepository + TaskRunRepository', () => {
  let db: ReturnType<typeof openDb>;
  let scheduleRepo: TaskScheduleRepository;
  let runRepo: TaskRunRepository;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    scheduleRepo = new TaskScheduleRepository(db);
    runRepo = new TaskRunRepository(db);
  });

  afterEach(() => {
    closeDb(db);
  });

  describe('TaskScheduleRepository CRUD', () => {
    it('create + getById roundtrip', () => {
      const id = asTaskId('task-001');
      const r = scheduleRepo.create({
        id,
        name: 'nightly lint',
        kind: 'cron',
        cron: '0 0 * * *',
        timezone: 'UTC',
        payload: {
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
            onExceed: 'warn',
          },
          outputSink: 'session_only',
        },
        enabled: true,
        nextRunAt: '2026-10-12T00:00:00.000Z',
        createdAt: '2026-10-11T14:00:00.000Z',
      });
      expect(r.ok).toBe(true);

      const got = scheduleRepo.getById(id);
      expect(got).not.toBeNull();
      expect(got?.id).toBe(id);
      expect(got?.name).toBe('nightly lint');
      expect(got?.kind).toBe('cron');
      expect(got?.cron).toBe('0 0 * * *');
      expect(got?.timezone).toBe('UTC');
      expect(got?.enabled).toBe(true);
      expect(got?.payload.prompt).toBe('run lint');
      expect(got?.payload.yolo).toBe(false);
    });

    it('list / listEnabled 过滤', () => {
      const baseInput = {
        kind: 'cron' as const,
        cron: '0 0 * * *',
        timezone: 'UTC',
        payload: {
          workspaceRoot: '/x',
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
        },
        enabled: true,
        nextRunAt: null,
        createdAt: '2026-10-11T14:00:00.000Z',
      };
      scheduleRepo.create({ ...baseInput, id: asTaskId('t-a'), name: 'a' });
      scheduleRepo.create({ ...baseInput, id: asTaskId('t-b'), name: 'b' });
      scheduleRepo.create({
        ...baseInput,
        id: asTaskId('t-c'),
        name: 'c',
        enabled: false,
      });
      scheduleRepo.create({
        ...baseInput,
        id: asTaskId('t-d'),
        name: 'd',
        kind: 'queue',
        cron: null,
      });

      expect(
        scheduleRepo
          .list()
          .map((r) => r.id)
          .sort(),
      ).toEqual(['t-a', 't-b', 't-c', 't-d']);
      expect(
        scheduleRepo
          .list({ kind: 'cron' })
          .map((r) => r.id)
          .sort(),
      ).toEqual(['t-a', 't-b', 't-c']);
      expect(
        scheduleRepo
          .listEnabledCron()
          .map((r) => r.id)
          .sort(),
      ).toEqual(['t-a', 't-b']);
      expect(scheduleRepo.list({ enabled: false }).map((r) => r.id)).toEqual(['t-c']);
    });

    it('setEnabled + updateRunTimes + delete', () => {
      const id = asTaskId('t-mut');
      scheduleRepo.create({
        id,
        name: 'mut',
        kind: 'cron',
        cron: '0 0 * * *',
        timezone: 'UTC',
        payload: {
          workspaceRoot: '/x',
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
            onExceed: 'warn',
          },
          outputSink: 'session_only',
        },
        enabled: true,
        nextRunAt: null,
        createdAt: '2026-10-11T14:00:00.000Z',
      });
      expect(scheduleRepo.setEnabled(id, false).ok).toBe(true);
      expect(scheduleRepo.getById(id)?.enabled).toBe(false);

      expect(
        scheduleRepo.updateRunTimes(id, '2026-10-11T14:01:00.000Z', '2026-10-12T00:00:00.000Z').ok,
      ).toBe(true);
      const got = scheduleRepo.getById(id);
      expect(got?.lastRunAt).toBe('2026-10-11T14:01:00.000Z');
      expect(got?.nextRunAt).toBe('2026-10-12T00:00:00.000Z');

      expect(scheduleRepo.delete(id).ok).toBe(true);
      expect(scheduleRepo.getById(id)).toBeNull();
    });
  });

  describe('TaskRunRepository CRUD', () => {
    it('create + finish roundtrip', () => {
      const taskId = asTaskId('t-run');
      scheduleRepo.create({
        id: taskId,
        name: 't-run',
        kind: 'queue',
        cron: null,
        timezone: 'UTC',
        payload: {
          workspaceRoot: '/x',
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
            onExceed: 'warn',
          },
          outputSink: 'session_only',
        },
        enabled: true,
        nextRunAt: null,
        createdAt: '2026-10-11T14:00:00.000Z',
      });
      const runId = asTaskRunId('tr-1');
      const r = runRepo.create({
        id: runId,
        taskId,
        runId: null,
        sessionId: null,
        startedAt: '2026-10-11T14:00:00.000Z',
        status: 'running',
      });
      expect(r.ok).toBe(true);

      expect(
        runRepo.finish(runId, '2026-10-11T14:01:00.000Z', 'completed', null, EMPTY_RUN_USAGE).ok,
      ).toBe(true);

      const got = runRepo.getById(runId);
      expect(got?.finishedAt).toBe('2026-10-11T14:01:00.000Z');
      expect(got?.status).toBe('completed');
      expect(got?.error).toBeNull();
    });

    it('history 按 started_at DESC', () => {
      const taskId = asTaskId('t-hist');
      scheduleRepo.create({
        id: taskId,
        name: 't-hist',
        kind: 'queue',
        cron: null,
        timezone: 'UTC',
        payload: {
          workspaceRoot: '/x',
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
            onExceed: 'warn',
          },
          outputSink: 'session_only',
        },
        enabled: true,
        nextRunAt: null,
        createdAt: '2026-10-11T14:00:00.000Z',
      });
      for (let i = 0; i < 3; i += 1) {
        const r = runRepo.create({
          id: asTaskRunId(`tr-${i}`),
          taskId,
          runId: null,
          sessionId: null,
          startedAt: `2026-10-11T14:0${i}:00.000Z`,
          status: 'completed',
        });
        expect(r.ok).toBe(true);
      }
      const hist = runRepo.history(taskId, 10);
      expect(hist.length).toBe(3);
      // DESC: tr-2, tr-1, tr-0
      expect(hist.map((r) => r.startedAt)).toEqual([
        '2026-10-11T14:02:00.000Z',
        '2026-10-11T14:01:00.000Z',
        '2026-10-11T14:00:00.000Z',
      ]);
    });

    it('cascade delete（task_schedule 删 → task_run 删）', () => {
      const taskId = asTaskId('t-casc');
      scheduleRepo.create({
        id: taskId,
        name: 't-casc',
        kind: 'queue',
        cron: null,
        timezone: 'UTC',
        payload: {
          workspaceRoot: '/x',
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
            onExceed: 'warn',
          },
          outputSink: 'session_only',
        },
        enabled: true,
        nextRunAt: null,
        createdAt: '2026-10-11T14:00:00.000Z',
      });
      const runId = asTaskRunId('tr-casc');
      runRepo.create({
        id: runId,
        taskId,
        runId: null,
        sessionId: null,
        startedAt: '2026-10-11T14:00:00.000Z',
        status: 'completed',
      });
      expect(runRepo.getById(runId)?.id).toBe(runId);
      expect(scheduleRepo.delete(taskId).ok).toBe(true);
      // ON DELETE CASCADE → task_run 也被删
      expect(runRepo.getById(runId)).toBeNull();
    });
  });
});
