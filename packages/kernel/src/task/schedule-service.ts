// SPEC §10.6 v2 — 定时任务服务（多规则 CRUD + 精确 timer 调度）
//
//   参考 DeepSeek Harness packages/schedule 的 Host-wide Schedule：
//     * 任务独立于会话存活，跨重启持久（scheduled_task 表）
//     * 存储「已提交的下一次目标」（scheduledAt），调度器只比较时刻；
//       规则语义收敛在 schedule-rules.ts 的纯函数
//     * 周期规则到期只投递「最近一次」，不逐条回放历史（避免重启后风暴）
//     * 一次性规则投递后置 inactive，不物理删除（保留交付历史）
//
//   原实现（v1 TaskQueue，2026-12 随 §10.6 v1 下线移除）只有 cron + 每分钟轮询；
//   v2 是精确 setTimeout，且支持 after / at / every / daily / weekly / cron 六种规则 + 显式时区。

import type {
  IsoTimestamp,
  RunId,
  ScheduleCreateInput,
  ScheduleListFilter,
  SchedulePayload,
  ScheduleRecord,
  ScheduleResult,
  ScheduleRule,
  ScheduleRun,
  ScheduleService,
  ScheduleStatus,
  ScheduleUpdateInput,
  SessionId,
  TaskId,
  TaskRunId,
} from '@shanhai/contracts';
import {
  asTaskId,
  asTaskRunId,
  EMPTY_RUN_USAGE,
  isRecurringRule,
  newRunId,
  newSessionId,
} from '@shanhai/contracts';
import type { ScheduledTaskRepository, ScheduledTaskRunRepository } from '@shanhai/storage';
import type { Orchestrator } from '../orchestrator/orchestrator.ts';
import { deriveProjectKeyId } from '../session/project-key.ts';
import {
  computeFirstTarget,
  describeRule,
  normalizeRule,
  resolveOccurrence,
  ScheduleRuleError,
} from './schedule-rules.ts';

/** Node timer 能表示的最大延迟（超过会被钳制为 1ms 立即触发）。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** 每任务保留的交付回执条数上限（超出按时间裁剪）。 */
const HISTORY_RETENTION = 100;

/** 规则标题上限（与 contracts ScheduleRecordSchema 对齐）。 */
const MAX_TITLE_LENGTH = 120;

export interface ScheduleServiceOptions {
  taskRepo: ScheduledTaskRepository;
  runRepo: ScheduledTaskRunRepository;
  /** 投递时启动一次新 run（§3.2 DI 注入）。 */
  orchestrator: Pick<Orchestrator, 'start'>;
  now: () => Date;
  idFactory: () => string;
  /** 每次任务集变更后回调（runtime 用它重启 timer / 通知 UI）。 */
  onChanged?: () => void;
}

function fail<T>(
  code:
    | 'schedule_invalid_rule'
    | 'schedule_not_found'
    | 'schedule_ended'
    | 'schedule_conflict'
    | 'schedule_invalid_input'
    | 'schedule_storage_failed',
  message: string,
): ScheduleResult<T> {
  return { ok: false, code, message };
}

/** 规范化标题：trim + 长度校验（不合法 → schedule_invalid_input）。 */
function normalizeTitle(
  title: string,
): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof title !== 'string') return { ok: false, message: 'title must be a string' };
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'title is required and must be non-empty after trimming' };
  }
  if (trimmed.length > MAX_TITLE_LENGTH) {
    return { ok: false, message: `title must be at most ${MAX_TITLE_LENGTH} characters` };
  }
  return { ok: true, value: trimmed };
}

/** 规范化 payload：补默认值 + 校验必填（不合法 → schedule_invalid_input）。 */
function normalizePayload(
  payload: SchedulePayload,
): { ok: true; value: SchedulePayload } | { ok: false; message: string } {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, message: 'payload must be an object' };
  }
  const workspaceRoot =
    typeof payload.workspaceRoot === 'string' ? payload.workspaceRoot.trim() : '';
  if (workspaceRoot.length === 0) {
    return { ok: false, message: 'payload.workspaceRoot is required' };
  }
  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (prompt.length === 0) {
    return { ok: false, message: 'payload.prompt is required and must be non-empty' };
  }
  return {
    ok: true,
    value: {
      workspaceRoot,
      profileId:
        typeof payload.profileId === 'string' && payload.profileId ? payload.profileId : 'default',
      prompt,
      ...(payload.allowedTools ? { allowedTools: payload.allowedTools } : {}),
      yolo: payload.yolo === true,
      ...(payload.budget ? { budget: payload.budget } : {}),
      outputSink: payload.outputSink ?? 'session_only',
      ...(payload.outputPath ? { outputPath: payload.outputPath } : {}),
    },
  };
}

