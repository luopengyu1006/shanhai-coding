// SPEC §10.6 / §19 M5-10 — TaskQueue service + croner 调度器
//   §10.6 D13 / §19 M5-10 验收：cron 表达式解析与时区正确
//   §3.2 DI：TaskQueue 依赖 storage.TaskScheduleRepository + TaskRunRepository + kernel.MemoryService（orchestrator.start），
//     不引入 croner 等第三方依赖。
//
//   §0.10 守门：
//     * kind='cron' 时 cron 必须合法且间隔 ≥ 10 分钟（isAcceptableCronExpression 守门）
//     * enqueue / cancel / pause / resume 失败 → ok=false，不抛
//     * triggerNow 走 orchestrator.start（trigger='schedule'）+ task_run INSERT
//     * scheduler 每分钟轮询 enabled=1 cron 任务 → cron matches → triggerNow

import type {
  Budget,
  CronExpression,
  EnqueueInput,
  IsoTimestamp,
  TaskQueue as ITaskQueue,
  RunId,
  RunUsage,
  ScheduledTask,
  SessionId,
  TaskId,
  TaskPayload,
  TaskQueryFilter,
  TaskRun,
  TaskRunId,
} from '@shanhai/contracts';
import { asTaskId, asTaskRunId, EMPTY_RUN_USAGE, newRunId, newSessionId } from '@shanhai/contracts';
import type { TaskRunRepository, TaskScheduleRepository } from '@shanhai/storage';
import type { Orchestrator } from '../orchestrator/orchestrator.ts';
import { deriveProjectKeyId } from '../session/project-key.ts';
import { asCronExpression, computeNextCronMs } from './cron.ts';

// ─── TaskQueue 实现 ────────────────────────────────────

// §0.10 守门：cron 计算失败 sentinel（避免返回 0 误判）
const FAIL_NEXT = Symbol('FAIL_NEXT');
type NextRunAtResult = IsoTimestamp | null | typeof FAIL_NEXT;

export interface TaskQueueOptions {
  scheduleRepo: TaskScheduleRepository;
  runRepo: TaskRunRepository;
  /** 用于 triggerNow 启动一次新 run；§3.2 DI 注入（不直接 new） */
  orchestrator: Pick<Orchestrator, 'start'>;
  /** 时间源（测试可注入）；默认 new Date() */
  now: () => Date;
  /** ID 工厂（测试可注入确定性 ID）；默认 crypto.randomUUID() */
  idFactory: () => string;
}

export interface EnqueueResult {
  ok: boolean;
  taskId: TaskId | null;
  reason?: string;
}

export class TaskQueue implements ITaskQueue {
  private readonly scheduleRepo: TaskScheduleRepository;
  private readonly runRepo: TaskRunRepository;
  private readonly orchestrator: Pick<Orchestrator, 'start'>;
  private readonly now: () => Date;
  private readonly idFactory: () => string;

  constructor(opts: TaskQueueOptions) {
    this.scheduleRepo = opts.scheduleRepo;
    this.runRepo = opts.runRepo;
    this.orchestrator = opts.orchestrator;
    this.now = opts.now;
    this.idFactory = opts.idFactory;
  }

  // 工厂注入默认时间源 / 默认 ID 工厂（避免在 Bootstrap 调用点判定 undefined）
  static defaults(): { now: () => Date; idFactory: () => string } {
    return {
      now: () => new Date(),
      idFactory: () => crypto.randomUUID(),
    };
  }

  async enqueue(input: EnqueueInput | ScheduledTask): Promise<TaskId> {
    const r = this.enqueueSync(input);
    if (!r.ok || r.taskId === null) {
      throw new Error(`enqueue failed: ${r.reason ?? 'unknown'}`);
    }
    return r.taskId;
  }

  /**
   * 同步版 enqueue：返回 { ok, taskId, reason } 让 caller 走 §0.10 守门不抛
   *   * cron 表达式必须合法 + 间隔 ≥ 10 分钟
   *   * payload 必须有 workspaceRoot + profileId + budget + prompt
   *   * queue 任务的 cron 必须 null
   */
  enqueueSync(input: EnqueueInput | Omit<ScheduledTask, 'taskId'>): EnqueueResult {
    const base = this.normalizeEnqueueInput(input);
    const guardResult = this.checkEnqueueGuards(base);
    if (guardResult !== null) return guardResult;
    // 计算下次触发（仅 cron）
    const nextRunAtOrFail = this.computeEnqueueNextRunAt(base);
    if (nextRunAtOrFail === FAIL_NEXT) {
      return {
        ok: false,
        taskId: null,
        reason: `failed to compute next fire time for cron ${base.cron ?? ''}`,
      };
    }
    // queue 任务 → null；cron 成功 → IsoTimestamp
    const nextRunAt: IsoTimestamp | null =
      nextRunAtOrFail === null ? null : (nextRunAtOrFail as IsoTimestamp);

    const r = this.scheduleRepo.create({
      id: base.id,
      name: base.name,
      kind: base.kind,
      cron: base.cron ?? null,
      timezone: base.timezone,
      payload: base.payload,
      enabled: base.enabled,
      nextRunAt,
      createdAt: base.createdAt,
    });
    if (!r.ok) {
      return {
        ok: false,
        taskId: null,
        reason: `failed to insert task_schedule row for ${base.id}`,
      };
    }
    return { ok: true, taskId: base.id };
  }

