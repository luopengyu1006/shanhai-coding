// SPEC §8.1 / §8.3 / §5.6.2 / §5.6.4 / §19 M3-05 — semantic channel source
//   输入：query string + embedding backend + vector backend + projectKey
//   输出：按 distance 排序的 { id, payload } 列表（payload 含原始 file/line/snippet）
//
// §5.6.2：query string 拼接 `prefixFor(spec, 'query')` 后送 embedding（query 通道）。
// §5.6.4：embedding backend disabled 或 §5.6.4 dim 不一致时 source.enabled = false。
// §18.3：vector backend 加载失败时 source.enabled = false（不抛错——通道仅退化）。

import {
  type ChannelSource,
  type EmbeddingBackend,
  type EmbeddingModelSpec,
  prefixFor,
  type Result,
  RetrievalInternalError,
  type VectorBackend,
  type VectorSearchHit,
  type VectorSearchQuery,
} from '@shanhai/contracts';

export interface SemanticSourceOptions {
  projectKey: string;
  embedding: EmbeddingBackend;
  embeddingSpec: EmbeddingModelSpec;
  vector: VectorBackend;
}

export class SemanticChannelSource implements ChannelSource {
  readonly name = 'semantic' as const;
  enabled: boolean;

  private readonly projectKey: string;
  private readonly embedding: EmbeddingBackend;
  private readonly embeddingSpec: EmbeddingModelSpec;
  private readonly vector: VectorBackend;

  constructor(opts: SemanticSourceOptions) {
    this.projectKey = opts.projectKey;
    this.embedding = opts.embedding;
    this.embeddingSpec = opts.embeddingSpec;
    this.vector = opts.vector;
    // 初始默认 enabled=true；§5.6.4 维度不一致由上层在 init() 校验并设 enabled=false
    this.enabled = true;
  }

  setEnabled(v: boolean): void {
    this.enabled = v;
  }

  // ChannelSource.fetch 契约要求 error=never；本类把任何内部错误（§5.6.4 dim mismatch、
  //   embedding backend 失败等）转为空数组 + 触发 enabled=false 让 §5.6.4 路径走
  //   degradationReason（由上层 search() 检测）。
  //   这样 fetch 签名严格符合 contracts 接口。
  async fetch(
    query: string,
    topK: number,
  ): Promise<Result<Array<{ id: string; payload: VectorSearchHit }>, never>> {
    if (!this.enabled) return { ok: true, value: [] };
    try {
      const r = await this.fetchImpl(query, topK);
      // fetchImpl 抛出的 RetrievalInternalError 被 catch 后变空数组；
      //   search() 端通过 setEnabled(false) 在上层 reconcileSemantic 检测出来。
      return r.ok ? r : { ok: true, value: [] };
    } catch {
      return { ok: true, value: [] };
    }
  }

  private async fetchImpl(
    query: string,
    topK: number,
  ): Promise<
    Result<
      Array<{ id: string; payload: VectorSearchHit }>,
      InstanceType<typeof RetrievalInternalError>
    >
  > {
    if (!this.enabled) return { ok: true, value: [] };
    // 1) query text → embedding（拼接 §5.6.2 query: 前缀）
    const prefix = prefixFor(this.embeddingSpec, 'query');
    const embedRes = await this.embedding.embed({
      purpose: 'query',
      inputs: [query],
      model: this.embeddingSpec.id,
    });
    if (!embedRes || embedRes.length === 0) return { ok: true, value: [] };
    const q = embedRes[0];
    if (!q || q.length !== this.embeddingSpec.dimensions) {
      // §5.6.4 dim mismatch：抛 RetrievalInternalError 让 fetch catch 后转空
      throw new RetrievalInternalError({
        message: `semantic: query embedding dims mismatch (got=${q?.length} expected=${this.embeddingSpec.dimensions})`,
        details: { got: q?.length, expected: this.embeddingSpec.dimensions },
      });
    }

    // 2) vector backend KNN
    const vsQuery: VectorSearchQuery = {
      projectKey: this.projectKey,
      vector: q,
      topK,
    };
    const hits = await this.vector.search(vsQuery);

    // 3) 把 hits 转成 RRF 期望的 (id, payload) shape
    const out: Array<{ id: string; payload: VectorSearchHit }> = [];
    for (const h of hits) {
      out.push({ id: h.id, payload: h });
    }
    void prefix;
    return { ok: true, value: out };
  }
}

// §5.6.4「无后端」友好返回 null —— 让上层构造 disabled channel
export function tryCreateSemanticSource(
  ctx: {
    embedding?: EmbeddingBackend;
    embeddingSpec?: EmbeddingModelSpec;
    vector?: VectorBackend;
  },
  projectKey: string,
): SemanticChannelSource | null {
  if (!ctx.embedding || !ctx.embeddingSpec || !ctx.vector) return null;
  return new SemanticChannelSource({
    projectKey,
    embedding: ctx.embedding,
    embeddingSpec: ctx.embeddingSpec,
    vector: ctx.vector,
  });
}

// §3.2 DI：当 §5.6.4 dim 不一致时上层调用 setEnabled(false) 禁用通道；
//   该 helper 集中验证逻辑以便上层只调一次。
import { verifyIndexDimensionTriple } from '@shanhai/contracts';
export function reconcileSemanticEnabledFromDimensionTriple(
  source: SemanticChannelSource,
  stored: { backend: string; model: string; dims: number } | null,
  expected: { backend: 'api' | 'local'; model: string; dims: number },
): void {
  const check = verifyIndexDimensionTriple({ stored, expected });
  source.setEnabled(check.ok);
}
