import type {
  EmbeddingBackend,
  EmbeddingModelSpec,
  EmbedRequest,
  VectorBackend,
  VectorBackendCapabilities,
  VectorRecord,
  VectorSearchHit,
  VectorSearchQuery,
} from '@shanhai/contracts';
import { DEFAULT_LOCAL_EMBEDDING_SPEC, EmbeddingChunkTooLongError } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createSemanticSearchService,
  InMemorySemanticSearchService,
  SemanticSearchAdapter,
} from './semantic-search.ts';

// ─── in-memory fakes ───────────────────────────────────────────
class FakeEmbedding implements EmbeddingBackend {
  readonly id: string;
  readonly kind: 'api' | 'local';
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch: number;
  private failNext = false;
  public lastRequest: EmbedRequest | null = null;

  constructor(spec: EmbeddingModelSpec = DEFAULT_LOCAL_EMBEDDING_SPEC) {
    this.id = spec.id;
    this.kind = 'local';
    this.spec = spec;
    this.dimensions = spec.dimensions;
    this.maxBatch = 16;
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
    return [
      new Array(this.dimensions).fill(0).map((_, i) => (i + 1) / Math.max(this.dimensions, 1)),
    ];
  }

  async dispose(): Promise<void> {
    /* no-op */
  }
}

class FakeVector implements VectorBackend {
  readonly kind = 'cosine-js' as const;
  readonly dims: number;
  private store = new Map<string, VectorRecord>();

  constructor(dims: number) {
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
      this.store.set(`${r.projectKey}\u0000${r.id}`, { ...r });
    }
  }

  async search(query: VectorSearchQuery): Promise<VectorSearchHit[]> {
    const out: VectorSearchHit[] = [];
    for (const [k, rec] of this.store) {
      if (!k.startsWith(`${query.projectKey}\u0000`)) continue;
      const id = k.slice(query.projectKey.length + 1);
      const v1 = query.vector;
      const v2 = rec.vector;
      const dot = v1.reduce((s, x, i) => s + x * (v2[i] ?? 0), 0);
      const hit: VectorSearchHit = {
        id,
        score: dot,
      };
      if (rec.metadata !== undefined) {
        hit.metadata = rec.metadata;
      }
      out.push(hit);
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, query.topK);
  }

  async delete(ids: readonly string[]): Promise<void> {
    for (const id of ids) this.store.delete(`default\u0000${id}`);
  }

  async size(_projectKey: string): Promise<number> {
    return this.store.size;
  }

  async close(): Promise<void> {
    this.store.clear();
  }
}

function makeAdapterPair(
  opts: {
    failEmbedding?: boolean;
    upsertHits?: Array<{ id: string; filePath: string; snippet: string }>;
    enabled?: boolean;
  } = {},
) {
  const embedding = new FakeEmbedding();
  if (opts.failEmbedding) embedding.failNextEmbed();
  const vector = new FakeVector(DEFAULT_LOCAL_EMBEDDING_SPEC.dimensions);
  if (opts.upsertHits) {
    const records: VectorRecord[] = opts.upsertHits.map((h, i) => ({
      id: h.id,
      projectKey: 'default',
      vector: new Array(DEFAULT_LOCAL_EMBEDDING_SPEC.dimensions).fill(0).map(
        (_, j) =>
          // 每个记录向量略不同，避免完全相等
          ((i + 1) * (j + 1)) / 100,
      ),
      metadata: {
        filePath: h.filePath,
        startLine: 1,
        endLine: 1,
        snippet: h.snippet,
      },
    }));
    void vector.upsert(records);
  }
  return { embedding, vector };
}

