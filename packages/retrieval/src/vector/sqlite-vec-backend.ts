// SPEC §18.3 / §8.4 sqlite-vec 后端实现
//   通过 better-sqlite3 的 loadExtension() 加载 sqlite-vec loadable extension
//   使用 vec0 虚拟表 + KNN 查询：SELECT ... WHERE vector MATCH :q ORDER BY distance LIMIT k
//
// 注意：本文件**不直接 import sqlite-vec npm 包**——SPEC §18.3 「CI 三平台预编译并缓存」
// 由 M6-02 落地；本文件假定调用方已经：
//   1. 定位到当前平台的 .dll/.dylib/.so 路径（<userData>/native/...）
//   2. 调用 openDb() 拿到 DbHandle
//   3. 传入 extensionPath
//
// 加载失败 → SqliteVecLoadError → 上层转 E_VECTOR_BACKEND_UNAVAILABLE 并降级 cosine-js

import {
  err,
  ok,
  type Result,
  type VectorBackend,
  type VectorBackendCapabilities,
  VectorBackendUnavailableError,
  VectorDimMismatchError,
  VectorQueryDimMismatchError,
  type VectorRecord,
  type VectorSearchHit,
  type VectorSearchQuery,
} from '@shanhai/contracts';
import type { DbHandle } from '@shanhai/storage';
import {
  detectSqliteVecLoaded,
  loadSqliteVecExtension,
  SqliteVecLoadError,
} from '@shanhai/storage';

export interface SqliteVecBackendOptions {
  db: DbHandle;
  extensionPath: string;
  entryPoint?: string;
  dims: number;
}

// 表名设计：每个 projectKey 一张 vec0 表，避免跨项目污染
//   表名 sanitize：仅允许 [a-zA-Z0-9_-]
function tableName(projectKey: string): string {
  const safe = projectKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return `vec_${safe}`;
}

