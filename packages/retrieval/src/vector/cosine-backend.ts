// SPEC §18.3 / §8.3 cosine-js 后端：纯 JS 余弦实现，进程内 Map 存储
//   用于 sqlite-vec 加载失败时的降级路径
//   性能特征：O(n·d) 全表扫描，10k chunk 内可接受；超过则应提示用户切到 sqlite-vec
//
// 不持久化（§18.3 「降级原则」：cosine-js 不落盘，重启即丢失）；
// 调用方负责在 init 时检测 sqlite-vec 不可用并降级。

import {
  err,
  ok,
  type Result,
  type VectorBackend,
  type VectorBackendCapabilities,
  VectorDimMismatchError,
  VectorQueryDimMismatchError,
  type VectorRecord,
  type VectorSearchHit,
  type VectorSearchQuery,
} from '@shanhai/contracts';
import { cosineSimilarity } from './vec-similarity.ts';

interface InternalRecord {
  vector: readonly number[];
  metadata?: Record<string, unknown>;
}

export class CosineFallbackBackend implements VectorBackend {
  readonly kind = 'cosine-js' as const;
  readonly dims: number;

  private readonly store = new Map<string, InternalRecord>();

  constructor(dims: number) {
    if (!Number.isInteger(dims) || dims <= 0) {
      throw new VectorDimMismatchError({
        message: `CosineFallbackBackend: dims must be positive integer, got ${dims}`,
        details: { dims },
      });
    }
    this.dims = dims;
  }

  capabilities(): VectorBackendCapabilities {
    return {
      kind: 'cosine-js',
      dims: this.dims,
      supportsMetadataFilter: false,
      persistent: false,
    };
  }

  async upsert(records: readonly VectorRecord[]): Promise<void> {
    for (const r of records) {
      if (r.vector.length !== this.dims) {
        throw new VectorDimMismatchError({
          message: `record ${r.id} dims=${r.vector.length} != backend dims=${this.dims}`,
          details: { id: r.id, got: r.vector.length, expected: this.dims },
        });
      }
      this.store.set(this.key(r.projectKey, r.id), {
        vector: r.vector,
        ...(r.metadata !== undefined ? { metadata: r.metadata } : {}),
      });
    }
  }

  async search(query: VectorSearchQuery): Promise<VectorSearchHit[]> {
    if (query.vector.length !== this.dims) {
      const e = new VectorQueryDimMismatchError({
        message: `query dims=${query.vector.length} != backend dims=${this.dims}`,
        details: { got: query.vector.length, expected: this.dims },
      });
      throw e;
    }
    const minScore = query.minScore ?? Number.NEGATIVE_INFINITY;
    const out: VectorSearchHit[] = [];
    for (const [k, rec] of this.store) {
      if (!k.startsWith(`${query.projectKey}\u0000`)) continue;
      const score = cosineSimilarity(query.vector, rec.vector);
      if (score < minScore) continue;
      const id = k.slice(query.projectKey.length + 1);
      out.push(rec.metadata !== undefined ? { id, score, metadata: rec.metadata } : { id, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, query.topK);
  }

  async delete(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      // projectKey 在 CosineFallbackBackend 用 NUL 分隔与 id 拼 key，
      // delete 接口只接 id 不接 projectKey——这里仅删 store 全部命中；
      // 调用方一般会用 projectKey+id 复合键调用 upsert，所以本接口主要供「clear all」用
      for (const k of this.store.keys()) {
        if (k.endsWith(`\u0000${id}`)) this.store.delete(k);
      }
    }
  }

  async size(projectKey: string): Promise<number> {
    let n = 0;
    const prefix = `${projectKey}\u0000`;
    for (const k of this.store.keys()) {
      if (k.startsWith(prefix)) n += 1;
    }
    return n;
  }

  async close(): Promise<void> {
    this.store.clear();
  }

  // 全表 dump：仅供单测使用，不导出给外部包
  _dump(projectKey: string): { id: string; vector: readonly number[] }[] {
    const prefix = `${projectKey}\u0000`;
    const out: { id: string; vector: readonly number[] }[] = [];
    for (const [k, rec] of this.store) {
      if (!k.startsWith(prefix)) continue;
      out.push({ id: k.slice(prefix.length), vector: rec.vector });
    }
    return out;
  }

  private key(projectKey: string, id: string): string {
    return `${projectKey}\u0000${id}`;
  }
}

// 工厂函数（无 IO 时的失败以便上层 try/catch）
export function createCosineFallback(dims: number): Result<CosineFallbackBackend> {
  try {
    return ok(new CosineFallbackBackend(dims));
  } catch (e) {
    return err(
      e instanceof Error
        ? new VectorDimMismatchError({
            message: `createCosineFallback failed: ${e.message}`,
            cause: e,
          })
        : new VectorDimMismatchError({ message: 'createCosineFallback failed' }),
    );
  }
}
