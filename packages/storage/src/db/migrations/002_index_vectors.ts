// SPEC §5.6.4 / §12.1 / §19 M3-04 — Migration 002
//   §12.1 设计要求 `memory_vec` / `index_chunk_vec` 是 vec0 虚拟表（sqlite-vec）；
//   沙箱无 sqlite-vec prebuilt（M3-01 未装，§18.3 三平台 prebuild 待 M6-02），本 migration
//   提供**降级路径**：在 `index_chunk` 加 `vector BLOB` 列（Float32 × 384 = 1536 bytes），
//   cosine 距离由 Node 端算（CosineFallbackBackend）。
//   §3.2「同层降级」原则：sqlite-vec 到位后用 vec0 替代 BLOB 列；本 migration 保留以保证
//   旧数据可读。
export const MIGRATION_002_INDEX_VECTORS_SQL = `
ALTER TABLE index_chunk ADD COLUMN vector BLOB;
CREATE INDEX idx_chunk_vector_nonnull ON index_chunk(project_key) WHERE vector IS NOT NULL;
`;
