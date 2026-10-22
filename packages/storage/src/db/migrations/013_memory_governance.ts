// P4 — 固化 / 待确认队列 / 触发式记忆
//
//   * memory.trigger_json      : 触发条件（command / error_signature / file_glob），可空
//   * memory_review_item       : 自动裁决不确定时进入「待确认队列」，由用户批准/拒绝
//   * memory_consolidation     : 固化记录（canonical ← sources），支持回滚
//
//   设计取舍：
//     - 触发条件与条目同生共死（同一行），避免额外 join
//     - 待确认项只存引用与建议动作，不复制正文；条目被删后由读取侧过滤
//     - 固化记录只追加；回滚时写 reverted_at（审计可追溯）
export const MIGRATION_013_MEMORY_GOVERNANCE_SQL = `
ALTER TABLE memory ADD COLUMN trigger_json TEXT;

CREATE TABLE IF NOT EXISTS memory_review_item (
  id               TEXT PRIMARY KEY,
  scope_key        TEXT NOT NULL,
  kind             TEXT NOT NULL,
  reason           TEXT NOT NULL,
  entry_ids_json   TEXT NOT NULL,
  suggested_action TEXT NOT NULL,
  summary          TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  created_at       TEXT NOT NULL,
  resolved_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_review_scope ON memory_review_item(scope_key, status, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_consolidation (
  id            TEXT PRIMARY KEY,
  scope_key     TEXT NOT NULL,
  canonical_id  TEXT NOT NULL,
  source_ids_json TEXT NOT NULL,
  source_status_json TEXT NOT NULL DEFAULT '{}',
  strategy      TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  reverted_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_consolidation_scope ON memory_consolidation(scope_key, created_at DESC);
`;
