// P3 — 价值闭环（归因 + utility）
//
//   * memory.utility         : 记忆「是否有用」的 EMA 评分（0..1），参与召回/注入/Pack 排序
//   * memory.confirmations   : 正向确认次数（Beta 校准）
//   * memory.contradictions  : 负向/矛盾次数
//   * memory_outcome         : 每次归因信号（reward/weight/evidence）——可审计、可回放
//
//   设计取舍：
//     - utility 不回写 markdown（markdown 是「人可编辑的源」，utility 是派生统计）
//     - outcome 只增不删，后续 P4 可据此做固化与遗忘
export const MIGRATION_012_MEMORY_ATTRIBUTION_SQL = `
ALTER TABLE memory ADD COLUMN utility REAL NOT NULL DEFAULT 0.5;
ALTER TABLE memory ADD COLUMN confirmations INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory ADD COLUMN contradictions INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS memory_outcome (
  id            TEXT PRIMARY KEY,
  run_id        TEXT,
  session_id    TEXT NOT NULL,
  entry_id      TEXT NOT NULL,
  signal        TEXT NOT NULL,
  reward        REAL NOT NULL,
  weight        REAL NOT NULL,
  evidence_json TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_outcome_entry ON memory_outcome(entry_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_outcome_run   ON memory_outcome(run_id);
CREATE INDEX IF NOT EXISTS idx_memory_outcome_session ON memory_outcome(session_id, created_at DESC);
`;
