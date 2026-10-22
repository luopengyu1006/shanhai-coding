// P4/P5 修复 — 固化互斥锁 + Pack 回滚锁定
//
//   * memory_pack.pinned : 1 = 用户回滚后锁定的版本；自动 epoch 不得覆盖
//   * memory_job_lock    : 跨进程租约锁（desktop / memoryd 同时整理记忆时互斥）
//
//   租约而不是长事务：固化过程中有 embedding await，不能一直持有 SQLite 写事务。
//   owner 用随机 UUID，expires_at 兜底进程崩溃（5 分钟后自动可抢占）。
export const MIGRATION_014_MEMORY_ROLLBACK_LOCK_SQL = `
ALTER TABLE memory_pack ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS memory_job_lock (
  name       TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
`;
