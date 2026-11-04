// 提问点回退（ask anchor）
//
// 方案 B：ask_user 挂起时额外落一条 kind='ask' 的回退点，用于「回到提问那一刻重选答案」。
//   * kind='ask' 的行 pre_commit/pre_tree = 提问时刻的完整工作区快照
//     （**包含提问之前本轮已经写入的文件** —— 回退到该点不会撤销它们）；
//   * truncate_to_seq = 挂起时的 lastSeq（question.asked 不落 session_event，
//     所以必须在挂起时取，事后查不到）；
//   * question_json = 重建 resume payload 所需的快照：
//     { questions, messageLog, pendingToolCallId, llmToolCallId, runId, requestId }
//
// 普通轮次的行 kind='turn'，行为与迁移 008 完全一致。
export const MIGRATION_017_TURN_CHECKPOINT_ASK_SQL = `
ALTER TABLE turn_checkpoint ADD COLUMN kind TEXT NOT NULL DEFAULT 'turn';
ALTER TABLE turn_checkpoint ADD COLUMN question_json TEXT;
CREATE INDEX idx_turn_checkpoint_kind ON turn_checkpoint(session_id, kind);
`;
