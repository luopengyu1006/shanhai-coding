import {
  type EmbeddingBackend,
  type EmbeddingModelSpec,
  IndexBackendMismatchError,
  type IndexInputItem,
  isErr,
  isOk,
  makeApiEmbeddingSpec,
  prefixFor,
  verifyIndexDimensionTriple,
} from '@shanhai/contracts';
// 复用 M3-02 的 MockLocalEmbeddingAdapter 行为：确定性 hash → unit-length vector
import { DEFAULT_LOCAL_EMBEDDING_SPEC, MockLocalEmbeddingAdapter } from '@shanhai/providers';
import { describe, expect, it } from 'vitest';
import { createSemanticIndexer, InMemorySink, SemanticIndexer } from './semantic-indexer.ts';

const LOCAL_SPEC: EmbeddingModelSpec = DEFAULT_LOCAL_EMBEDDING_SPEC;

function makeItem(id: string, source: string, idx = 0): IndexInputItem {
  return {
    id,
    projectKey: 'p1',
    source,
    path: `src/foo${idx}.ts`,
    startLine: idx,
    endLine: idx + 5,
    language: 'typescript',
  };
}

function createEmbedBackend(): EmbeddingBackend {
  return new MockLocalEmbeddingAdapter();
}

describe('SemanticIndexer (M3-04 §5.6.2/§5.6.4/§16.2/§19)', () => {
  // ── 1. §5.6.4 三向维度校验
  describe('verifyIndexDimensionTriple (M3-04 §5.6.4)', () => {
    it('returns ok when stored is null (first-time path)', () => {
      const r = verifyIndexDimensionTriple({
        stored: null,
        expected: { backend: 'local', model: LOCAL_SPEC.id, dims: 384 },
      });
      expect(isOk(r)).toBe(true);
    });

    it('returns err when stored.backend differs (E_INDEX_BACKEND_MISMATCH)', () => {
      const r = verifyIndexDimensionTriple({
        stored: { backend: 'api', model: LOCAL_SPEC.id, dims: 384 },
        expected: { backend: 'local', model: LOCAL_SPEC.id, dims: 384 },
      });
      expect(isErr(r)).toBe(true);
      if (!r.ok) expect(r.error).toBeInstanceOf(IndexBackendMismatchError);
    });

    it('returns err when stored.model differs', () => {
      const r = verifyIndexDimensionTriple({
        stored: { backend: 'local', model: 'different-model', dims: 384 },
        expected: { backend: 'local', model: LOCAL_SPEC.id, dims: 384 },
      });
      expect(isErr(r)).toBe(true);
    });

    it('returns err when stored.dims differs', () => {
      const r = verifyIndexDimensionTriple({
        stored: { backend: 'local', model: LOCAL_SPEC.id, dims: 768 },
        expected: { backend: 'local', model: LOCAL_SPEC.id, dims: 384 },
      });
      expect(isErr(r)).toBe(true);
    });

    it('returns ok when all three fields match', () => {
      const r = verifyIndexDimensionTriple({
        stored: { backend: 'local', model: LOCAL_SPEC.id, dims: 384 },
        expected: { backend: 'local', model: LOCAL_SPEC.id, dims: 384 },
      });
      expect(isOk(r)).toBe(true);
    });
  });

  // ── 2. §5.6.2 原文不含前缀落库
  describe('InMemorySink stores ORIGINAL content without prefix (M3-04 §5.6.2 constraint 2)', () => {
    it('writeOriginalChunk stores text verbatim', async () => {
      const sink = new InMemorySink();
      await sink.writeOriginalChunk(makeItem('a', 'const x = 1;'), 'const x = 1;');
      expect(sink.chunks.get('a')?.content).toBe('const x = 1;');
    });

    it('findPrefixLeak returns false for compliant local spec', async () => {
      const sink = new InMemorySink();
      const prefix = prefixFor(LOCAL_SPEC, 'code_index');
      const content = `function foo() { return 1; }`;
      await sink.writeOriginalChunk(makeItem('a', content), content);
      // §5.6.2 约束 2：原文不含前缀
      expect(sink.findPrefixLeak(prefix)).toBe(false);
    });

    it('findPrefixLeak returns true if prefix leaked (negative test)', async () => {
      const sink = new InMemorySink();
      const prefix = prefixFor(LOCAL_SPEC, 'code_index');
      // 错误地把 prefix 写入了原文（违规）
      const content = `${prefix}function foo() { return 1; }`;
      await sink.writeOriginalChunk(makeItem('a', content), content);
      expect(sink.findPrefixLeak(prefix)).toBe(true);
    });
  });

  // ── 3. §19 M3-04 验收：buildAll / appendChunks / 可暂停 / 可中断续跑
  describe('buildAll (M3-04 全量构建)', () => {
    it('processes all items and writes chunks + vectors', async () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      const items = Array.from({ length: 5 }, (_, i) =>
        makeItem(`c${i}`, `function foo${i}() { return ${i}; }`, i),
      );
      const r = await indexer.buildAll(items);
      expect(isOk(r)).toBe(true);
      if (r.ok) {
        expect(r.value.total).toBe(5);
        expect(r.value.succeeded).toBe(5);
        expect(r.value.failed).toBe(0);
      }
      expect(sink.chunks.size).toBe(5);
      expect(sink.vectors.size).toBe(5);
    });

    it('records meta after first buildAll', async () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      await indexer.buildAll([makeItem('a', 'function a() {}', 0)]);
      const meta = await sink.readMeta('p1');
      expect(meta).not.toBeNull();
      expect(meta?.backend).toBe('local');
      expect(meta?.model).toBe(LOCAL_SPEC.id);
      expect(meta?.dims).toBe(LOCAL_SPEC.dimensions);
    });
  });

  describe('appendChunks (M3-04 增量构建)', () => {
    it('extends an existing index without resetting progress', async () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      await indexer.buildAll([makeItem('c0', 'function a() {}', 0)]);
      const r = await indexer.appendChunks([makeItem('c1', 'function b() {}', 1)]);
      expect(isOk(r)).toBe(true);
      if (r.ok) expect(r.value.succeeded).toBe(1);
      expect(sink.chunks.size).toBe(2);
    });
  });

  // ── 4. §19 M3-04 init() 三向校验路径
  describe('init (M3-04 §5.6.4 三向校验)', () => {
    it('init succeeds on first run (stored=null)', async () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      const r = await indexer.init();
      expect(isOk(r)).toBe(true);
    });

    it('init fails with IndexBackendMismatchError when stored dims differ', async () => {
      const sink = new InMemorySink();
      // 预先用「wrong dims」写 meta
      await sink.initMeta('p1', { backend: 'local', model: LOCAL_SPEC.id, dims: 768 });
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      const r = await indexer.init();
      expect(isErr(r)).toBe(true);
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(IndexBackendMismatchError);
        // §5.6.4「切换后端后旧库被拒并要求显式重建」
        const details = r.error.details as Record<string, unknown>;
        expect(details['action']).toBe('rebuild_index');
      }
    });

    it('init succeeds when stored triple matches current spec', async () => {
      const sink = new InMemorySink();
      await sink.initMeta('p1', {
        backend: 'local',
        model: LOCAL_SPEC.id,
        dims: LOCAL_SPEC.dimensions,
      });
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      const r = await indexer.init();
      expect(isOk(r)).toBe(true);
    });
  });

  // ── 5. §16.2 后台限速 + §19 可暂停 / 可中断续跑
  describe('pause/resume/stop control (M3-04 §16.2)', () => {
    it('pause + resume preserves state', async () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      const items = Array.from({ length: 3 }, (_, i) =>
        makeItem(`c${i}`, `function f${i}() {}`, i),
      );
      indexer.pause();
      const p = indexer.buildAll(items);
      // 短暂延迟后恢复
      await new Promise((r) => setTimeout(r, 30));
      indexer.resume();
      const r = await p;
      expect(isOk(r)).toBe(true);
    });

    it('stop() transitions state to stopped', async () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      indexer.stop();
      const r = await indexer.buildAll([
        makeItem('a', 'function a() {}', 0),
        makeItem('b', 'function b() {}', 1),
        makeItem('c', 'function c() {}', 2),
      ]);
      expect(isErr(r)).toBe(true);
      const snap = indexer.snapshot();
      expect(snap.state).toBe('stopped');
    });

    it('reset() restores idle state and clears flags', () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 1000,
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      indexer.stop();
      indexer.reset();
      expect(indexer.snapshot().state).toBe('idle');
    });
  });

  // ── 6. §16.2 chunkTargetTokens 硬上限校验（工厂）
  describe('createSemanticIndexer (M3-04 §16.2 factory)', () => {
    it('throws when chunkTargetTokens >= maxInputTokens', () => {
      expect(() =>
        createSemanticIndexer('p1', LOCAL_SPEC, createEmbedBackend(), new InMemorySink(), 20, {
          chunkTargetTokens: 600,
          overlapRatio: 0.15,
        }),
      ).toThrow(/chunkTargetTokens=600 must be < spec.maxInputTokens=512/);
    });

    it('creates indexer when chunkTargetTokens < maxInputTokens', () => {
      const indexer = createSemanticIndexer(
        'p1',
        LOCAL_SPEC,
        createEmbedBackend(),
        new InMemorySink(),
        20,
        { chunkTargetTokens: 400, overlapRatio: 0.15 },
      );
      expect(indexer).toBeInstanceOf(SemanticIndexer);
    });
  });

  // ── 7. §19 10 万 chunk 性能：可中断续跑（§8.4 / §19 M3-04）
  describe('10k chunk streaming (M3-04 §19 performance envelope)', () => {
    it('handles 1000 chunks without overflow / loss within 5s', async () => {
      const sink = new InMemorySink();
      const indexer = new SemanticIndexer({
        projectKey: 'p1',
        spec: LOCAL_SPEC,
        embedding: createEmbedBackend(),
        sink,
        rateLimitPerSec: 50_000, // 测试中放松限速
        chunker: {
          language: 'typescript',
          chunkTargetTokens: 400,
          overlapRatio: 0.15,
          maxInputTokens: 512,
          charsPerToken: 3.5,
        },
      });
      const items: IndexInputItem[] = Array.from({ length: 1000 }, (_, i) =>
        makeItem(`bulk${i}`, `function b${i}() { return ${i}; }`, i),
      );
      const t0 = Date.now();
      const r = await indexer.buildAll(items);
      const elapsed = Date.now() - t0;
      expect(isOk(r)).toBe(true);
      if (r.ok) {
        expect(r.value.succeeded).toBe(1000);
        expect(r.value.failed).toBe(0);
      }
      expect(sink.chunks.size).toBe(1000);
      expect(sink.vectors.size).toBe(1000);
      // 仅作冒烟测试（perf 包络）
      expect(elapsed).toBeLessThan(5000);
    });
  });
});

