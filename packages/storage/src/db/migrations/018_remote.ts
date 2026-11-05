// §remote-v1 — 飞书（IM）远程控制层持久化。
//
//   四张表解决四件事：
//     1) remote_session   每条 codeL session 是由哪个飞书会话/话题创建的（历史列表反向查询）
//     2) remote_thread    飞书会话/话题的「当前会话指针」（无绑定 → 发启动卡；有绑定 → 直接发任务）
//     3) remote_pending_map  requestId ↔ 飞书卡片 message_id（改卡片 / 幂等 / 超时对账）
//     4) remote_event_seen  飞书事件重推幂等（event_id 唯一）
//
//   session_id 外键：session 删除时 remote_session 级联清理；remote_thread 置 NULL
//   （保留「该话题曾用过哪个项目」的信息，下一条消息重新走启动卡）。

export const MIGRATION_018_REMOTE_SQL = `
CREATE TABLE remote_session (
  session_id     TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
  platform       TEXT NOT NULL,
  chat_id        TEXT NOT NULL,
  thread_key     TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  title          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE INDEX idx_remote_session_chat
  ON remote_session(platform, chat_id, created_at DESC);

CREATE TABLE remote_thread (
  platform       TEXT NOT NULL,
  chat_id        TEXT NOT NULL,
  thread_key     TEXT NOT NULL,
  session_id     TEXT REFERENCES session(id) ON DELETE SET NULL,
  workspace_root TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (platform, chat_id, thread_key)
);

CREATE TABLE remote_pending_map (
  request_id TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  platform   TEXT NOT NULL,
  chat_id    TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  state      TEXT NOT NULL,
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_remote_pending_chat
  ON remote_pending_map(platform, chat_id, state);

CREATE TABLE remote_event_seen (
  event_id    TEXT PRIMARY KEY,
  platform    TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE INDEX idx_remote_event_seen_at ON remote_event_seen(received_at);
`;
