// SPEC §5.6.2 / §8.3 / §12.1 / §19 M3-04 — QueryService（sqlite-BLOB 后端的查询）
//
// 职责：
//   1) 接收 query string → embedding (purpose='query')
//   2) 读 index_chunk.vector BLOB（Float32 LE 反序列化）
//   3) 内存 cosine 打分（与 §8.3 / §12.1「cosine-js 降级」语义一致）
//   4) topK + minScore 过滤 → VectorSearchHit[]
//
// §3.2 / §12.1：
//   - sqlite-vec 加载成功（detectSqliteVecLoaded=true）时调用方应改走 vec0，
//     本类只负责 *降级路径*。M6-02 完成后会引入 sqlite-vec QueryService。
//   - 本类**不**直接持有 better-sqlite3；通过 VectorIndexRepository 间接访问。

import {
  type EmbeddingBackend,
  type EmbeddingModelSpec,
  prefixFor,
  RetrievalInternalError,
  type VectorSearchHit,
} from '@shanhai/contracts';
import { decodeFloat32Le, type IndexChunkRow, type VectorIndexRepository } from '@shanhai/storage';
import { cosineSimilarity } from '../vector/vec-similarity.ts';

export interface QueryServiceOptions {
  projectKey: string;
  embedding: EmbeddingBackend;
  embeddingSpec: EmbeddingModelSpec;
  repo: VectorIndexRepository;
}

export interface QueryResult extends VectorSearchHit {
  // §5.6.2 约束 2：source 字段意味着可重读 chunk 内容
  // 选填：VectorSearchHit.metadata 已含 path/startLine/endLine（M5-22 RRF 期望格式）
  metadata: {
    path: string;
    startLine: number;
    endLine: number;
    content: string;
    language: string | null;
  };
}

export interface QueryServiceQuery {
  query: string;
  topK?: number;
  minScore?: number;
}

export class QueryService {
  private readonly projectKey: string;
  private readonly embedding: EmbeddingBackend;
  private readonly embeddingSpec: EmbeddingModelSpec;
  private readonly repo: VectorIndexRepository;

  constructor(opts: QueryServiceOptions) {
    this.projectKey = opts.projectKey;
    this.embedding = opts.embedding;
    this.embeddingSpec = opts.embeddingSpec;
    this.repo = opts.repo;
  }

  // §5.6.2 / §8.3 查询入口
  //   失败路径：dim mismatch → 抛 RetrievalInternalError（语义通道装配层会接）
  //   空集路径：embeddings 返回 0 维或 chunks 全部 vector=null → 返回空数组
  async query(q: QueryServiceQuery): Promise<QueryResult[]> {
    const topK = q.topK ?? 10;
    const minScore = q.minScore ?? Number.NEGATIVE_INFINITY;

    // 1) query text → embedding (purpose='query', §5.6.2)
    const prefix = prefixFor(this.embeddingSpec, 'query');
    const embedded = await this.embedding.embed({
      purpose: 'query',
      inputs: [prefix + q.query],
      model: this.embeddingSpec.id,
    });
    const qvec = embedded[0];
    if (!qvec || qvec.length !== this.embeddingSpec.dimensions) {
      throw new RetrievalInternalError({
        message: `QueryService.query: query embedding dims mismatch (got=${qvec?.length} expected=${this.embeddingSpec.dimensions})`,
        details: { got: qvec?.length, expected: this.embeddingSpec.dimensions },
      });
    }

    // 2) chunks + vectors
    const rows = this.repo.fetchChunksWithVectors(this.projectKey);
    const hits: QueryResult[] = [];
    for (const row of rows) {
      if (row.vector === null) continue;
      const v = decodeFloat32Le(row.vector);
      if (v.length !== this.embeddingSpec.dimensions) {
        // §5.6.4 dims mismatch：单条 row 跳过而不是抛错，保证「一条坏数据不毒全部」
        continue;
      }
      const score = cosineSimilarity(qvec, v);
      if (score < minScore) continue;
      hits.push({
        id: row.id,
        score,
        metadata: {
          path: row.path,
          startLine: row.start_line,
          endLine: row.end_line,
          content: row.content,
          language: row.language,
        },
      });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, topK);
  }

  // 单测 + 验收用：读全部 chunks 不打分
  listChunks(): IndexChunkRow[] {
    return this.repo.fetchChunksWithVectors(this.projectKey);
  }
}
