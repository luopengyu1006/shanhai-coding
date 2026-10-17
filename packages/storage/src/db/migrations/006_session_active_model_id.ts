// SPEC §19 M5+（v1.92+）— Migration 006
//   Session 表加 `active_model_id` 列（per-session 模型绑定）。
//
//   落地路径：
//     1) `ALTER TABLE session ADD COLUMN active_model_id TEXT`
//     2) `idx_session_active_model` 索引（便于按模型过滤 session；M5+ 续卡用）
//
//   §0.1 硬规则 9：仅加列 + 索引；不动 storage schema 其它部分；不动现有
//        migration（001-005 全部保留）。
//
//   §0.4 显式失败：SQLite `ALTER TABLE ADD COLUMN` 不允许 NOT NULL 约束
//        不带 DEFAULT —— 故用 TEXT NULL（默认 NULL = 走 models.json.activeModelId 兜底）。
//
//   §0.1 硬规则 10：失败不阻塞；migration runner 会记失败但继续。

export const MIGRATION_006_SESSION_ACTIVE_MODEL_ID_SQL = `
ALTER TABLE session ADD COLUMN active_model_id TEXT;
CREATE INDEX idx_session_active_model ON session(active_model_id) WHERE active_model_id IS NOT NULL;
`;
