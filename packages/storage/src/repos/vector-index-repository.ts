// SPEC §5.6.4 / §8.4 / §12.1 / §5.6.2 / §19 M3-04 — VectorIndexRepository
//
//   职责：
//     1) index_meta「三元组」embed_backend/model/dims（§8.4 切换后端被拒）
//     2) index_chunk 原文（§5.6.2 约束 2：不含前缀）+ vector BLOB（§12.1 降级路径）
//
// §12.1 设计要求 `memory_vec` / `index_chunk_vec` 是 vec0 虚拟表（sqlite-vec）；
// 沙箱无 sqlite-vec prebuilt（M3-01 未装，§18.3 三平台 prebuild 待 M6-02），故 vec0 留空，
// 本 repo 把向量落进 `index_chunk.vector BLOB`，由 Node 端用 CosineFallbackBackend 算 cosine
// （§3.2「同层降级」原则：sqlite-vec 到位后用 vec0 替代 BLOB 列；本表保留旧数据兼容）。

import {
  err,
  ok,
  type Result,
  type VectorBackendKind,
  VectorIndexIncompatibleError,
} from '@shanhai/contracts';
import type { DbHandle } from '../db/connection.ts';
import { Repository } from './repository.ts';

// §19 M3-04 — index_chunk 读行（含向量供 QueryService 内存 cosine）
export interface IndexChunkRow extends Record<string, unknown> {
  id: string;
  project_key: string;
  path: string;
  start_line: number;
  end_line: number;
  content: string;
  sha256: string;
  language: string | null;
  vector: Buffer | Uint8Array | null;
}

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

  // ─────────────────────────────────────────────────────────────
  //  §5.6.2 / §12.1 / §19 M3-04 — index_chunk 写入
  //    index_chunk.id 是 chunk UUID（写 VectorIndexRepository.fetchMeta 时已知）
  //    content 存原文，§5.6.2 约束 2 严禁 prefix
  //    vector BLOB 由 §12.1 降级路径写入；sqlite-vec 上线后该列改读 vec0（兼容期保留）
  // ─────────────────────────────────────────────────────────────

  // §19 M3-04：写原文 chunk（不含 prefix）。
  //   用 INSERT OR REPLACE 让「重跑同一 chunk」幂等；
  //   sha256 入参没用到（表里 sha256 列由 §5.6.6 chunker 写入留接口，M3-04 给 ''）。
  writeChunk(args: {
    id: string;
    projectKey: string;
    path: string;
    startLine: number;
    endLine: number;
    content: string;
    language: string | null;
  }): void {
    this.run(
      `INSERT OR REPLACE INTO index_chunk
        (id, project_key, path, start_line, end_line, content, sha256, language)
       VALUES (:id, :projectKey, :path, :startLine, :endLine, :content, :sha256, :language)`,
      {
        id: args.id,
        projectKey: args.projectKey,
        path: args.path,
        startLine: args.startLine,
        endLine: args.endLine,
        content: args.content,
        sha256: '',
        language: args.language,
      },
    );
  }

  // §19 M3-04：把向量写入对应 chunk 的 vector BLOB（Float32Array → little-endian Buffer）。
  //   metadata 暂未落表（M3-04 不需要；M5-22 引 vec0 元数据列时可加 metadata_json）。
  writeVector(chunkId: string, _projectKey: string, vector: readonly number[]): void {
    const buf = encodeFloat32Le(vector);
    this.run(
      `UPDATE index_chunk
       SET vector = :buf
       WHERE id = :id`,
      { id: chunkId, buf },
    );
  }

  // §19 M3-04 / §8.4 — 读出某 project 全部 chunk（含向量），
  //   供 SqliteIndexSink / QueryService 做后续处理。
  //   toProjectCount 是 chunk_count 重算路径（M3-04/M5-22 都不强依赖，先不导出）。
  fetchChunksWithVectors(projectKey: string): IndexChunkRow[] {
    return this.all<IndexChunkRow>(
      `SELECT id, project_key, path, start_line, end_line, content, sha256, language, vector
       FROM index_chunk
       WHERE project_key = :projectKey`,
      { projectKey },
    );
  }

  // §19 M3-04 — 按 id 读一条 chunk（用于 unit test 校验）
  fetchChunkById(chunkId: string): IndexChunkRow | null {
    const row = this.get<IndexChunkRow>(
      `SELECT id, project_key, path, start_line, end_line, content, sha256, language, vector
       FROM index_chunk
       WHERE id = :id`,
      { id: chunkId },
    );
    return row ?? null;
  }

  // §19 M5-04 — 部分回滚后清理指定 path 的全部 chunks；
  //   上层 (kernel/runtime) 在 checkpoint_restore 成功后调用，触发 retrieval 重建。
  //   paths 为空数组 = 全量失效（与 §11.5 规则 4 一致：full restore 后索引全重建）。
  deleteChunksByPaths(projectKey: string, paths: readonly string[]): number {
    if (paths.length === 0) {
      // 全量失效
      const before = this.fetchChunksWithVectors(projectKey).length;
      this.run(`DELETE FROM index_chunk WHERE project_key = :projectKey`, { projectKey });
      this.run(
        `UPDATE index_meta
         SET chunk_count = 0, last_indexed_at = NULL
         WHERE project_key = :projectKey`,
        { projectKey },
      );
      return before;
    }
    // 部分失效（按 path IN (?,?,...) 批量删）
    const placeholders = paths.map((_, i) => `:p${i}`).join(',');
    const params: Record<string, unknown> = { projectKey };
    for (const [i, p] of paths.entries()) params[`p${i}`] = p;
    const before = this.fetchChunksWithVectors(projectKey).filter((c) =>
      paths.includes(c.path),
    ).length;
    this.run(
      `DELETE FROM index_chunk
       WHERE project_key = :projectKey AND path IN (${placeholders})`,
      params,
    );
    // 同步 chunk_count（重算）
    const after = this.fetchChunksWithVectors(projectKey).length;
    this.run(`UPDATE index_meta SET chunk_count = :count WHERE project_key = :projectKey`, {
      projectKey,
      count: after,
    });
    return before;
  }
}

// §12.1：Float32 LE 编码。BLOB 是按字节存，所以这里把 Vector Record 序列化为 Float32Array
//   的 ArrayBuffer（length=4*vector.length=384 时为 1536 字节）。
//   解码端再 BufferToFloat32LE 即可；M3-04 QueryService 用同样方法反序列化。
export function encodeFloat32Le(vector: readonly number[]): Buffer {
  const buf = Buffer.alloc(vector.length * 4);
  for (let i = 0; i < vector.length; i += 1) {
    buf.writeFloatLE(vector[i] ?? 0, i * 4);
  }
  return buf;
}

// §12.1 反序列化：BLOB → Float32 数组。M3-04 QueryService 用此算 cosine。
//   不可变 string/Array 视图：返回新数组避免与 BUFFER 实例共享底层内存。
export function decodeFloat32Le(buf: Buffer | Uint8Array | null): number[] {
  if (!buf) return [];
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (view.length % 4 !== 0) return [];
  const out: number[] = new Array(view.length / 4);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = view.readFloatLE(i * 4);
  }
  return out;
}