// SPEC §18.3「按 projectKey 划分的 vec0 虚拟表」：
//   id TEXT PRIMARY KEY + vector float[dims]
//   metadata 用 JSON 存到 id 之外的列（vec0 不支持原生 metadata filter；M3-05 由 §8.3 RRF 把
//   metadata 过滤下放到 lexical/syntax 通道，semantic 通道只做语义匹配）
function ddl(projectKey: string, dims: number): string {
  const t = tableName(projectKey);
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${t} USING vec0(
    id TEXT PRIMARY KEY,
    vector float[${dims}]
  )`;
}

export class SqliteVecBackend implements VectorBackend {
  readonly kind = 'sqlite-vec' as const;
  readonly dims: number;
  private readonly db: DbHandle;
  private readonly created = new Set<string>();

  private constructor(db: DbHandle, dims: number) {
    this.db = db;
    this.dims = dims;
  }

  // §18.3 工厂：先尝试 loadExtension；失败返回 err 让上层降级 cosine-js
  static create(opts: SqliteVecBackendOptions): Result<SqliteVecBackend> {
    if (!Number.isInteger(opts.dims) || opts.dims <= 0) {
      return err(
        new VectorDimMismatchError({
          message: `SqliteVecBackend: dims must be positive integer, got ${opts.dims}`,
          details: { dims: opts.dims },
        }),
      );
    }
    try {
      loadSqliteVecExtension(opts.db, {
        extensionPath: opts.extensionPath,
        ...(opts.entryPoint !== undefined ? { entryPoint: opts.entryPoint } : {}),
      });
    } catch (e: unknown) {
      const msg = e instanceof SqliteVecLoadError ? e.message : String(e);
      return err(
        new VectorBackendUnavailableError({
          message: `sqlite-vec load failed: ${msg}`,
          cause: e,
          details: { extensionPath: opts.extensionPath },
        }),
      );
    }
    if (!detectSqliteVecLoaded(opts.db)) {
      return err(
        new VectorBackendUnavailableError({
          message: `sqlite-vec extension loaded but vec0 virtual table unavailable`,
          details: { extensionPath: opts.extensionPath },
        }),
      );
    }
    return ok(new SqliteVecBackend(opts.db, opts.dims));
  }

  capabilities(): VectorBackendCapabilities {
    return {
      kind: 'sqlite-vec',
      dims: this.dims,
      supportsMetadataFilter: false,
      persistent: true,
    };
  }

  private ensureTable(projectKey: string): void {
    if (this.created.has(projectKey)) return;
    this.db.exec(ddl(projectKey, this.dims));
    this.created.add(projectKey);
  }

  async upsert(records: readonly VectorRecord[]): Promise<void> {
    if (records.length === 0) return;
    // 分组 by projectKey，每组用一次事务
    const byProject = new Map<string, VectorRecord[]>();
    for (const r of records) {
      if (r.vector.length !== this.dims) {
        throw new VectorDimMismatchError({
          message: `record ${r.id} dims=${r.vector.length} != backend dims=${this.dims}`,
          details: { id: r.id, got: r.vector.length, expected: this.dims },
        });
      }
      const list = byProject.get(r.projectKey) ?? [];
      list.push(r);
      byProject.set(r.projectKey, list);
    }
    for (const [pk, list] of byProject) {
      this.ensureTable(pk);
      const t = tableName(pk);
      // vec0 的 KNN INSERT：先 DELETE 再 INSERT（vec0 不支持 OR REPLACE 标准语义）
      this.db.transaction(() => {
        const del = this.db.prepare(`DELETE FROM ${t} WHERE id = :id`);
        const ins = this.db.prepare(`INSERT INTO ${t}(id, vector) VALUES (:id, :vec)`);
        for (const r of list) {
          del.run({ id: r.id });
          ins.run({ id: r.id, vec: floatArrayToBlob(r.vector) });
        }
      })();
    }
  }

  async search(query: VectorSearchQuery): Promise<VectorSearchHit[]> {
    if (query.vector.length !== this.dims) {
      throw new VectorQueryDimMismatchError({
        message: `query dims=${query.vector.length} != backend dims=${this.dims}`,
        details: { got: query.vector.length, expected: this.dims },
      });
    }
    this.ensureTable(query.projectKey);
    const t = tableName(query.projectKey);
    const topK = query.topK;
    // sqlite-vec 的 KNN 语法：
    //   SELECT id, distance FROM <t>
    //   WHERE vector MATCH :q
    //   ORDER BY distance
    //   LIMIT :k
    const stmt = this.db.prepare(
      `SELECT id, distance FROM ${t}
       WHERE vector MATCH :q
       ORDER BY distance
       LIMIT :k`,
    );
    const rows = stmt.all({
      q: floatArrayToBlob(query.vector),
      k: topK,
    }) as Array<{ id: string; distance: number }>;
    return rows.map((r) => ({ id: r.id, score: -r.distance }));
  }

  async delete(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    for (const t of this.created) {
      this.db.prepare(`DELETE FROM ${tableName(t)} WHERE id = :id`).run({ id: ids });
    }
  }

  async size(projectKey: string): Promise<number> {
    if (!this.created.has(projectKey)) return 0;
    const stmt = this.db.prepare(`SELECT COUNT(*) AS n FROM ${tableName(projectKey)}`);
    const row = stmt.get() as { n: number } | undefined;
    return row?.n ?? 0;
  }

  async close(): Promise<void> {
    // sqlite-vec extension 跟随 db 生命周期，db.close() 时自动卸载
    // 这里只清表缓存
    this.created.clear();
  }
}

// vec0 要求 vector 列以 BLOB 形式传入 float32 little-endian 数组
function floatArrayToBlob(v: readonly number[]): Buffer {
  const buf = Buffer.alloc(v.length * 4);
  for (let i = 0; i < v.length; i += 1) {
    buf.writeFloatLE(v[i] ?? 0, i * 4);
  }
  return buf;
}
