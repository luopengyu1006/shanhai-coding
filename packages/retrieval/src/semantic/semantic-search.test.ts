// SPEC §5.6.2 / §5.6.4 / §8.1 / §8.3 / §19 M3-05 — semantic channel source 单测
//   覆盖：
//     1. query text → embedding（拼接 §5.6.2 query: 前缀）
//     2. query vector → vector backend.search → hit list
//     3. enabled=false → 立即返回空数组
//     4. embedding 失败 → 返回空数组（不让上层看到 error=never）
//     5. embedding dims 不匹配 → 返回空数组
//     6. tryCreateSemanticSource：无依赖 → 返回 null
//     7. reconcileSemanticEnabledFromDimensionTriple：stored vs expected 校验

import {
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  type EmbeddingBackend,
  type EmbeddingModelSpec,
  type EmbedRequest,
  isOk,
  type Result,
  type VectorBackend,
  type VectorBackendCapabilities,
  type VectorRecord,
  type VectorSearchHit,
  type VectorSearchQuery,
  verifyIndexDimensionTriple,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  reconcileSemanticEnabledFromDimensionTriple,
  SemanticChannelSource,
  tryCreateSemanticSource,
} from './semantic-search.ts';

// ─── in-memory fakes ───────────────────────────────────────────
class FakeEmbedding implements EmbeddingBackend {
  readonly id: string;
  readonly kind: 'api' | 'local';
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch: number;
  private dimsForcing: number | null = null;
  private failNext: boolean = false;
  public lastRequest: EmbedRequest | null = null;

  constructor(
    spec: EmbeddingModelSpec = DEFAULT_LOCAL_EMBEDDING_SPEC,
    kind: 'api' | 'local' = 'local',
  ) {
    this.id = spec.id;
    this.kind = kind;
    this.spec = spec;
    this.dimensions = spec.dimensions;
    this.maxBatch = 16;
  }

  forceReturnDims(d: number): void {
    this.dimsForcing = d;
  }

  failNextEmbed(): void {
    this.failNext = true;
  }

  async embed(req: EmbedRequest): Promise<number[][]> {
    this.lastRequest = req;
    if (this.failNext) {
      this.failNext = false;
      throw new Error('embedding backend failed');
    }
    const d = this.dimsForcing ?? this.dimensions;
    this.dimsForcing = null;
    return [new Array(d).fill(0).map((_, i) => (i + 1) / Math.max(d, 1))];
  }

  async dispose(): Promise<void> {
    // no-op
  }
}

class FakeVector implements VectorBackend {
  readonly kind = 'cosine-js' as const;
  readonly dims: number;
  private hits: VectorSearchHit[] = [];
  private shouldThrow: boolean = false;
  public lastQuery: VectorSearchQuery | null = null;

  constructor(dims: number = 384) {
    this.dims = dims;
  }

  setHits(hits: VectorSearchHit[]): void {
    this.hits = hits;
  }

  failNext(): void {
    this.shouldThrow = true;
  }

  capabilities(): VectorBackendCapabilities {
    return { kind: 'cosine-js', dims: this.dims, supportsMetadataFilter: false, persistent: false };
  }

  async upsert(_records: readonly VectorRecord[]): Promise<void> {
    // no-op
  }

  async search(query: VectorSearchQuery): Promise<VectorSearchHit[]> {
    this.lastQuery = query;
    if (this.shouldThrow) {
      this.shouldThrow = false;
      throw new Error('vector backend failed');
    }
    return this.hits;
  }

  async delete(_ids: readonly string[]): Promise<void> {
    // no-op
  }

  async size(_projectKey: string): Promise<number> {
    return this.hits.length;
  }

  async close(): Promise<void> {
    // no-op
  }
}

const SPEC: EmbeddingModelSpec = DEFAULT_LOCAL_EMBEDDING_SPEC;

// ─── 1. 基本抓取 ─────────────────────────────────────────────
describe('SemanticChannelSource basic fetch (M3-05 §5.6.2/§8.3)', () => {
  it('embeds query with prefix and runs vector search', async () => {
    const embed = new FakeEmbedding();
    const vector = new FakeVector(384);
    vector.setHits([
      { id: 'h1', score: 0.9 },
      { id: 'h2', score: 0.7 },
    ]);

    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: embed,
      embeddingSpec: SPEC,
      vector,
    });

    const r = await source.fetch('hello world', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value).toHaveLength(2);
      expect(r.value[0]?.id).toBe('h1');
      expect(r.value[0]?.payload.id).toBe('h1');
      expect(r.value[0]?.payload.score).toBe(0.9);
    }
    expect(embed.lastRequest?.purpose).toBe('query');
    expect(embed.lastRequest?.model).toBe(SPEC.id);
    expect(embed.lastRequest?.inputs).toEqual(['hello world']);
    expect(vector.lastQuery?.projectKey).toBe('p1');
    expect(vector.lastQuery?.topK).toBe(5);
  });

  it('returns empty when source is disabled', async () => {
    const embed = new FakeEmbedding();
    const vector = new FakeVector();
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: embed,
      embeddingSpec: SPEC,
      vector,
    });
    source.setEnabled(false);
    const r = await source.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual([]);
    // verify embed was NOT called
    expect(embed.lastRequest).toBeNull();
  });
});