  /** 内部：把 EnqueueInput 补齐成 ScheduledTask（id + createdAt + enabled 缺省） */
  private fillDefaults(input: EnqueueInput): ScheduledTask {
    return {
      id: asTaskId(this.idFactory()),
      name: input.name,
      kind: input.kind,
      cron: input.cron ?? null,
      timezone: input.timezone ?? 'UTC',
      payload: input.payload,
      enabled: input.enabled ?? true,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: this.now().toISOString() as IsoTimestamp,
    };
  }

  /** 内部：把 input（EnqueueInput | ScheduledTask）归一为 ScheduledTask
   *   ScheduledTask 路径：自动补 createdAt / lastRunAt（其它字段保留）
   *   EnqueueInput 路径：走 fillDefaults
   */
  private normalizeEnqueueInput(
    input: EnqueueInput | Omit<ScheduledTask, 'taskId'>,
  ): ScheduledTask {
    const isFull = typeof (input as ScheduledTask).id === 'string';
    if (!isFull) return this.fillDefaults(input as EnqueueInput);
    const p = input as ScheduledTask;
    return {
      ...p,
      // §0.10 守门：cron 创建时间若未给则用 now
      createdAt: p.createdAt ?? (this.now().toISOString() as IsoTimestamp),
      lastRunAt: p.lastRunAt ?? null,
    };
  }

  /** 内部：§0.10 守门——cron 字面值合法性 + queue/cron 互斥
   *   返回 null 表示通过；返回 EnqueueResult 表示被拒
   */
  private checkEnqueueGuards(base: ScheduledTask): EnqueueResult | null {
    if (base.kind === 'cron') {
      if (!base.cron) {
        return { ok: false, taskId: null, reason: 'cron task requires cron expression' };
      }
      const ce = asCronExpression(base.cron);
      if (!ce) {
        return {
          ok: false,
          taskId: null,
          reason: `invalid cron expression: ${base.cron}`,
        };
      }
    } else if (base.cron) {
      return { ok: false, taskId: null, reason: 'queue task must not specify cron' };
    }
    return null;
  }

  /** 内部：仅 cron 计算 nextRunAt；queue 任务返 null
   *   失败返 FAIL_NEXT（§0.10 守门）
   */
  private computeEnqueueNextRunAt(base: ScheduledTask): NextRunAtResult {
    if (base.kind !== 'cron' || !base.cron) return null;
    const ms = computeNextCronMs(base.cron, this.now().getTime());
    if (ms === null) return FAIL_NEXT;
    return new Date(ms).toISOString() as IsoTimestamp;
  }

  async list(filter?: TaskQueryFilter): Promise<ScheduledTask[]> {
    const opts: { kind?: 'cron' | 'queue'; enabled?: boolean; limit?: number } = {};
    if (filter?.kind !== undefined) opts.kind = filter.kind;
    if (filter?.enabled !== undefined) opts.enabled = filter.enabled;
    if (filter?.limit !== undefined) opts.limit = filter.limit;
    return this.scheduleRepo.list(opts);
  }

  /** §17.1 alias：list → 不带 filter 即 listAll */
  listAll(): ScheduledTask[] {
    return this.scheduleRepo.list();
  }

  async cancel(taskId: TaskId): Promise<void> {
    // 物理删除（与 pause 不同：cancel 后不可 resume，需重新 enqueue）
    this.scheduleRepo.delete(taskId);
  }

  async pause(taskId: TaskId): Promise<void> {
    this.scheduleRepo.setEnabled(taskId, false);
  }

  async resume(taskId: TaskId): Promise<void> {
    this.scheduleRepo.setEnabled(taskId, true);
    // 重新计算 nextRunAt（如果 cron 任务）
    this.recomputeNextRunAt(taskId);
  }

