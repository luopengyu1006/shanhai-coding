// P0/P1 — 记忆检索与观测基础设施
//   * memory_fts       : FTS5 倒排（内容由 MemorySearchRepository 用「汉字 bigram + 英文词」预分词写入）
//   * memory_vec       : 记忆向量（384 维 Float32 BLOB；sqlite-vec 未就绪时的降级路径，与 002 同型）
//   * memory_exposure  : 曝光日志（哪一轮注入了哪条记忆；归因/调优的前提）
//
// 设计取舍：
//   - FTS5 不使用 trigram tokenizer（旧版 SQLite 可能不编译），改用 unicode61 + JS 预分词；
//     中文按 bigram 切分，英文按词切分，避免 CJK 被当成一个整词。
//   - 不建触发器：写入/更新/删除统一走 MemoryStore → MemorySearchRepository，
//     避免 repo 之外的写路径（面板 / reconcile）与索引漂移；启动时按行数对账兜底重建。
export const MIGRATION_010_MEMORY_RETRIEVAL_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  id UNINDEXED,
  content_tokens,
  detail_tokens,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS memory_vec (
  entry_id   TEXT PRIMARY KEY REFERENCES memory(id) ON DELETE CASCADE,
  model      TEXT NOT NULL,
  dims       INTEGER NOT NULL,
  vector     BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_vec_model ON memory_vec(model, dims);

CREATE TABLE IF NOT EXISTS memory_exposure (
  id            TEXT PRIMARY KEY,
  run_id        TEXT,
  session_id    TEXT NOT NULL,
  entry_id      TEXT NOT NULL,
  turn_index    INTEGER NOT NULL DEFAULT 0,
  zone          TEXT NOT NULL,
  rank          INTEGER NOT NULL,
  score         REAL NOT NULL,
  channels_json TEXT NOT NULL DEFAULT '{}',
  tokens        INTEGER NOT NULL DEFAULT 0,
  injected      INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_exposure_session ON memory_exposure(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_exposure_entry   ON memory_exposure(entry_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_exposure_run     ON memory_exposure(run_id);
`;
