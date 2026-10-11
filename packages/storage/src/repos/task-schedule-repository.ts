// SPEC §10.6 / §19 M5-10 — TaskScheduleRepository（task_schedule 表 CRUD）
//   字段（migration 001 init schema）：
//     id           TEXT PRIMARY KEY
//     name         TEXT NOT NULL
//     kind         TEXT NOT NULL CHECK (kind IN ('cron','queue'))
//     cron         TEXT
//     timezone     TEXT NOT NULL DEFAULT 'UTC'
//     payload_json TEXT NOT NULL
//     enabled      INTEGER NOT NULL DEFAULT 1
//     last_run_at  TEXT
//     next_run_at  TEXT
//     created_at   TEXT NOT NULL
//
//   §3.2 DI：所有方法直接走 this.db（db.prepare().run/all/get），与 SessionRepository 同型。
//   §0.1 硬规则 10：失败不抛；调用方按 ok=false/null 决策。

import type { IsoTimestamp, TaskId, TaskKind, TaskPayload } from '@shanhai/contracts';
import { asTaskId } from '@shanhai/contracts';
import { Repository } from './repository.ts';

export interface TaskScheduleRow {
  id: string;
  name: string;
  kind: TaskKind;
  cron: string | null;
  timezone: string;
  payload_json: string;
  enabled: number; // 0 / 1
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
}

export interface TaskScheduleRecord {
  id: TaskId;
  name: string;
  kind: TaskKind;
  cron: string | null;
  timezone: string;
  payload: TaskPayload;
  enabled: boolean;
  lastRunAt: IsoTimestamp | null;
  nextRunAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
}

function rowToRecord(row: TaskScheduleRow): TaskScheduleRecord {
  return {
    id: asTaskId(row.id),
    name: row.name,
    kind: row.kind,
    cron: row.cron,
    timezone: row.timezone,
    payload: JSON.parse(row.payload_json) as TaskPayload,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at as IsoTimestamp | null,
    nextRunAt: row.next_run_at as IsoTimestamp | null,
    createdAt: row.created_at as IsoTimestamp,
  };
}

export class TaskScheduleRepository extends Repository {
  /**
   * 插入一条任务；返回插入的 id。
   *   * §0.1 硬规则 10：失败不抛（try/catch 返回 null，让 caller 决策）。
   */
  create(input: {
    id: TaskId;
    name: string;
    kind: TaskKind;
    cron: string | null;
    timezone: string;
    payload: TaskPayload;
    enabled: boolean;
    nextRunAt: IsoTimestamp | null;
    createdAt: IsoTimestamp;
  }): { ok: boolean } {
    try {
      this.run(
        `INSERT INTO task_schedule
         (id, name, kind, cron, timezone, payload_json, enabled, next_run_at, created_at)
         VALUES ($id, $name, $kind, $cron, $timezone, $payload_json, $enabled, $next_run_at, $created_at)`,
        {
          $id: input.id,
          $name: input.name,
          $kind: input.kind,
          $cron: input.cron,
          $timezone: input.timezone,
          $payload_json: JSON.stringify(input.payload),
          $enabled: input.enabled ? 1 : 0,
          $next_run_at: input.nextRunAt,
          $created_at: input.createdAt,
        },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 按 id 查询；不存在 → null。
   */
  getById(id: TaskId): TaskScheduleRecord | null {
    const row = this.get<TaskScheduleRow>('SELECT * FROM task_schedule WHERE id = $id', {
      $id: id,
    });
    return row ? rowToRecord(row) : null;
  }

  /**
   * 列出全部任务（按 created_at DESC，limit 默认 100）。
   */
  list(opts?: { kind?: TaskKind; enabled?: boolean; limit?: number }): TaskScheduleRecord[] {
    const limit = opts?.limit ?? 100;
    const params: Record<string, unknown> = { $limit: limit };
    const where: string[] = [];
    if (opts?.kind !== undefined) {
      where.push('kind = $kind');
      params['$kind'] = opts.kind;
    }
    if (opts?.enabled !== undefined) {
      where.push('enabled = $enabled');
      params['$enabled'] = opts.enabled ? 1 : 0;
    }
    const sql = `SELECT * FROM task_schedule${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $limit`;
    const rows = this.all<TaskScheduleRow>(sql, params);
    return rows.map(rowToRecord);
  }

  /**
   * 列出 enabled=1 的全部 cron 任务（scheduler 启动时扫一次；
   *   queue 任务不进 scheduler 循环，由 triggerNow 手动触发）。
   */
  listEnabledCron(): TaskScheduleRecord[] {
    const rows = this.all<TaskScheduleRow>(
      "SELECT * FROM task_schedule WHERE enabled = 1 AND kind = 'cron' ORDER BY created_at ASC",
    );
    return rows.map(rowToRecord);
  }

  /**
   * 设置 enabled 字段（pause / resume / cancel 用）。
   */
  setEnabled(id: TaskId, enabled: boolean): { ok: boolean } {
    try {
      const changes = this.run('UPDATE task_schedule SET enabled = $enabled WHERE id = $id', {
        $id: id,
        $enabled: enabled ? 1 : 0,
      }).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 更新 lastRunAt / nextRunAt（scheduler 每次 fire 后调）。
   */
  updateRunTimes(
    id: TaskId,
    lastRunAt: IsoTimestamp | null,
    nextRunAt: IsoTimestamp | null,
  ): { ok: boolean } {
    try {
      const changes = this.run(
        'UPDATE task_schedule SET last_run_at = $last_run_at, next_run_at = $next_run_at WHERE id = $id',
        { $id: id, $last_run_at: lastRunAt, $next_run_at: nextRunAt },
      ).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 物理删除（cancel 用；与 setEnabled(false) 不同——彻底删除 row）。
   */
  delete(id: TaskId): { ok: boolean } {
    try {
      const changes = this.run('DELETE FROM task_schedule WHERE id = $id', { $id: id }).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }
}
