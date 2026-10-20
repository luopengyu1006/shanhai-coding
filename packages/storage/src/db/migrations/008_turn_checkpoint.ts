// 一轮输入的回退点（turn checkpoint）
//
// 与文件快照和会话事件流的关系：
//   * pre_commit  = 该轮第一次写操作之前的完整工作区树（影子 git 仓库 commit）
//   * post_commit = 该轮结束时的完整工作区树（用于精确归属本轮改了哪些文件）
//   * prompt_anchor_seq = 本轮 user message 在 session_event 中的 seq
//   * truncate_to_seq   = 回退时要截断到的 seq（该 user message 之前）
//
// 字段全部可空的部分都允许「只有提示词回退」的降级路径：
//   pre_commit/post_commit 为 NULL 时仍可 truncate 事件流。
//
// status 取值见 contracts/types/turn-checkpoint.ts。
export const MIGRATION_008_TURN_CHECKPOINT_SQL = `
CREATE TABLE turn_checkpoint (
  id                 TEXT PRIMARY KEY,
  session_id         TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  run_id             TEXT,
  project_key        TEXT NOT NULL,
  workspace_root     TEXT NOT NULL,
  pre_commit         TEXT,
  pre_tree           TEXT,
  post_commit        TEXT,
  post_tree          TEXT,
  prompt_anchor_seq  INTEGER NOT NULL,
  truncate_to_seq    INTEGER NOT NULL,
  prompt_message_id  TEXT,
  input_preview      TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL,
  file_count         INTEGER NOT NULL DEFAULT 0,
  error              TEXT,
  created_at         TEXT NOT NULL,
  captured_at        TEXT,
  finalized_at       TEXT
);
CREATE INDEX idx_turn_checkpoint_session ON turn_checkpoint(session_id, created_at DESC);
CREATE INDEX idx_turn_checkpoint_status  ON turn_checkpoint(session_id, status);
`;
