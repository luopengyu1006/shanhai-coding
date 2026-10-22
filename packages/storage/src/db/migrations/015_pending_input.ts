// P2 — Migration 015
//   pending_input 表 —— 把「运行中排队等待发送」的用户消息持久化到 SQLite。
//
//   落地动机：
//     1. 进程崩溃 / 用户主动重启后，排队中的消息不丢（旧实现纯内存，重启即清空且无提示）
//     2. 多会话并行时各自独立恢复（session_id 为 key 之一）
//     3. 会话被删除时 CASCADE 自动清掉其排队消息（不会往已删会话里继续发）
//
//   字段设计：
//     id          PK —— 主进程生成的稳定 id（renderer 取消 / 去重用）
//     session_id  FK → session(id) ON DELETE CASCADE
//     text        用户原文（派发时才会写进 session_event）
//     created_at  入队时刻；按它 + rowid 保证 FIFO 顺序
//
//   §0.1 hard rule 10：migration 失败不阻塞启动；runner 会跳过失败版本继续跑。

export const MIGRATION_015_PENDING_INPUT_SQL = `
CREATE TABLE pending_input (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  text        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE INDEX idx_pending_input_session ON pending_input(session_id, created_at);
`;
