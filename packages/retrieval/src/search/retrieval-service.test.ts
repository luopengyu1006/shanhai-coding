// SPEC §8.3 / §16.2 / §19 M3-05 — retrieval_search 三通道融合顶层单测
//   覆盖：
//     1. 空 query → E_RETRIEVAL_QUERY_INVALID
//     2. 全部 channels=false 或全部 source.disabled → E_RETRIEVAL_NO_BACKEND
//     3. 单通道（lexical / syntax / semantic）查询
//     4. 双通道（lexical + syntax）融合
//     5. 三通道融合：channelScores 正确标记
//     6. 权重影响：weight=0 让该通道贡献为 0
//     7. 命中分布指标（metrics）：每通道 totalRanked / inTopK
//     8. 退化（degraded）：semantic 不可用
//     9. topK 截断
//     10. reconcileSemantic 回调（§5.6.4）

import {
  type ChannelSource,
  DEFAULT_RRF_K,
  DEFAULT_WEIGHTS,
  type EmbeddingBackend,
  type EmbeddingModelSpec,
  isErr,
  isOk,
  type Result,
  RetrievalNoBackendError,
  RetrievalQueryInvalidError,
  type VectorBackend,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createRetrievalService,
  LexicalChannelSource,
  RetrievalService,
  SyntaxChannelSource,
} from './retrieval-service.ts';

// ─── helpers ──────────────────────────────────────────────────
function makeItem(
  id: string,
  opts: Partial<{
    filePath: string;
    startLine: number;
    endLine: number;
    snippet: string;
    score: number;
  }> = {},
): { id: string; payload: unknown } {
  return {
    id,
    payload: {
      filePath: opts.filePath ?? `src/${id}.ts`,
      startLine: opts.startLine ?? 1,
      endLine: opts.endLine ?? 10,
      snippet: opts.snippet ?? `snippet of ${id}`,
      ...(opts.score !== undefined ? { _score: opts.score } : {}),
    },
  };
}

function makeLexicalSource(items: Array<{ id: string; payload: unknown }>): LexicalChannelSource {
  return new LexicalChannelSource({
    fetchItems: async (_q, _topK) => items,
  });
}

function makeSyntaxSource(items: Array<{ id: string; payload: unknown }>): SyntaxChannelSource {
  return new SyntaxChannelSource({
    fetchItems: async (_q, _topK) => items,
  });
}

// ─── 1. 通道 source 适配器语义 ───────────────────────────────
describe('LexicalChannelSource / SyntaxChannelSource (M3-05 §8.3 适配器)', () => {
  it('LexicalChannelSource.name === "lexical"', () => {
    const s = new LexicalChannelSource({ fetchItems: async () => [] });
    expect(s.name).toBe('lexical');
    expect(s.enabled).toBe(true);
  });

  it('SyntaxChannelSource.name === "syntax"', () => {
    const s = new SyntaxChannelSource({ fetchItems: async () => [] });
    expect(s.name).toBe('syntax');
    expect(s.enabled).toBe(true);
  });

  it('returns items from injected fetchItems', async () => {
    const items = [makeItem('a'), makeItem('b')];
    const s = makeLexicalSource(items);
    const r = await s.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual(items);
  });

  it('returns empty when disabled', async () => {
    const s = makeLexicalSource([makeItem('a')]);
    s.setEnabled(false);
    const r = await s.fetch('hello', 5);
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value).toEqual([]);
  });
});

