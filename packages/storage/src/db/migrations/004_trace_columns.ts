// SPEC §12.1 / §15.2 / §19 M5-17 / ADR-0051 — Migration 004
//   §12.1 字面 trace 表 CREATE（migration 001）有 id / session_id / run_id /
//   parent_id / name / kind / started_at / duration_ms / status / attrs_json /
//   tokens / cost_usd 列，但**缺 §15.2 §3814 Span 形状要求的两列**：
//     * `trace_id TEXT` — §15.2 §3817：span.traceId（顶层 span.id 同值）
//     * `events_json TEXT NOT NULL DEFAULT '[]'` — §15.2 §3826：span 生命周期子事件序列
//   补这两列后 TraceRepository 才能完整持久化 §15.2 字面 Span。
//
//   v1 范围（ADR-0051 §3）：30 天 / 50 万条 GC 调度**不**在此 migration 加，由
//   §15.2 §3837 字面 §22 留后续卡。

export const MIGRATION_004_TRACE_COLUMNS_SQL = `
ALTER TABLE trace ADD COLUMN trace_id TEXT;
ALTER TABLE trace ADD COLUMN tokens_json TEXT;
ALTER TABLE trace ADD COLUMN events_json TEXT NOT NULL DEFAULT '[]';
CREATE INDEX idx_trace_session ON trace(session_id, started_at);
CREATE INDEX idx_trace_trace ON trace(trace_id, started_at);
`;
