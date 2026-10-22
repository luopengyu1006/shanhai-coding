// P2 — Stable Memory Pack（缓存前缀内的常驻记忆）
//
//   设计要点（§9.3 / §9.4）：
//   * 每个 scope（project）维护一条 published pack + 历史 retired 版本，可回滚
//   * pack 是「编译产物」：内容寻址（id = hash(scope|compiler|entries)），不含时间戳
//   * 只在 epoch 边界发布新版本；run 内读取的是冻结快照
//
//   注意：不复用 memory 表，避免 pack 内容参与 recall / FTS 索引。
export const MIGRATION_011_MEMORY_PACK_SQL = `
CREATE TABLE IF NOT EXISTS memory_pack (
  id                   TEXT PRIMARY KEY,
  scope_key            TEXT NOT NULL,
  version              INTEGER NOT NULL,
  content_hash         TEXT NOT NULL,
  entries_json         TEXT NOT NULL,
  rendered_text        TEXT NOT NULL,
  tokens               INTEGER NOT NULL,
  entry_count          INTEGER NOT NULL,
  published_session_id TEXT,
  status               TEXT NOT NULL CHECK (status IN ('published','retired')),
  compiled_at          TEXT NOT NULL,
  published_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_pack_scope
  ON memory_pack(scope_key, status, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_pack_scope_version
  ON memory_pack(scope_key, version);
`;