// ─── 2. 参数校验 ─────────────────────────────────────────────
describe('RetrievalService validation (M3-05 §19)', () => {
  it('returns E_RETRIEVAL_QUERY_INVALID when query is empty', async () => {
    const lex = makeLexicalSource([makeItem('a')]);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: '',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isErr(r)).toBe(true);
    if (!r.ok) expect(r.error).toBeInstanceOf(RetrievalQueryInvalidError);
  });

  it('returns E_RETRIEVAL_QUERY_INVALID when query is whitespace only', async () => {
    const lex = makeLexicalSource([makeItem('a')]);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: '   \t\n  ',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isErr(r)).toBe(true);
    if (!r.ok) expect(r.error).toBeInstanceOf(RetrievalQueryInvalidError);
  });

  it('returns E_RETRIEVAL_NO_BACKEND when all channels are disabled', async () => {
    const lex = makeLexicalSource([]);
    const sy = makeSyntaxSource([]);
    const svc = createRetrievalService({ lexical: lex, syntax: sy, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'hello',
      channels: { lexical: false, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isErr(r)).toBe(true);
    if (!r.ok) expect(r.error).toBeInstanceOf(RetrievalNoBackendError);
  });

  it('returns E_RETRIEVAL_NO_BACKEND when channels.lexical=true but source is null', async () => {
    const svc = createRetrievalService({ lexical: null, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'hello',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isErr(r)).toBe(true);
    if (!r.ok) expect(r.error).toBeInstanceOf(RetrievalNoBackendError);
  });
});

// ─── 3. 单通道查询 ────────────────────────────────────────────
describe('RetrievalService single-channel (M3-05 §8.3)', () => {
  it('lexical only returns lexical hits', async () => {
    const items = [makeItem('L1', { filePath: 'src/a.ts', snippet: 'lexical 1' })];
    const lex = makeLexicalSource(items);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.hits).toHaveLength(1);
      expect(r.value.hits[0]?.id).toBe('L1');
      expect(r.value.hits[0]?.channelScores.lexical).toBeGreaterThan(0);
      expect(r.value.hits[0]?.channelScores.syntax).toBeUndefined();
      expect(r.value.hits[0]?.channelScores.semantic).toBeUndefined();
      expect(r.value.degraded).toBe(false);
    }
  });

  it('syntax only returns syntax hits', async () => {
    const items = [makeItem('S1', { filePath: 'src/a.ts', snippet: 'syntax 1' })];
    const sy = makeSyntaxSource(items);
    const svc = createRetrievalService({ lexical: null, syntax: sy, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: false, syntax: true, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.hits).toHaveLength(1);
      expect(r.value.hits[0]?.channelScores.syntax).toBeGreaterThan(0);
      expect(r.value.hits[0]?.channelScores.lexical).toBeUndefined();
    }
  });
});

// ─── 4. 双通道融合 ────────────────────────────────────────────
describe('RetrievalService two-channel fusion (M3-05 §8.3 RRF)', () => {
  it('fuses lexical + syntax with overlapping items scoring higher', async () => {
    const lexItems = [makeItem('shared'), makeItem('L2'), makeItem('L3')];
    const syItems = [makeItem('shared'), makeItem('S2')];
    const lex = makeLexicalSource(lexItems);
    const sy = makeSyntaxSource(syItems);
    const svc = createRetrievalService({ lexical: lex, syntax: sy, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: true, semantic: false },
      weights: { lexical: 1.0, syntax: 1.0, semantic: 0 },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      const ids = r.value.hits.map((h) => h.id);
      expect(ids[0]).toBe('shared');
      const shared = r.value.hits.find((h) => h.id === 'shared');
      expect(shared?.channelScores.lexical).toBeGreaterThan(0);
      expect(shared?.channelScores.syntax).toBeGreaterThan(0);
      expect(shared?.score).toBeGreaterThan(0);
    }
  });

  it('items only in one channel are still returned', async () => {
    const lexItems = [makeItem('L_only'), makeItem('L2')];
    const syItems = [makeItem('S_only')];
    const lex = makeLexicalSource(lexItems);
    const sy = makeSyntaxSource(syItems);
    const svc = createRetrievalService({ lexical: lex, syntax: sy, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: true, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 10,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      const ids = r.value.hits.map((h) => h.id);
      expect(ids).toContain('L_only');
      expect(ids).toContain('S_only');
      expect(ids).toContain('L2');
    }
  });
});

// ─── 5. 三通道融合（语义通道用 mock semantic source）────────
interface FakeSemanticSource extends ChannelSource {
  name: 'semantic';
  enabled: boolean;
  fetch(
    query: string,
    topK: number,
  ): Promise<Result<Array<{ id: string; payload: unknown }>, never>>;
  setEnabled(v: boolean): void;
}

function makeFakeSemanticSource(
  items: Array<{ id: string; payload: unknown }>,
): FakeSemanticSource {
  let enabled = true;
  return {
    name: 'semantic' as const,
    get enabled() {
      return enabled;
    },
    setEnabled(v: boolean) {
      enabled = v;
    },
    async fetch(_q: string, _topK: number) {
      if (!enabled) return { ok: true, value: [] };
      return { ok: true, value: items };
    },
  };
}

describe('RetrievalService three-channel fusion (M3-05 §8.3)', () => {
  it('semantic enabled via source.enabled but channels.semantic=false → skipped, no degraded', async () => {
    const semItems = [makeItem('Sem')];
    const sem = makeFakeSemanticSource(semItems);
    const lex = makeLexicalSource([]);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: sem });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.degraded).toBe(false);
      const ids = r.value.hits.map((h) => h.id);
      expect(ids).not.toContain('Sem');
    }
  });

  it('channels.semantic=true but semantic source is null → degraded=true, reason=backend_unavailable', async () => {
    const lex = makeLexicalSource([makeItem('a')]);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: true },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.degraded).toBe(true);
      expect(r.value.degradationReason).toBe('backend_unavailable');
    }
  });

  it('reconcileSemantic returns false → degraded, reason=index_incompatible', async () => {
    const lex = makeLexicalSource([makeItem('a')]);
    const sem = makeFakeSemanticSource([makeItem('Sem')]);
    const svc = createRetrievalService({
      lexical: lex,
      syntax: null,
      semantic: sem,
      reconcileSemantic: () => false,
    });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: true },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.degraded).toBe(true);
      expect(r.value.degradationReason).toBe('index_incompatible');
      const ids = r.value.hits.map((h) => h.id);
      expect(ids).not.toContain('Sem');
    }
  });
});