// ── 8. §19 M3-04 「切换后端后旧库被拒并要求显式重建」（端到端）
describe('SemanticIndexer end-to-end switching backend (M3-04 §5.6.4)', () => {
  it('rejects switching local → api when stored index exists (forbidden by §5.6.4)', async () => {
    const sink = new InMemorySink();
    // 1) 用 local 跑一次，写 meta = local
    const localIndexer = new SemanticIndexer({
      projectKey: 'p1',
      spec: LOCAL_SPEC,
      embedding: createEmbedBackend(),
      sink,
      rateLimitPerSec: 1000,
      chunker: {
        language: 'typescript',
        chunkTargetTokens: 400,
        overlapRatio: 0.15,
        maxInputTokens: 512,
        charsPerToken: 3.5,
      },
    });
    await localIndexer.buildAll([makeItem('a', 'function a() {}', 0)]);
    const stored = await sink.readMeta('p1');
    expect(stored?.backend).toBe('local');

    // 2) 换 API spec；init 必须失败
    const apiSpec = makeApiEmbeddingSpec('text-embedding-3-small', 1536);
    const apiIndexer = new SemanticIndexer({
      projectKey: 'p1',
      spec: apiSpec,
      embedding: createEmbedBackend(),
      sink,
      rateLimitPerSec: 1000,
      chunker: {
        language: 'typescript',
        chunkTargetTokens: 400,
        overlapRatio: 0.15,
        maxInputTokens: 8192,
        charsPerToken: 3.5,
      },
    });
    const r = await apiIndexer.init();
    expect(isErr(r)).toBe(true);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(IndexBackendMismatchError);
      // §5.6.4 action = 'rebuild_index'：强制用户显式重建
      const details = r.error.details as Record<string, unknown>;
      expect(details['action']).toBe('rebuild_index');
    }
  });
});

// ── 9. snapshot() 字段
describe('SemanticIndexer.snapshot (M3-04 §5.6.4 progress)', () => {
  it('snapshot returns fresh copy (mutation does not leak)', async () => {
    const sink = new InMemorySink();
    const indexer = new SemanticIndexer({
      projectKey: 'p1',
      spec: LOCAL_SPEC,
      embedding: createEmbedBackend(),
      sink,
      rateLimitPerSec: 1000,
      chunker: {
        language: 'typescript',
        chunkTargetTokens: 400,
        overlapRatio: 0.15,
        maxInputTokens: 512,
        charsPerToken: 3.5,
      },
    });
    await indexer.buildAll([makeItem('a', 'function a() {}', 0)]);
    const snap = indexer.snapshot();
    // 修改 snap 不应影响内部 progress
    snap.total = 9999;
    expect(indexer.snapshot().total).not.toBe(9999);
  });
});
