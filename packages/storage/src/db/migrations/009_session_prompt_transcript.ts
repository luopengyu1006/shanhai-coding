// 跨轮 prompt transcript（方案 A）—— 把上一轮 run 实际使用的 LlmMessage[]
// 原样持久化，下一次用户轮直接续在它后面，避免 text-only history 丢 tool_calls /
// tool results 导致 prefix cache 在第一次工具调用处断开。
//
// 与 session_event / human_input_pending 的关系：
//   * session_event 是 UI / 审计事实源，投影 history 时会丢 tool 链路；
//   * human_input_pending 只在 ask_user 挂起时临时保存 messageLog；
//   * 本表是「每个 session 最近一次 run 的 prompt 消息」的长期快照，
//     每次 run 结束覆盖写，session 删除时随 FK CASCADE 清理。
//
// 字段设计：
//   session_id        PK + FK → session(id)
//   message_log_json  LlmMessage[] 序列化（含 assistant.toolCalls / role:'tool'）
//   message_count     消息条数（调试 / 观测）
//   token_estimate    contracts.estimateMessagesTokens 的估算值（裁剪策略用）
//   updated_at        写入时刻
export const MIGRATION_009_SESSION_PROMPT_TRANSCRIPT_SQL = `
CREATE TABLE session_prompt_transcript (
  session_id        TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
  message_log_json  TEXT NOT NULL,
  message_count     INTEGER NOT NULL,
  token_estimate    INTEGER NOT NULL,
  updated_at        TEXT NOT NULL
);
`;
