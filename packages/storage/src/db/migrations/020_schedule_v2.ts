// §10.6 v2：定时任务（多规则 + 显式时区 + 交付历史）
//
//   与 v1 的 task_schedule / task_run 并存，v1 不动（向后兼容旧数据 / 旧 IPC）。
//   v2 两张表：
//     scheduled_task      任务记录（rule_json + 已提交目标 scheduled_at + status）
//     scheduled_task_run  交付回执（每次投递一行，保留 prompt 便于回看）

export const MIGRATION_020_SCHEDULE_V2_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_task (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','inactive')),
  rule_json     TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  scheduled_at  TEXT NOT NULL,
  session_id    TEXT,
  last_run_at   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_task_status ON scheduled_task(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_task_session ON scheduled_task(session_id);

CREATE TABLE IF NOT EXISTS scheduled_task_run (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES scheduled_task(id) ON DELETE CASCADE,
  run_id        TEXT,
  session_id    TEXT,
  scheduled_at  TEXT NOT NULL,
  delivered_at  TEXT NOT NULL,
  finished_at   TEXT,
  status        TEXT,
  error         TEXT,
  prompt        TEXT,
  usage_json    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_scheduled_task_run_task ON scheduled_task_run(task_id, delivered_at DESC);
`;
