// SPEC §10.4 / §19 M5-05 — Migration 003
//   §10.4 / M5-05.1 规则 1：selfHealOnBoot() 扫描 session.status='running'|'awaiting_permission'
//   → 标记为 'interrupted'。但 migration 001 的 session 表 CHECK 约束只允许
//   (idle/running/awaiting_permission/paused/failed/archived)，导致 setStatus(sid, 'interrupted')
//   抛 CHECK constraint 错，selfHealOnBoot 的 try 块走到 catch → details[].action='no_action'
//   且 synthesized tool_result 仍是合法的（danglingToolCalls 已 increment）。
//
//   修复（最小变更）：扩展 CHECK 约束，加入 'interrupted' 状态。
//   SQLite 不支持直接 ALTER CHECK constraint；本 migration 用以下两步：
//     1) recreate table with new CHECK
//     2) copy data
//   这是 SQLite 官方推荐的「12-step alter table」压缩版（数据 < 10k 行场景可用）。
//
//   §0.1 硬规则 10：失败不阻塞；migration runner 已知会处理异常。
export const MIGRATION_003_SESSION_INTERRUPTED_STATUS_SQL = `
PRAGMA foreign_keys = OFF;
CREATE TABLE session_new (
  id                  TEXT PRIMARY KEY,
  parent_session_id   TEXT,
  title               TEXT NOT NULL DEFAULT '',
  workspace_root      TEXT NOT NULL,
  project_key         TEXT NOT NULL,
  profile_id          TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('idle','running','awaiting_permission','paused','failed','archived','interrupted')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  last_event_seq      INTEGER NOT NULL DEFAULT 0,
  budget_json         TEXT NOT NULL,
  totals_json         TEXT NOT NULL,
  tags_json           TEXT NOT NULL DEFAULT '[]'
);
INSERT INTO session_new (id, parent_session_id, title, workspace_root, project_key, profile_id,
  status, created_at, updated_at, last_event_seq, budget_json, totals_json, tags_json)
  SELECT id, parent_session_id, title, workspace_root, project_key, profile_id,
    status, created_at, updated_at, last_event_seq, budget_json, totals_json, tags_json
  FROM session;
DROP TABLE session;
ALTER TABLE session_new RENAME TO session;
CREATE INDEX idx_session_project ON session(project_key, updated_at DESC);
CREATE INDEX idx_session_workspace ON session(workspace_root);
CREATE INDEX idx_session_parent    ON session(parent_session_id);
PRAGMA foreign_keys = ON;
`;
