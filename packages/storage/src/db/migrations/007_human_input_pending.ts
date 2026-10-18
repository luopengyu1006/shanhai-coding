// SPEC §human-input §multi-session / §cross-restart-recovery — Migration 007
//   human_input_pending 表 —— 把 ask_user 的真挂起状态持久化到 SQLite。
//
//   落地动机（替代上一版 InMemoryHumanInputBridge / InMemoryHumanInputResumeStore）：
//     1. desktop 重启后仍能恢复 ask_user 弹卡（用户切到对应 session 立刻看到）
//     2. 多 session 并发挂起互不覆盖（session_id 是 key 之一）
//     3. 取消 / abort / 提交都能原子清理（FK cascade + 显式 DELETE 双层兜底）
//     4. timeout 由 SQLite row 显式落表，进程重启后能从 createdAt/timeoutAt 重新判断
//
//   字段设计：
//     request_id        PK —— IPC 反查 + bridge 内 lookup key；进程内全局唯一（bridge 内部 UUID）
//     session_id        FK → session(id)；删 session 时 CASCADE 自动清挂起
//     run_id            触发该 ask 的 run（用于 orchestrator 投影）
//     tool_call_id      kernel 内部 UUID（kernel 追踪）
//     llm_tool_call_id  LLM 真实给的 tool_call.id（resumeHuman push role:'tool' 时用于匹配）
//                        两条 toolCallId 字段解耦：kernel 追踪 vs LLM 回的，详见 contracts.human-input.ts
//     questions_json    HumanInputQuestion[] 序列化（提问内容）
//     message_log_json  上一轮 run 的 messageLog（resumeHuman 拼回）
//     created_at        写入时刻，防御性 timeout 扫描锚点
//     timeout_at        过期时刻；可空 = 不超时（或已关闭超时）
//
//   §0.4 显式失败：questions_json / message_log_json 用 TEXT 不是 BLOB ——
//   SQLite TEXT 比 BLOB 调试更友好（lessons from 006 migration）。
//
//   §0.1 硬规则 10：migration 失败不阻塞启动；runner 会跳过失败的版本继续跑下一条。

export const MIGRATION_007_HUMAN_INPUT_PENDING_SQL = `
CREATE TABLE human_input_pending (
  request_id          TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  run_id              TEXT NOT NULL,
  tool_call_id        TEXT NOT NULL,
  llm_tool_call_id    TEXT NOT NULL,
  questions_json      TEXT NOT NULL,
  message_log_json    TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  timeout_at          TEXT
);

CREATE INDEX idx_hip_session ON human_input_pending(session_id, created_at);
CREATE INDEX idx_hip_timeout ON human_input_pending(timeout_at) WHERE timeout_at IS NOT NULL;
`;