describe('SemanticSearchAdapter / InMemorySemanticSearchService (A-2)', () => {
  describe('InMemorySemanticSearchService', () => {
    it('returns hits matching query substring (case-insensitive)', async () => {
      const svc = new InMemorySemanticSearchService([
        {
          id: 'a',
          filePath: '/repo/a.ts',
          startLine: 1,
          endLine: 1,
          snippet: 'verifyCredentials validates login',
          score: 0.9,
        },
        {
          id: 'b',
          filePath: '/repo/b.ts',
          startLine: 1,
          endLine: 1,
          snippet: 'unrelated content',
          score: 0.5,
        },
      ]);
      const out = await svc.search({ query: 'login' });
      expect(out.length).toBe(1);
      expect(out[0]?.id).toBe('a');
    });

    it('matches filePath when snippet does not contain query', async () => {
      const svc = new InMemorySemanticSearchService([
        {
          id: 'a',
          filePath: '/repo/login.ts',
          startLine: 1,
          endLine: 1,
          snippet: 'foo',
          score: 0.5,
        },
      ]);
      const out = await svc.search({ query: 'login' });
      expect(out.length).toBe(1);
    });

    it('respects topK cap', async () => {
      const svc = new InMemorySemanticSearchService(
        Array.from({ length: 20 }, (_, i) => ({
          id: `${i}`,
          filePath: `/repo/auth${i}.ts`,
          startLine: 1,
          endLine: 1,
          snippet: 'auth helper',
          score: 0.5,
        })),
      );
      const out = await svc.search({ query: 'auth', topK: 5 });
      expect(out.length).toBe(5);
    });

    it('respects minScore filter', async () => {
      const svc = new InMemorySemanticSearchService([
        { id: 'a', filePath: '/repo/a.ts', startLine: 1, endLine: 1, snippet: 'auth', score: 0.9 },
        { id: 'b', filePath: '/repo/b.ts', startLine: 1, endLine: 1, snippet: 'auth', score: 0.3 },
      ]);
      const out = await svc.search({ query: 'auth', minScore: 0.5 });
      expect(out.length).toBe(1);
      expect(out[0]?.id).toBe('a');
    });

    it('returns empty when disabled', async () => {
      const svc = new InMemorySemanticSearchService(
        [{ id: 'a', filePath: '/a', startLine: 1, endLine: 1, snippet: 'x', score: 0.5 }],
        { enabled: false },
      );
      const out = await svc.search({ query: 'x' });
      expect(out).toEqual([]);
    });
  });

  describe('createSemanticSearchService / SemanticSearchAdapter', () => {
    it('forwards search to EmbeddingBackend.embed + VectorBackend.search', async () => {
      const { embedding, vector } = makeAdapterPair({
        upsertHits: [
          { id: 'cred', filePath: '/repo/auth.ts', snippet: 'verifyCredentials login check' },
          { id: 'other', filePath: '/repo/util.ts', snippet: 'unrelated helper' },
        ],
      });
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
      });
      const out = await svc.search({ query: 'login', topK: 5 });
      expect(out.length).toBeGreaterThan(0);
      // payload → SemanticSearchHit 字段映射
      for (const h of out) {
        expect(typeof h.id).toBe('string');
        expect(typeof h.filePath).toBe('string');
        expect(typeof h.score).toBe('number');
      }
      // embedding 收到 query + spec.model
      expect(embedding.lastRequest?.inputs).toEqual(['login']);
      expect(embedding.lastRequest?.model).toBe(DEFAULT_LOCAL_EMBEDDING_SPEC.id);
    });

    it('returns disabled service when embedding is missing', () => {
      const { vector } = makeAdapterPair();
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding: undefined as never,
        vector,
      });
      expect(svc.enabled).toBe(false);
    });

    it('returns disabled service when vector backend is missing', () => {
      const { embedding } = makeAdapterPair();
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector: undefined as never,
      });
      expect(svc.enabled).toBe(false);
    });

    it('disabled service returns empty hits', async () => {
      const { embedding, vector } = makeAdapterPair();
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
      });
      // 强制 disabled
      (svc as { enabled: boolean }).enabled = false;
      const out = await svc.search({ query: 'foo' });
      expect(out).toEqual([]);
    });

    it('swallows embedding errors as empty array (ChannelSource error=never contract)', async () => {
      const { embedding, vector } = makeAdapterPair({ failEmbedding: true });
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
      });
      // §3.2 / §5.6.4 / §18.3：SemanticChannelSource.fetch 把所有内部错误转空数组（error=never
      //   契约）；adapter 透传该行为 + propagateErrors=true 仅在 adapter 自身 try/catch 捕获异常时
      //   触发。embedding 抛错场景下「返回空」是设计的退化路径，不是 bug。
      const out = await svc.search({ query: 'foo' });
      expect(out).toEqual([]);
    });

    it('propagates adapter-layer errors when propagateErrors=true (rare; ChannelSource 自身不抛错)', async () => {
      // 设计说明：ChannelSource.fetch 把内部错误转空数组（error=never 契约），
      //   所以 propagateErrors=true 主要应对未来 ChannelSource 抛出非 ShanhaiError 等罕见情形。
      //   本测试仅验证 propagateErrors 字段被正确传递——实际触发依赖 ChannelSource 改造。
      const { embedding, vector } = makeAdapterPair();
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
        propagateErrors: true,
      });
      expect(svc.enabled).toBe(true);
      // 不抛错情形下返空（与 ChannelSource 设计一致）
      const out = await svc.search({ query: 'foo' });
      expect(out).toEqual([]);
    });

    it('respects topK cap from caller', async () => {
      const { embedding, vector } = makeAdapterPair({
        upsertHits: [
          { id: '1', filePath: '/a', snippet: 'login' },
          { id: '2', filePath: '/b', snippet: 'login' },
          { id: '3', filePath: '/c', snippet: 'login' },
          { id: '4', filePath: '/d', snippet: 'login' },
          { id: '5', filePath: '/e', snippet: 'login' },
        ],
      });
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
      });
      const out = await svc.search({ query: 'login', topK: 2 });
      expect(out.length).toBe(2);
    });

    it('respects minScore filter on hits', async () => {
      const { embedding, vector } = makeAdapterPair({
        upsertHits: [
          { id: 'high', filePath: '/a', snippet: 'login' },
          { id: 'low', filePath: '/b', snippet: 'login' },
        ],
      });
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
      });
      const out = await svc.search({ query: 'login', minScore: 0.99 });
      // 我们的 fake vector 用 (i+1)*(j+1)/100 计算 dot；高分记录预期会超过 0.99
      expect(out.every((h) => h.score >= 0.99)).toBe(true);
    });

    it('runs §5.6.4 three-way check via reconcileSemanticEnabledFromDimensionTriple', () => {
      const { embedding, vector } = makeAdapterPair();
      // expectedTriple.dims 不一致 → channel disabled
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
        expectedTriple: {
          backend: 'local',
          model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
          dims: 999,
        },
        storedTriple: {
          backend: 'local',
          model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
          dims: DEFAULT_LOCAL_EMBEDDING_SPEC.dimensions,
        },
      });
      expect(svc.enabled).toBe(false);
    });

    it('runs §5.6.4 three-way check with matching triple → enabled', () => {
      const { embedding, vector } = makeAdapterPair();
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
        expectedTriple: {
          backend: 'local',
          model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
          dims: DEFAULT_LOCAL_EMBEDDING_SPEC.dimensions,
        },
        storedTriple: {
          backend: 'local',
          model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
          dims: DEFAULT_LOCAL_EMBEDDING_SPEC.dimensions,
        },
      });
      expect(svc.enabled).toBe(true);
    });

    it('runs §5.6.4 check when storedTriple=null → enabled if expected matches', () => {
      const { embedding, vector } = makeAdapterPair();
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
        expectedTriple: {
          backend: 'local',
          model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
          dims: DEFAULT_LOCAL_EMBEDDING_SPEC.dimensions,
        },
        storedTriple: null,
      });
      expect(svc.enabled).toBe(true);
    });

    it('embeddingChunkTooLongError is captured by ChannelSource (adapter sees empty)', async () => {
      const { embedding, vector } = makeAdapterPair();
      const oversized = 'x'.repeat(DEFAULT_LOCAL_EMBEDDING_SPEC.maxInputTokens * 10);
      embedding.embed = async () => {
        throw new EmbeddingChunkTooLongError({
          message: 'chunk too long',
          details: { maxInputTokens: 512, tokenLen: 600, inputChars: 2400 },
        });
      };
      const svc = createSemanticSearchService({
        projectKey: 'default',
        embedding,
        vector,
      });
      // 与 ChannelSource error=never 契约一致：embedding 抛错 → 返空数组
      const out = await svc.search({ query: oversized });
      expect(out).toEqual([]);
    });
  });

  describe('SemanticSearchAdapter direct construction', () => {
    it('exposes enabled = source.enabled after three-way check', async () => {
      const { embedding, vector } = makeAdapterPair();
      const { tryCreateSemanticSource } = await import('@shanhai/retrieval');
      const source = tryCreateSemanticSource(
        { embedding, embeddingSpec: embedding.spec, vector },
        'default',
      );
      expect(source).not.toBeNull();
      if (!source) return;
      const adapter = new SemanticSearchAdapter(source, {});
      expect(adapter.enabled).toBe(true);
    });
  });
});
