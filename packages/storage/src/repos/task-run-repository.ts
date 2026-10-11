// SPEC §10.6 / §19 M5-10 — TaskRunRepository（task_run 表 CRUD）
//   字段（migration 001 init schema）：
//     id          TEXT PRIMARY KEY
//     task_id     TEXT NOT NULL REFERENCES task_schedule(id) ON DELETE CASCADE
//     run_id      TEXT
//     session_id  TEXT
//     started_at  TEXT NOT NULL
//     finished_at TEXT
//     status      TEXT
//     error       TEXT
//     usage_json  TEXT NOT NULL DEFAULT '{}'
//
//   §3.2 DI：所有方法直接走 this.db（db.prepare().run/all/get），与 SessionRepository 同型。
//   §0.1 硬规则 10：失败不抛；调用方按 ok=false/null 决策。

import type {
  IsoTimestamp,
  RunId,
  RunUsage,
  SessionId,
  TaskId,
  TaskRunId,
} from '@shanhai/contracts';
import { asTaskRunId, EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { Repository } from './repository.ts';

export interface TaskRunRow {
  id: string;
  task_id: string;
  run_id: string | null;
  session_id: string | null;
  started_at: string;
  finished_at: string | null;
  status: string | null;
  error: string | null;
  usage_json: string;
}

export interface TaskRunRecord {
  id: TaskRunId;
  taskId: TaskId;
  runId: RunId | null;
  sessionId: SessionId | null;
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp | null;
  status: string | null;
  error: string | null;
  usage: RunUsage;
}

function rowToRecord(row: TaskRunRow): TaskRunRecord {
  return {
    id: asTaskRunId(row.id),
    taskId: row.task_id as TaskId,
    runId: row.run_id as RunId | null,
    sessionId: row.session_id as SessionId | null,
    startedAt: row.started_at as IsoTimestamp,
    finishedAt: row.finished_at as IsoTimestamp | null,
    status: row.status,
    error: row.error,
    usage: JSON.parse(row.usage_json) as RunUsage,
  };
}

const EMPTY_USAGE_JSON = JSON.stringify(EMPTY_RUN_USAGE);

export class TaskRunRepository extends Repository {
  /**
   * 插入一条任务执行；返回 id。
   */
  create(input: {
    id: TaskRunId;
    taskId: TaskId;
    runId: RunId | null;
    sessionId: SessionId | null;
    startedAt: IsoTimestamp;
    status: string | null;
  }): { ok: boolean } {
    try {
      this.run(
        `INSERT INTO task_run
         (id, task_id, run_id, session_id, started_at, finished_at, status, error, usage_json)
         VALUES ($id, $task_id, $run_id, $session_id, $started_at, NULL, $status, NULL, $usage_json)`,
        {
          $id: input.id,
          $task_id: input.taskId,
          $run_id: input.runId,
          $session_id: input.sessionId,
          $started_at: input.startedAt,
          $status: input.status,
          $usage_json: EMPTY_USAGE_JSON,
        },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 完成一条任务执行（finish_at + status + error + usage）。
   */
  finish(
    id: TaskRunId,
    finishedAt: IsoTimestamp,
    status: string,
    error: string | null,
    usage: RunUsage,
  ): { ok: boolean } {
    try {
      const changes = this.run(
        `UPDATE task_run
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

  /**
   * 按 id 查询；不存在 → null。
   */
  getById(id: TaskRunId): TaskRunRecord | null {
    const row = this.get<TaskRunRow>('SELECT * FROM task_run WHERE id = $id', { $id: id });
    return row ? rowToRecord(row) : null;
  }

  /**
   * 列出某 task 的历史（按 started_at DESC，limit 默认 50）。
   */
  history(taskId: TaskId, limit = 50): TaskRunRecord[] {
    const rows = this.all<TaskRunRow>(
      'SELECT * FROM task_run WHERE task_id = $task_id ORDER BY started_at DESC LIMIT $limit',
      { $task_id: taskId, $limit: limit },
    );
    return rows.map(rowToRecord);
  }
}
