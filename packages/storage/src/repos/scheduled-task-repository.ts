// §10.6 v2 — 定时任务存储（scheduled_task / scheduled_task_run）
//
//   原 v1 TaskScheduleRepository / TaskRunRepository 已随 §10.6 v1 下线移除
//   （migration 021 DROP 旧表），定时任务存储仅此一处。
//   §3.2 DI：所有方法直接走 this.db（db.prepare().run/all/get），与 v1 同型。
//   §0.1 硬规则 10：失败不抛；调用方按 ok=false / null 决策。

import type {
  IsoTimestamp,
  RunId,
  RunUsage,
  SchedulePayload,
  ScheduleRecord,
  ScheduleRule,
  ScheduleRun,
  ScheduleStatus,
  SessionId,
  TaskId,
  TaskRunId,
} from '@shanhai/contracts';
import { asTaskId, asTaskRunId, EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { Repository } from './repository.ts';

export interface ScheduledTaskRow {
  id: string;
  title: string;
  status: string;
  rule_json: string;
  payload_json: string;
  scheduled_at: string;
  session_id: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScheduledTaskRunRow {
  id: string;
  task_id: string;
  run_id: string | null;
  session_id: string | null;
  scheduled_at: string;
  delivered_at: string;
  finished_at: string | null;
  status: string | null;
  error: string | null;
  prompt: string | null;
  usage_json: string;
}

function rowToTask(row: ScheduledTaskRow): ScheduleRecord {
  return {
    id: asTaskId(row.id),
    title: row.title,
    status: row.status as ScheduleStatus,
    rule: JSON.parse(row.rule_json) as ScheduleRule,
    payload: JSON.parse(row.payload_json) as SchedulePayload,
    scheduledAt: row.scheduled_at as IsoTimestamp,
    sessionId: (row.session_id ?? null) as SessionId | null,
    lastRunAt: (row.last_run_at ?? null) as IsoTimestamp | null,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
  };
}

function rowToRun(row: ScheduledTaskRunRow): ScheduleRun {
  return {
    id: asTaskRunId(row.id),
    taskId: asTaskId(row.task_id),
    runId: (row.run_id ?? null) as RunId | null,
    sessionId: (row.session_id ?? null) as SessionId | null,
    scheduledAt: row.scheduled_at as IsoTimestamp,
    deliveredAt: row.delivered_at as IsoTimestamp,
    finishedAt: (row.finished_at ?? null) as IsoTimestamp | null,
    status: row.status,
    error: row.error,
    prompt: row.prompt,
    usage: JSON.parse(row.usage_json) as RunUsage,
  };
}

const EMPTY_USAGE_JSON = JSON.stringify(EMPTY_RUN_USAGE);

export class ScheduledTaskRepository extends Repository {
  create(input: {
    id: TaskId;
    title: string;
    status: ScheduleStatus;
    rule: ScheduleRule;
    payload: SchedulePayload;
    scheduledAt: IsoTimestamp;
    sessionId: SessionId | null;
    createdAt: IsoTimestamp;
    updatedAt: IsoTimestamp;
  }): { ok: boolean } {
    try {
      this.run(
        `INSERT INTO scheduled_task
         (id, title, status, rule_json, payload_json, scheduled_at, session_id, last_run_at, created_at, updated_at)
         VALUES ($id, $title, $status, $rule_json, $payload_json, $scheduled_at, $session_id, NULL, $created_at, $updated_at)`,
        {
          $id: input.id,
          $title: input.title,
          $status: input.status,
          $rule_json: JSON.stringify(input.rule),
          $payload_json: JSON.stringify(input.payload),
          $scheduled_at: input.scheduledAt,
          $session_id: input.sessionId,
          $created_at: input.createdAt,
          $updated_at: input.updatedAt,
        },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  getById(id: TaskId): ScheduleRecord | null {
    const row = this.get<ScheduledTaskRow>('SELECT * FROM scheduled_task WHERE id = $id', {
      $id: id,
    });
    return row ? rowToTask(row) : null;
  }

  list(opts?: {
    status?: ScheduleStatus;
    sessionId?: SessionId;
    limit?: number;
  }): ScheduleRecord[] {
    const limit = opts?.limit ?? 200;
    const where: string[] = [];
    const params: Record<string, unknown> = { $limit: limit };
    if (opts?.status !== undefined) {
      where.push('status = $status');
      params['$status'] = opts.status;
    }
    if (opts?.sessionId !== undefined) {
      where.push('session_id = $session_id');
      params['$session_id'] = opts.sessionId;
    }
    const sql = `SELECT * FROM scheduled_task${
      where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
    } ORDER BY created_at DESC LIMIT $limit`;
    return this.all<ScheduledTaskRow>(sql, params).map(rowToTask);
  }

  /** 调度器启动 / 每次驱动时扫：只取 active 且目标已到期的。 */
  listActive(): ScheduleRecord[] {
    return this.all<ScheduledTaskRow>(
      "SELECT * FROM scheduled_task WHERE status = 'active' ORDER BY scheduled_at ASC",
    ).map(rowToTask);
  }

  /** 整行覆盖（update / 投递后推进目标 / 暂停恢复共用）。 */
  put(record: ScheduleRecord): { ok: boolean } {
    try {
      const changes = this.run(
        `UPDATE scheduled_task
         SET title = $title, status = $status, rule_json = $rule_json, payload_json = $payload_json,
             scheduled_at = $scheduled_at, session_id = $session_id, last_run_at = $last_run_at,
             updated_at = $updated_at
         WHERE id = $id`,
        {
          $id: record.id,
          $title: record.title,
          $status: record.status,
          $rule_json: JSON.stringify(record.rule),
          $payload_json: JSON.stringify(record.payload),
          $scheduled_at: record.scheduledAt,
          $session_id: record.sessionId,
          $last_run_at: record.lastRunAt,
          $updated_at: record.updatedAt,
        },
      ).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }

  delete(id: TaskId): { ok: boolean } {
    try {
      const changes = this.run('DELETE FROM scheduled_task WHERE id = $id', { $id: id }).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }
}

export class ScheduledTaskRunRepository extends Repository {
  create(input: {
    id: TaskRunId;
    taskId: TaskId;
    runId: RunId | null;
    sessionId: SessionId | null;
    scheduledAt: IsoTimestamp;
    deliveredAt: IsoTimestamp;
    prompt: string | null;
    status: string | null;
  }): { ok: boolean } {
    try {
      this.run(
        `INSERT INTO scheduled_task_run
         (id, task_id, run_id, session_id, scheduled_at, delivered_at, finished_at, status, error, prompt, usage_json)
         VALUES ($id, $task_id, $run_id, $session_id, $scheduled_at, $delivered_at, NULL, $status, NULL, $prompt, $usage_json)`,
        {
          $id: input.id,
          $task_id: input.taskId,
          $run_id: input.runId,
          $session_id: input.sessionId,
          $scheduled_at: input.scheduledAt,
          $delivered_at: input.deliveredAt,
          $status: input.status,
          $prompt: input.prompt,
          $usage_json: EMPTY_USAGE_JSON,
        },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  finish(
    id: TaskRunId,
    finishedAt: IsoTimestamp,
    status: string,
    error: string | null,
    usage: RunUsage,
  ): { ok: boolean } {
    try {
      const changes = this.run(
        `UPDATE scheduled_task_run
         SET finished_at = $finished_at, status = $status, error = $error, usage_json = $usage_json
         WHERE id = $id`,
        {
          $id: id,
          $finished_at: finishedAt,
          $status: status,
          $error: error,
          $usage_json: JSON.stringify(usage),
        },
      ).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }

  /** 最近交付历史（按 delivered_at DESC）。 */
  history(taskId: TaskId, limit = 50): ScheduleRun[] {
    return this.all<ScheduledTaskRunRow>(
      'SELECT * FROM scheduled_task_run WHERE task_id = $task_id ORDER BY delivered_at DESC LIMIT $limit',
      { $task_id: taskId, $limit: limit },
    ).map(rowToRun);
  }

  /** 保留最近 N 条，删除更旧的回执（避免无限增长）。 */
  prune(taskId: TaskId, keep: number): { ok: boolean } {
    try {
      this.run(
        `DELETE FROM scheduled_task_run
         WHERE task_id = $task_id
           AND id NOT IN (
             SELECT id FROM scheduled_task_run
             WHERE task_id = $task_id
             ORDER BY delivered_at DESC
             LIMIT $keep
           )`,
        { $task_id: taskId, $keep: keep },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }
}