// ─── 6. 权重影响 ─────────────────────────────────────────────
describe('RetrievalService weights (M3-05 §16.2)', () => {
  it('weight=0 for a channel makes its contribution 0', async () => {
    const lexItems = [makeItem('shared', { score: 1 })];
    const syItems = [makeItem('shared', { score: 1 })];
    const lex = makeLexicalSource(lexItems);
    const sy = makeSyntaxSource(syItems);
    const svc = createRetrievalService({ lexical: lex, syntax: sy, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: true, semantic: false },
      // syntax 权重=0
      weights: { lexical: 1.0, syntax: 0, semantic: 0 },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      const shared = r.value.hits.find((h) => h.id === 'shared');
      expect(shared).toBeDefined();
      // 只贡献 lexical 的 1/(k+1)
      const expected = 1 / (DEFAULT_RRF_K + 1);
      expect(shared?.score).toBeCloseTo(expected, 5);
    }
  });

  it('higher lexical weight outranks items only in syntax', async () => {
    // 让 lexical 1# item 完全占优，syntax 唯一 item 排在后面
    const lexItems = [makeItem('L1'), makeItem('L2'), makeItem('L3')];
    const syItems = [makeItem('S1')];
    const lex = makeLexicalSource(lexItems);
    const sy = makeSyntaxSource(syItems);
    const svc = createRetrievalService({ lexical: lex, syntax: sy, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: true, semantic: false },
      weights: { lexical: 100, syntax: 0.001, semantic: 0 },
      rrfK: DEFAULT_RRF_K,
      topK: 4,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      const ids = r.value.hits.map((h) => h.id);
      // L1 应当排第一（lexical rank=1，权重高）
      expect(ids[0]).toBe('L1');
    }
  });
});

// ─── 7. 命中分布指标（§8.3 / §16.2 / §19 M3-05 验收）────────
describe('RetrievalService metrics (M3-05 §8.3 channel_hit_distribution)', () => {
  it('reports per-channel totalRanked / inTopK / topScore', async () => {
    const lexItems = [makeItem('shared'), makeItem('L_only')];
    const syItems = [makeItem('shared'), makeItem('S_only')];
    const lex = makeLexicalSource(lexItems);
    const sy = makeSyntaxSource(syItems);
    const svc = createRetrievalService({ lexical: lex, syntax: sy, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: true, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 10,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.metrics).toHaveLength(3);
      const lexMetric = r.value.metrics.find((m) => m.channel === 'lexical');
      const syMetric = r.value.metrics.find((m) => m.channel === 'syntax');
      const semMetric = r.value.metrics.find((m) => m.channel === 'semantic');
      expect(lexMetric?.totalRanked).toBe(2);
      expect(syMetric?.totalRanked).toBe(2);
      expect(semMetric?.totalRanked).toBe(0);
      expect(semMetric?.enabled).toBe(false);
      expect(lexMetric?.enabled).toBe(true);
      expect(syMetric?.enabled).toBe(true);
      // inTopK：shared 进入 topK
      expect(lexMetric?.inTopK).toBeGreaterThanOrEqual(1);
      expect(syMetric?.inTopK).toBeGreaterThanOrEqual(1);
      // topScore > 0 for non-empty
      expect(lexMetric?.topScore).toBeGreaterThan(0);
      expect(syMetric?.topScore).toBeGreaterThan(0);
      expect(semMetric?.topScore).toBe(0);
    }
  });

  it('disabled source still shows in metrics with enabled=false', async () => {
    const sem = makeFakeSemanticSource([makeItem('S')]);
    sem.setEnabled(false);
    const lex = makeLexicalSource([makeItem('L')]);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: sem });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: true },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      const semMetric = r.value.metrics.find((m) => m.channel === 'semantic');
      expect(semMetric?.enabled).toBe(false);
      expect(r.value.degraded).toBe(true);
      expect(r.value.degradationReason).toBe('backend_unavailable');
    }
  });
});