// ─── 2. 失败降级（§5.6.4 / §18.3） ───────────────────────────
describe('SemanticChannelSource error degradation (M3-05 §5.6.4/§18.3)', () => {
  it('returns empty when embedding backend throws (channel swallow)', async () => {
    const embed = new FakeEmbedding();
    embed.failNextEmbed();
    const vector = new FakeVector();
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: embed,
      embeddingSpec: SPEC,
      vector,
    });
    const r = await source.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual([]);
  });

  it('returns empty when vector backend throws', async () => {
    const embed = new FakeEmbedding();
    const vector = new FakeVector();
    vector.failNext();
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: embed,
      embeddingSpec: SPEC,
      vector,
    });
    const r = await source.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual([]);
  });

  it('returns empty when query embedding dims mismatch spec (E_RETRIEVAL_INTERNAL 降级为空)', async () => {
    const embed = new FakeEmbedding();
    embed.forceReturnDims(768); // 与 SPEC.dimensions=384 不一致
    const vector = new FakeVector(384);
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: embed,
      embeddingSpec: SPEC,
      vector,
    });
    const r = await source.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual([]);
  });

  it('returns empty when embedding returns empty array', async () => {
    const embed = new FakeEmbedding();
    // 强制返回空：forceReturnDims(0) 仍会返回 [new Array(0).fill(0).map(...)],
    //   但 .length === 0；直接 force return 0 长度
    embed.forceReturnDims(0);
    const vector = new FakeVector(384);
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: embed,
      embeddingSpec: SPEC,
      vector,
    });
    const r = await source.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual([]);
  });
});

// ─── 3. 工厂函数 ─────────────────────────────────────────────
describe('tryCreateSemanticSource factory (M3-05 §3.2 DI)', () => {
  it('returns null when embedding missing', () => {
    const s = tryCreateSemanticSource({ embeddingSpec: SPEC, vector: new FakeVector() }, 'p1');
    expect(s).toBeNull();
  });

  it('returns null when embeddingSpec missing', () => {
    const s = tryCreateSemanticSource(
      { embedding: new FakeEmbedding(), vector: new FakeVector() },
      'p1',
    );
    expect(s).toBeNull();
  });

  it('returns null when vector missing', () => {
    const s = tryCreateSemanticSource(
      { embedding: new FakeEmbedding(), embeddingSpec: SPEC },
      'p1',
    );
    expect(s).toBeNull();
  });

  it('returns a SemanticChannelSource when all deps provided', () => {
    const s = tryCreateSemanticSource(
      {
        embedding: new FakeEmbedding(),
        embeddingSpec: SPEC,
        vector: new FakeVector(),
      },
      'p1',
    );
    expect(s).toBeInstanceOf(SemanticChannelSource);
    expect(s?.name).toBe('semantic');
    expect(s?.enabled).toBe(true);
  });
});

// ─── 4. 三向维度校验（§5.6.4）────────────────────────────
describe('reconcileSemanticEnabledFromDimensionTriple (M3-05 §5.6.4)', () => {
  it('keeps enabled when stored is null (first-time path)', () => {
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: new FakeEmbedding(),
      embeddingSpec: SPEC,
      vector: new FakeVector(),
    });
    const check = verifyIndexDimensionTriple({
      stored: null,
      expected: { backend: 'local', model: SPEC.id, dims: SPEC.dimensions },
    });
    expect(isOk(check)).toBe(true);
    reconcileSemanticEnabledFromDimensionTriple(source, null, {
      backend: 'local',
      model: SPEC.id,
      dims: SPEC.dimensions,
    });
    expect(source.enabled).toBe(true);
  });

  it('disables when stored backend differs', () => {
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: new FakeEmbedding(),
      embeddingSpec: SPEC,
      vector: new FakeVector(),
    });
    reconcileSemanticEnabledFromDimensionTriple(
      source,
      { backend: 'api', model: SPEC.id, dims: SPEC.dimensions },
      { backend: 'local', model: SPEC.id, dims: SPEC.dimensions },
    );
    expect(source.enabled).toBe(false);
  });

  it('disables when stored model differs', () => {
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: new FakeEmbedding(),
      embeddingSpec: SPEC,
      vector: new FakeVector(),
    });
    reconcileSemanticEnabledFromDimensionTriple(
      source,
      { backend: 'local', model: 'different-model', dims: SPEC.dimensions },
      { backend: 'local', model: SPEC.id, dims: SPEC.dimensions },
    );
    expect(source.enabled).toBe(false);
  });

  it('disables when stored dims differ', () => {
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: new FakeEmbedding(),
      embeddingSpec: SPEC,
      vector: new FakeVector(),
    });
    reconcileSemanticEnabledFromDimensionTriple(
      source,
      { backend: 'local', model: SPEC.id, dims: 768 },
      { backend: 'local', model: SPEC.id, dims: SPEC.dimensions },
    );
    expect(source.enabled).toBe(false);
  });

  it('keeps enabled when stored matches expected', () => {
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: new FakeEmbedding(),
      embeddingSpec: SPEC,
      vector: new FakeVector(),
    });
    reconcileSemanticEnabledFromDimensionTriple(
      source,
      { backend: 'local', model: SPEC.id, dims: SPEC.dimensions },
      { backend: 'local', model: SPEC.id, dims: SPEC.dimensions },
    );
    expect(source.enabled).toBe(true);
  });
});

// ─── 5. 禁用后 fetch 仍返回空 ─────────────────────────────
describe('SemanticChannelSource disabled path (M3-05 §5.6.4)', () => {
  it('fetch returns empty when source.enabled was set to false post-init', async () => {
    const embed = new FakeEmbedding();
    const vector = new FakeVector();
    vector.setHits([{ id: 'h1', score: 0.9 }]);
    const source = new SemanticChannelSource({
      projectKey: 'p1',
      embedding: embed,
      embeddingSpec: SPEC,
      vector,
    });
    source.setEnabled(false);
    const r = await source.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual([]);
    expect(embed.lastRequest).toBeNull();
    expect(vector.lastQuery).toBeNull();
  });
});

// suppress unused types
void ({} as Result<unknown, never>);