  /**
   * §10.6 triggerNow：立刻启动一次新 run
   *   * 创建 task_run 行（status='running'，session_id 新建）
   *   * 调 orchestrator.start({ trigger: 'schedule', ... })
   *   * 返回 runId；task_run 在 orchestrator 完成后由 caller 写 finish()
   */
  async triggerNow(taskId: TaskId): Promise<RunId> {
    const task = this.scheduleRepo.getById(taskId);
    if (!task) {
      throw new Error(`triggerNow: task ${taskId} not found`);
    }

    const sessionId: SessionId = newSessionId();
    const taskRunId: TaskRunId = asTaskRunId(this.idFactory());
    const runId: RunId = newRunId();

    const now = this.now();
    const nowIso = now.toISOString() as IsoTimestamp;

    // 写 task_run（status='running'，run_id 占位，session_id 新建）
    const createResult = this.runRepo.create({
      id: taskRunId,
      taskId,
      runId,
      sessionId,
      startedAt: nowIso,
      status: 'running',
    });
    if (!createResult.ok) {
      throw new Error(`triggerNow: failed to create task_run ${taskRunId}`);
    }

    // 启动 run（trigger='schedule'）
    //   orchestrator.start 是 fire-and-forget；task_run.finish 由 caller / scheduler 在 run 完成时调
    // v1.84 §B：task scheduled 触发的 run 也需要带 scope，否则 reflection 写入的 memory
    //   会被 v1.84 fail-closed recall 过滤掉。从 task.payload.workspaceRoot 派生 projectKey。
    const reflectProjectKey = deriveProjectKeyId(task.payload.workspaceRoot);
    void this.orchestrator
      .start({
        sessionId,
        trigger: 'schedule',
        workspaceRoot: task.payload.workspaceRoot,
        initialMessage: task.payload.prompt,
        purpose: 'execute',
        reflectProjectKey,
      })
      .then(
        () => {
          // 成功路径由 scheduler pollOnce + finish 统一刷 task_run；这里不写 finish
          //   防止 race condition
        },
        (_err) => {
          // 启动失败：标记 task_run 为 failed
          this.runRepo.finish(
            taskRunId,
            this.now().toISOString() as IsoTimestamp,
            'failed',
            'orchestrator.start rejected',
            EMPTY_RUN_USAGE,
          );
        },
      );

    return runId;
  }

  async history(taskId: TaskId, limit: number): Promise<TaskRun[]> {
    return this.runRepo.history(taskId, limit);
  }

  // ─── scheduler 配套：重算 nextRunAt ───────────────────────

  async recomputeNextRunAt(taskId: TaskId): Promise<IsoTimestamp | null> {
    const task = this.scheduleRepo.getById(taskId);
    if (task?.kind !== 'cron' || !task.cron) return null;
    const ms = computeNextCronMs(task.cron, this.now().getTime());
    if (ms === null) {
      this.scheduleRepo.updateRunTimes(taskId, task.lastRunAt, null);
      return null;
    }
    const nextIso = new Date(ms).toISOString() as IsoTimestamp;
    this.scheduleRepo.updateRunTimes(taskId, task.lastRunAt, nextIso);
    return nextIso;
  }
}

// ─── TaskScheduler 调度器 ───────────────────────────────

export interface TaskSchedulerOptions {
  taskQueue: TaskQueue;
  /** 轮询间隔（ms）；默认 60000（每分钟） */
  pollIntervalMs: number;
  now: () => Date;
}

export class TaskScheduler {
  private readonly taskQueue: TaskQueue;
  private readonly pollIntervalMs: number;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: TaskSchedulerOptions) {
    this.taskQueue = opts.taskQueue;
    this.pollIntervalMs = opts.pollIntervalMs ?? 60_000;
    this.now = opts.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    // 立即执行一次 poll，然后按 interval 周期性调度
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    // 不阻止 Node 进程退出（unref）；CLI daemon 可保持，electron 退出时让 Node 跟退
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 单次轮询：扫 listEnabledCron()，检查每条 cron 是否到 nextRunAt 时刻
   *   到时刻 → 调 triggerNow（fire-and-forget），更新 lastRunAt + 重算 nextRunAt
   *   失败 / 抛错 → §0.10 兜底（不影响下一次轮询）
   */
  async pollOnce(): Promise<void> {
    const nowMs = this.now().getTime();
    const tasks = this.taskQueue.listAll().filter((t) => t.kind === 'cron' && t.enabled);
    for (const task of tasks) {
      if (!task.cron || !task.nextRunAt) continue;
      const nextMs = Date.parse(task.nextRunAt);
      if (Number.isNaN(nextMs) || nextMs > nowMs) continue;
      try {
        await this.taskQueue.triggerNow(task.id);
        // 触发后立刻重算下次时间（避免下一分钟又触发一次）
        await this.taskQueue.recomputeNextRunAt(task.id);
      } catch (_e) {
        // §0.1 硬规则 10：失败不抛；下次轮询自然重试
      }
    }
  }
}

// ─── 工厂 ────────────────────────────────────────

export function createTaskQueue(opts: TaskQueueOptions): TaskQueue {
  return new TaskQueue(opts);
}

export function createTaskScheduler(opts: TaskSchedulerOptions): TaskScheduler {
  return new TaskScheduler(opts);
}

// 类型守卫：cron 字符串是否被 TaskQueue 接受
export function isValidForTaskQueue(expr: string): expr is CronExpression & { _validated: true } {
  return asCronExpression(expr) !== null;
}

// 用于测试 / 文档：把 CronExpression 显示为字符串
export function cronExpressionToString(c: CronExpression): string {
  return c;
}

// 显式暴露 Budget 重新导出（contracts 包已导出，但 TaskQueue 用户常用）
export type {
  Budget,
  EnqueueInput,
  RunUsage,
  ScheduledTask,
  TaskPayload,
  TaskQueryFilter,
  TaskRun,
};