export class KernelScheduleService implements ScheduleService {
  private readonly taskRepo: ScheduledTaskRepository;
  private readonly runRepo: ScheduledTaskRunRepository;
  private readonly orchestrator: Pick<Orchestrator, 'start'>;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private readonly onChanged: (() => void) | undefined;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private driving = false;
  private driveRequested = false;
  private stopped = false;

  constructor(opts: ScheduleServiceOptions) {
    this.taskRepo = opts.taskRepo;
    this.runRepo = opts.runRepo;
    this.orchestrator = opts.orchestrator;
    this.now = opts.now;
    this.idFactory = opts.idFactory;
    this.onChanged = opts.onChanged;
  }

  // ─── CRUD ─────────────────────────────────────────────────────────────────

  create(input: ScheduleCreateInput): ScheduleResult<ScheduleRecord> {
    const title = normalizeTitle(input.title);
    if (!title.ok) return fail('schedule_invalid_input', title.message);
    const payload = normalizePayload(input.payload);
    if (!payload.ok) return fail('schedule_invalid_input', payload.message);

    let rule: ScheduleRule;
    let targetMs: number | null;
    try {
      rule = normalizeRule(input.rule);
      targetMs = computeFirstTarget(rule, this.now().getTime());
    } catch (e) {
      if (e instanceof ScheduleRuleError) return fail(e.code, e.message);
      return fail('schedule_invalid_rule', e instanceof Error ? e.message : String(e));
    }
    if (targetMs === null) {
      return fail('schedule_invalid_rule', `rule has no reachable target: ${describeRule(rule)}`);
    }

    const nowIso = this.now().toISOString() as IsoTimestamp;
    const record: ScheduleRecord = {
      id: asTaskId(this.idFactory()),
      title: title.value,
      status: input.enabled === false ? 'paused' : 'active',
      rule,
      payload: payload.value,
      scheduledAt: new Date(targetMs).toISOString() as IsoTimestamp,
      sessionId: input.sessionId ?? null,
      lastRunAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const created = this.taskRepo.create({
      id: record.id,
      title: record.title,
      status: record.status,
      rule: record.rule,
      payload: record.payload,
      scheduledAt: record.scheduledAt,
      sessionId: record.sessionId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
    if (!created.ok) return fail('schedule_storage_failed', 'failed to insert scheduled_task row');
    this.notifyChanged();
    return { ok: true, value: record };
  }

  list(filter?: ScheduleListFilter): ScheduleRecord[] {
    const opts: { status?: ScheduleStatus; sessionId?: SessionId; limit?: number } = {};
    if (filter?.status !== undefined) opts.status = filter.status;
    if (filter?.sessionId !== undefined) opts.sessionId = filter.sessionId;
    if (filter?.limit !== undefined) opts.limit = filter.limit;
    return this.taskRepo.list(opts);
  }

  get(id: TaskId): ScheduleRecord | null {
    return this.taskRepo.getById(id);
  }

  update(input: ScheduleUpdateInput): ScheduleResult<ScheduleRecord> {
    const current = this.taskRepo.getById(input.id);
    if (!current) return fail('schedule_not_found', `schedule ${input.id} not found`);
    if (current.status === 'inactive') {
      return fail('schedule_ended', `schedule ${input.id} has already ended`);
    }
    // compare-and-update：投递可能已推进目标，快照过期则拒绝覆盖
    if (input.expected) {
      if (
        input.expected.scheduledAt !== current.scheduledAt ||
        input.expected.updatedAt !== current.updatedAt
      ) {
        return fail(
          'schedule_conflict',
          `schedule ${input.id} changed since it was read; re-read it and retry`,
        );
      }
    }

    const next: ScheduleRecord = { ...current };
    if (input.title !== undefined) {
      const title = normalizeTitle(input.title);
      if (!title.ok) return fail('schedule_invalid_input', title.message);
      next.title = title.value;
    }
    if (input.payload !== undefined) {
      const merged = normalizePayload({ ...current.payload, ...input.payload });
      if (!merged.ok) return fail('schedule_invalid_input', merged.message);
      next.payload = merged.value;
    }
    if (input.rule !== undefined) {
      let rule: ScheduleRule;
      let targetMs: number | null;
      try {
        rule = normalizeRule(input.rule);
        targetMs = computeFirstTarget(rule, this.now().getTime());
      } catch (e) {
        if (e instanceof ScheduleRuleError) return fail(e.code, e.message);
        return fail('schedule_invalid_rule', e instanceof Error ? e.message : String(e));
      }
      if (targetMs === null) {
        return fail('schedule_invalid_rule', `rule has no reachable target: ${describeRule(rule)}`);
      }
      next.rule = rule;
      next.scheduledAt = new Date(targetMs).toISOString() as IsoTimestamp;
    }
    next.updatedAt = this.now().toISOString() as IsoTimestamp;

    const saved = this.taskRepo.put(next);
    if (!saved.ok) return fail('schedule_storage_failed', `failed to update schedule ${input.id}`);
    this.notifyChanged();
    return { ok: true, value: next };
  }

  delete(id: TaskId): ScheduleResult<{ deleted: true }> {
    const current = this.taskRepo.getById(id);
    if (!current) return fail('schedule_not_found', `schedule ${id} not found`);
    const removed = this.taskRepo.delete(id);
    if (!removed.ok) return fail('schedule_storage_failed', `failed to delete schedule ${id}`);
    this.notifyChanged();
    return { ok: true, value: { deleted: true } };
  }

  pause(id: TaskId): ScheduleResult<ScheduleRecord> {
    return this.setStatus(id, 'paused');
  }

  resume(id: TaskId): ScheduleResult<ScheduleRecord> {
    const current = this.taskRepo.getById(id);
    if (!current) return fail('schedule_not_found', `schedule ${id} not found`);
    if (current.status === 'inactive') {
      return fail('schedule_ended', `schedule ${id} has already ended`);
    }
    // 恢复时若目标已过期，周期规则重算到下一个未来目标（避免恢复即风暴）
    const next = { ...current, status: 'active' as ScheduleStatus };
    const nowMs = this.now().getTime();
    if (Date.parse(current.scheduledAt) <= nowMs && isRecurringRule(current.rule)) {
      try {
        const targetMs = computeFirstTarget(current.rule, nowMs);
        if (targetMs !== null) next.scheduledAt = new Date(targetMs).toISOString() as IsoTimestamp;
      } catch {
        /* 规则已落库，解析失败保持原目标（fail-safe） */
      }
    }
    next.updatedAt = this.now().toISOString() as IsoTimestamp;
    const saved = this.taskRepo.put(next);
    if (!saved.ok) return fail('schedule_storage_failed', `failed to resume schedule ${id}`);
    this.notifyChanged();
    return { ok: true, value: next };
  }

  private setStatus(id: TaskId, status: ScheduleStatus): ScheduleResult<ScheduleRecord> {
    const current = this.taskRepo.getById(id);
    if (!current) return fail('schedule_not_found', `schedule ${id} not found`);
    if (current.status === 'inactive') {
      return fail('schedule_ended', `schedule ${id} has already ended`);
    }
    const next: ScheduleRecord = {
      ...current,
      status,
      updatedAt: this.now().toISOString() as IsoTimestamp,
    };
    const saved = this.taskRepo.put(next);
    if (!saved.ok) return fail('schedule_storage_failed', `failed to update schedule ${id}`);
    this.notifyChanged();
    return { ok: true, value: next };
  }

  describe(id: TaskId): string | null {
    const record = this.taskRepo.getById(id);
    if (!record) return null;
    try {
      return describeRule(record.rule);
    } catch {
      return null;
    }
  }

  history(id: TaskId, limit: number): ScheduleRun[] {
    return this.runRepo.history(id, Math.max(1, Math.min(100, Math.trunc(limit) || 20)));
  }

  // ─── 投递 ─────────────────────────────────────────────────────────────────

  triggerNow(id: TaskId): ScheduleResult<{ runId: RunId }> {
    const record = this.taskRepo.getById(id);
    if (!record) return fail('schedule_not_found', `schedule ${id} not found`);
    const delivered = this.deliver(record, record.scheduledAt);
    if (!delivered.ok) return delivered;
    return { ok: true, value: { runId: delivered.value } };
  }

  /**
   * 投递一次：写交付回执 → orchestrator.start → 完成后回填 status / usage。
   *   失败时回执记 failed，且**不**推进目标（下一轮驱动自然重试）。
   */
  private deliver(record: ScheduleRecord, scheduledAt: string): ScheduleResult<RunId> {
    const now = this.now();
    const nowIso = now.toISOString() as IsoTimestamp;
    const sessionId: SessionId = record.sessionId ?? newSessionId();
    const runId: RunId = newRunId();
    const taskRunId: TaskRunId = asTaskRunId(this.idFactory());

    const created = this.runRepo.create({
      id: taskRunId,
      taskId: record.id,
      runId,
      sessionId,
      scheduledAt: scheduledAt as IsoTimestamp,
      deliveredAt: nowIso,
      prompt: record.payload.prompt,
      status: 'running',
    });
    if (!created.ok) {
      return fail('schedule_storage_failed', `failed to record delivery for ${record.id}`);
    }

    const reflectProjectKey = deriveProjectKeyId(record.payload.workspaceRoot);
    void this.orchestrator
      .start({
        sessionId,
        trigger: 'schedule',
        workspaceRoot: record.payload.workspaceRoot,
        initialMessage: record.payload.prompt,
        purpose: 'execute',
        reflectProjectKey,
      })
      .then(
        (handle) =>
          handle.done.then(
            (outcome) => {
              this.runRepo.finish(
                taskRunId,
                this.now().toISOString() as IsoTimestamp,
                outcome.status,
                outcome.error ?? null,
                EMPTY_RUN_USAGE,
              );
            },
            (e: unknown) => {
              this.runRepo.finish(
                taskRunId,
                this.now().toISOString() as IsoTimestamp,
                'failed',
                e instanceof Error ? e.message : String(e),
                EMPTY_RUN_USAGE,
              );
            },
          ),
        (e: unknown) => {
          this.runRepo.finish(
            taskRunId,
            this.now().toISOString() as IsoTimestamp,
            'failed',
            e instanceof Error ? e.message : String(e),
            EMPTY_RUN_USAGE,
          );
        },
      );

    this.runRepo.prune(record.id, HISTORY_RETENTION);
    return { ok: true, value: runId };
  }

  // ─── 调度器（精确 timer，非轮询）───────────────────────────────────────────

  /** 启动：立即驱动一次，然后为最近的目标挂 timer。 */
  start(): void {
    this.stopped = false;
    this.requestDrive();
  }

  /** 停止并清 timer（不再投递新任务；已投递的 run 不打断）。 */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 任务集变更 / 启动后重算最近的义务。 */
  requestDrive(): void {
    if (this.stopped) return;
    this.driveRequested = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.driving) return;
    this.driveRequested = false;
    this.driving = true;
    void this.drive().finally(() => {
      this.driving = false;
      if (this.driveRequested && !this.stopped) this.requestDrive();
    });
  }

  private notifyChanged(): void {
    try {
      this.onChanged?.();
    } catch {
      /* 观察者异常不得影响已落库的写入 */
    }
    this.requestDrive();
  }

  private async drive(): Promise<void> {
    if (this.stopped) return;
    const nowMs = this.now().getTime();
    const due = this.taskRepo.listActive().filter((t) => Date.parse(t.scheduledAt) <= nowMs);

    for (const task of due) {
      if (this.stopped) return;
      const targetMs = Date.parse(task.scheduledAt);
      let occurrence: { occurrenceAt: number; nextScheduledAt?: number };
      try {
        occurrence = resolveOccurrence(task.rule, targetMs, nowMs);
      } catch (e) {
        // 规则损坏：置 inactive 防止每轮重复失败（§0.10 兜底）
        this.taskRepo.put({
          ...task,
          status: 'inactive',
          updatedAt: this.now().toISOString() as IsoTimestamp,
        });
        process.stderr.write(
          `[schedule] task ${task.id} disabled: ${e instanceof Error ? e.message : String(e)}\n`,
        );
        continue;
      }

      const delivered = this.deliver(
        task,
        new Date(occurrence.occurrenceAt).toISOString() as IsoTimestamp,
      );
      if (!delivered.ok) {
        // 投递失败不推进目标：下一轮驱动自然重试
        process.stderr.write(`[schedule] delivery failed for ${task.id}: ${delivered.message}\n`);
        continue;
      }

      const next: ScheduleRecord = {
        ...task,
        lastRunAt: this.now().toISOString() as IsoTimestamp,
        updatedAt: this.now().toISOString() as IsoTimestamp,
      };
      if (occurrence.nextScheduledAt === undefined) {
        // 一次性规则 / 周期规则已无后续 → 结束，保留记录与历史
        next.status = 'inactive';
      } else {
        next.scheduledAt = new Date(occurrence.nextScheduledAt).toISOString() as IsoTimestamp;
      }
      this.taskRepo.put(next);
    }

    if (this.stopped) return;
    // 为最近的目标挂 timer
    const upcoming = this.taskRepo
      .listActive()
      .map((t) => Date.parse(t.scheduledAt))
      .filter((ms) => Number.isFinite(ms))
      .reduce<number | undefined>(
        (min, ms) => (min === undefined ? ms : Math.min(min, ms)),
        undefined,
      );
    if (upcoming === undefined) return;
    const delay = Math.max(0, Math.min(upcoming - this.now().getTime(), MAX_TIMER_DELAY_MS));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.requestDrive();
    }, delay);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }
}

export function createScheduleService(opts: ScheduleServiceOptions): KernelScheduleService {
  return new KernelScheduleService(opts);
}
