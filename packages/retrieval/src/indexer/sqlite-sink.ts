// SPEC §5.6.2 / §5.6.4 / §8.4 / §12.1 / §19 M3-04 — SqliteIndexSink
//
//   IndexSinkBatch ←→ VectorIndexRepository 的适配器
//   * writeOriginalChunk: 写 index_chunk（§5.6.2 约束 2：不含 prefix）
//   * writeVector:        UPDATE index_chunk.vector BLOB（§12.1 降级路径）
//   * initMeta / readMeta: 走 VectorIndexRepository 的 index_meta 三元组
//
// §3.2 DI：本类不直接持有 better-sqlite3；通过 VectorIndexRepository
//   暴露的 Repository.run/get/all 间接访问。

import type { IndexInputItem, IndexSinkBatch } from '@shanhai/contracts';
import type { VectorIndexRepository } from '@shanhai/storage';

export class SqliteIndexSink implements IndexSinkBatch {
  private readonly repo: VectorIndexRepository;

  constructor(repo: VectorIndexRepository) {
    this.repo = repo;
  }

  // §5.6.2 约束 2：原文，不含 prefix。interface 形参 originalContent 必与 item.source 一致
  //   （写两次增加 failpoint；这里把外部传值「作为权威」使用，避免内部重复串接）。
  async writeOriginalChunk(item: IndexInputItem, originalContent: string): Promise<void> {
    this.repo.writeChunk({
      id: item.id,
      projectKey: item.projectKey,
      path: item.path,
      startLine: item.startLine,
      endLine: item.endLine,
      content: originalContent,
      language: item.language,
    });
  }

  async writeVector(
    chunkId: string,
    projectKey: string,
    vector: readonly number[],
    _metadata?: Record<string, unknown>,
  ): Promise<void> {
    this.repo.writeVector(chunkId, projectKey, vector);
  }

  async initMeta(
    projectKey: string,
    spec: { backend: 'api' | 'local'; model: string; dims: number },
  ): Promise<void> {
    // IndexSinkBatch 接口语义是 'api' | 'local'（embedding runtime）；
    //   VectorIndexRepository 期望 VectorBackendKind（sqlite-vec / cosine-js / disabled）。
    //   词义不同：§5.6.4 的「切换后端」是 embedding runtime 切换，db 层面我们把 BLOB 当 sqlite-vec 升级前位置。
    //   简化映射（待 M3-05 / M5-22 真接通 API embedding 后细化）：
    //     local → sqlite-vec : BLOB 落库 + 可升 vec0
    //     api   → disabled    : §15.5 不持久化
    const backend: 'sqlite-vec' | 'disabled' = spec.backend === 'local' ? 'sqlite-vec' : 'disabled';
    this.repo.initIfMissing(projectKey, {
      backend,
      model: spec.model,
      dims: spec.dims,
    });
  }

  async readMeta(
    projectKey: string,
  ): Promise<{ backend: string; model: string; dims: number } | null> {
    const m = this.repo.fetchMeta(projectKey);
    if (!m) return null;
    return { backend: m.backend, model: m.model, dims: m.dims };
  }
}
