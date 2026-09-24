// SPEC §5.6.4 / §8.4 / §12.1 三向维度校验

//   embedding_backend / embedding_model / embedding_dims 三者一致时索引有效
//   切换后端或模型后，旧库必须显式重建（§8.4 「切换后端后旧库被拒并要求显式重建」）
//
// 本 repo 不直接持有向量；它管理 index_meta 的「元数据三元组」与「当前期望三元组」对比。
// 实际向量写入与查询由 @shanhai/retrieval 的 VectorBackend 负责。

import {
  err,
  ok,
  type Result,
  type VectorBackendKind,
  VectorIndexIncompatibleError,
} from '@shanhai/contracts';
import type { DbHandle } from '../db/connection.ts';
import { Repository } from './repository.ts';

export interface VectorIndexMeta {
  projectKey: string;
  backend: VectorBackendKind;
  model: string;
  dims: number;
  recordCount: number;
  lastIndexedAt: string | null;
}

export interface VectorIndexSpecRow {
  backend: VectorBackendKind;
  model: string;
  dims: number;
}

// §8.4 / §5.6.4 三向校验：当前 index_meta 记录 vs 期望 spec
//   任一字段不一致 → err(VectorIndexIncompatibleError)，
//   要求调用方显式调用 rebuild() 把整个索引清空重建。
//   维度不一致是 §5.6.4「禁止行为」中的核心：禁止零填充 / 截断 / 混用 / 静默重建。
export function verifyVectorIndexCompatibility(
  meta: VectorIndexMeta | null,
  spec: VectorIndexSpecRow,
): Result<VectorIndexMeta | null, InstanceType<typeof VectorIndexIncompatibleError>> {
  if (!meta) {
    // 首次索引：返回 ok 但 meta=null 留给上层走首次初始化路径
    return ok(null);
  }
  if (meta.backend !== spec.backend) {
    return err(
      new VectorIndexIncompatibleError({
        message: `vector index backend mismatch: stored=${meta.backend} expected=${spec.backend}`,
        details: {
          projectKey: meta.projectKey,
          storedBackend: meta.backend,
          storedModel: meta.model,
          storedDims: meta.dims,
          expectedBackend: spec.backend,
          expectedModel: spec.model,
          expectedDims: spec.dims,
          action: 'rebuild_index',
        },
      }),
    );
  }
  if (meta.model !== spec.model) {
    return err(
      new VectorIndexIncompatibleError({
        message: `vector index model mismatch: stored=${meta.model} expected=${spec.model}`,
        details: {
          projectKey: meta.projectKey,
          storedBackend: meta.backend,
          storedModel: meta.model,
          storedDims: meta.dims,
          expectedBackend: spec.backend,
          expectedModel: spec.model,
          expectedDims: spec.dims,
          action: 'rebuild_index',
        },
      }),
    );
  }
  if (meta.dims !== spec.dims) {
    return err(
      new VectorIndexIncompatibleError({
        message: `vector index dims mismatch: stored=${meta.dims} expected=${spec.dims}`,
        details: {
          projectKey: meta.projectKey,
          storedBackend: meta.backend,
          storedModel: meta.model,
          storedDims: meta.dims,
          expectedBackend: spec.backend,
          expectedModel: spec.model,
          expectedDims: spec.dims,
          action: 'rebuild_index',
        },
      }),
    );
  }
  return ok(meta);
}

// better-sqlite3 返回行结构不强类型——这里用 Record<string, unknown> 形式
// 让 Repository.all<T> 的泛型约束满足
interface IndexMetaRow extends Record<string, unknown> {
  project_key: string;
  embedding_backend: string | null;
  embedding_model: string | null;
  embedding_dims: number | null;
  chunk_count: number | null;
  last_indexed_at: string | null;
}

export class VectorIndexRepository extends Repository {
  constructor(db: DbHandle) {
    super(db);
  }

  // SELECT 一条 index_meta 记录，转成强类型 VectorIndexMeta
  //   未找到时返回 null（首次索引）
  fetchMeta(projectKey: string): VectorIndexMeta | null {
    const row = this.all<IndexMetaRow>(
      `SELECT project_key, embedding_backend, embedding_model, embedding_dims, chunk_count, last_indexed_at
       FROM index_meta
       WHERE project_key = :projectKey`,
      { projectKey },
    )[0];
    if (!row) return null;
    if (!row.embedding_backend || !row.embedding_model || row.embedding_dims === null) {
      return null;
    }
    return {
      projectKey: row.project_key,
      backend: row.embedding_backend as VectorBackendKind,
      model: row.embedding_model,
      dims: row.embedding_dims,
      recordCount: row.chunk_count ?? 0,
      lastIndexedAt: row.last_indexed_at,
    };
  }

  // §8.4 首次索引时调用：写入三元组 + record_count
  //   任何字段被改写 → 调用方应先 delete 旧记录再 insert
  initIfMissing(projectKey: string, spec: VectorIndexSpecRow): void {
    const existing = this.fetchMeta(projectKey);
    if (existing) return;
    this.run(
      `UPDATE index_meta
       SET embedding_backend = :backend,
           embedding_model   = :model,
           embedding_dims    = :dims
       WHERE project_key = :projectKey`,
      {
        projectKey,
        backend: spec.backend,
        model: spec.model,
        dims: spec.dims,
      },
    );
  }

  // §8.4 切换后端/模型后显式调用：清空三元组 + 触发 @shanhai/retrieval 重建
  //   清空 embedding_* 字段让 verifyVectorIndexCompatibility 回到「首次索引」路径
  resetSpec(projectKey: string): void {
    this.run(
      `UPDATE index_meta
       SET embedding_backend = NULL,
           embedding_model   = NULL,
           embedding_dims    = NULL,
           chunk_count       = 0
       WHERE project_key = :projectKey`,
      { projectKey },
    );
  }

  // upsert record count（在 retrieval 完成一批向量写入后调用）
  updateStats(projectKey: string, recordCount: number): void {
    this.run(
      `UPDATE index_meta
       SET chunk_count    = :recordCount,
           last_indexed_at = :now
       WHERE project_key = :projectKey`,
      {
        projectKey,
        recordCount,
        now: new Date().toISOString(),
      },
    );
  }
}