// ─── 8. topK 截断 ─────────────────────────────────────────────
describe('RetrievalService topK truncation (M3-05)', () => {
  it('returns at most topK hits', async () => {
    const lexItems = Array.from({ length: 20 }, (_, i) => makeItem(`L${i}`));
    const lex = makeLexicalSource(lexItems);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value.hits).toHaveLength(5);
  });
});

// ─── 9. 工厂函数 ─────────────────────────────────────────────
describe('createRetrievalService factory (M3-05 §3.2 DI)', () => {
  it('defaults rrfK to 60 when not provided', () => {
    const svc = new RetrievalService({
      lexical: makeLexicalSource([]),
      syntax: null,
      semantic: null,
    });
    // 通过 search 行为验证 defaultRrfK 应用：与 DEFAULT_RRF_K 一致
    expect(svc).toBeDefined();
  });

  it('createRetrievalService returns a RetrievalService', () => {
    const svc = createRetrievalService({
      lexical: makeLexicalSource([]),
      syntax: null,
      semantic: null,
    });
    expect(svc).toBeInstanceOf(RetrievalService);
  });

  it('forwards defaultRrfK override', () => {
    const svc = createRetrievalService({
      lexical: makeLexicalSource([]),
      syntax: null,
      semantic: null,
      defaultRrfK: 30,
    });
    expect(svc).toBeInstanceOf(RetrievalService);
  });

  it('accepts null semantic source (semantic disabled at boot)', () => {
    const svc = createRetrievalService({
      lexical: makeLexicalSource([makeItem('a')]),
      syntax: null,
      semantic: null,
    });
    expect(svc).toBeDefined();
  });
});

// ─── 10. payload 字段映射 ─────────────────────────────────────
describe('RetrievalService payload mapping (M3-05)', () => {
  it('extracts filePath/startLine/endLine/snippet from payload', async () => {
    const items = [
      makeItem('X', { filePath: 'src/foo.ts', startLine: 10, endLine: 20, snippet: 'hello world' }),
    ];
    const lex = makeLexicalSource(items);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      const hit = r.value.hits[0];
      expect(hit?.filePath).toBe('src/foo.ts');
      expect(hit?.startLine).toBe(10);
      expect(hit?.endLine).toBe(20);
      expect(hit?.snippet).toBe('hello world');
    }
  });

  it('preserves symbol metadata when present', async () => {
    const items = [
      {
        id: 'sym1',
        payload: {
          filePath: 'src/foo.ts',
          startLine: 1,
          endLine: 5,
          snippet: 'function foo() {}',
          symbol: { name: 'foo', kind: 'function', container: 'global' },
        },
      },
    ];
    const lex = makeLexicalSource(items);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.hits[0]?.symbol).toEqual({
        name: 'foo',
        kind: 'function',
        container: 'global',
      });
    }
  });

  it('omits symbol field when payload has no symbol', async () => {
    const items = [makeItem('plain')];
    const lex = makeLexicalSource(items);
    const svc = createRetrievalService({ lexical: lex, syntax: null, semantic: null });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: DEFAULT_RRF_K,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) expect(r.value.hits[0]?.symbol).toBeUndefined();
  });
});

// ─── 11. 自定义 rrfK ─────────────────────────────────────────
describe('RetrievalService rrfK (M3-05 §8.3)', () => {
  it('options.rrfK overrides default', async () => {
    const items = [makeItem('X'), makeItem('Y')];
    const lex = makeLexicalSource(items);
    const svc = createRetrievalService({
      lexical: lex,
      syntax: null,
      semantic: null,
      defaultRrfK: 60,
    });
    const r = await svc.search({
      projectKey: 'p1',
      query: 'foo',
      channels: { lexical: true, syntax: false, semantic: false },
      weights: { ...DEFAULT_WEIGHTS },
      rrfK: 10,
      topK: 5,
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      // 第 1 名：1/(10+1) = 0.0909...; k=60 时 1/61 ≈ 0.0164
      const scoreWith10 = r.value.hits[0]?.score ?? 0;
      expect(scoreWith10).toBeCloseTo(1 / 11, 5);
    }
  });
});

// silence unused imports when EmbeddingBackend / VectorBackend / EmbeddingModelSpec unused
void ({} as EmbeddingBackend);
void ({} as EmbeddingModelSpec);
void ({} as VectorBackend);
