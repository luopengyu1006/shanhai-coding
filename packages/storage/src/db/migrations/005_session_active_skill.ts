// SPEC §34.4.1 Phase 3 余项 / §19 L1.6 / ADR-0068（v1.76）— Migration 005
//   Session 表加 `active_skill` 列（session-level skill 持久化）
//
//   落地路径：
//     1) `ALTER TABLE session ADD COLUMN active_skill TEXT`（v1.74 L5.3 把
//        `Session.activeSkill: string | null` 字段加到 contracts，但 SQLite
//        列还没建 —— rowToSession 之前用 `as ProjectKeyId` 同型恢复占位）
//     2) 加 `idx_session_active_skill` 索引（便于按激活 skill 过滤 session 列表；
//        §34.4.1 M5-09 Phase 2 / fork 续卡会用到）
//
//   §0.1 硬规则 9：仅加列 + 索引；不动 storage schema 其它部分；不动现有
//        migration（001-004 全部保留）。
//
//   §0.4 显式失败：SQLite `ALTER TABLE ADD COLUMN` 不允许有 NOT NULL 约束
//        不带 DEFAULT —— 故用 TEXT NULL（默认 NULL）。
//
//   §0.1 硬规则 10：失败不阻塞；migration runner 会记失败但继续。

export const MIGRATION_005_SESSION_ACTIVE_SKILL_SQL = `
ALTER TABLE session ADD COLUMN active_skill TEXT;
CREATE INDEX idx_session_active_skill ON session(active_skill) WHERE active_skill IS NOT NULL;
`;
