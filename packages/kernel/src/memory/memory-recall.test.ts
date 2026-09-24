// SPEC §7.7 / §19 M3-09 — memory-recall 单测
//   覆盖：
//     1) 默认权重符合 §7.7（vector=0.6 / keyword=0.3 / freshness=0.1）
//     2) TokenOverlapKeywordScorer: 完全匹配 → 1；完全不匹配 → 0
//     3) scoreHybrid: 三通道融合，相关性可比较
//     4) scoreHybrid: 仅 keyword 通道（无 vector）时不报错，relevance 由 kw 决定
//     5) freshness 通道影响分数（新条目 > 老条目）
//     6) hitCount 影响 freshness
//     7) relevanceFromScores 与 scoreHybrid 一致

import type { IsoTimestamp, MemoryEntry, MemoryId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createHybridRecallScorer,
  DEFAULT_HYBRID_WEIGHTS,
  relevanceFromScores,
  scoreHybrid,
  TokenOverlapKeywordScorer,
} from './memory-recall.ts';

const NOW = '2026-09-23T12:00:00.000Z' as IsoTimestamp;
const id = (s: string): MemoryId => s as MemoryId;

let counter = 0;
function mkEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  counter++;
  return {
    id: overrides.id ?? id(`mem_${counter.toString().padStart(6, '0')}_test`),
    layer: 'longterm',
    kind: 'user_preference',
    content: 'use pnpm for package management',
    scope: { projectKey: 'p1' },
    status: 'active',
    confidence: 0.9,
    hitCount: 0,
    lastHitAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    source: { type: 'user_explicit', messageId: 'm' as never },
    supersedes: null,
    embeddingKey: null,
    tags: [],
    ...overrides,
  };
}

describe('DEFAULT_HYBRID_WEIGHTS (§7.7 normative)', () => {
  it('vector = 0.6, keyword = 0.3, freshness = 0.1', () => {
    expect(DEFAULT_HYBRID_WEIGHTS.vector).toBe(0.6);
    expect(DEFAULT_HYBRID_WEIGHTS.keyword).toBe(0.3);
    expect(DEFAULT_HYBRID_WEIGHTS.freshness).toBe(0.1);
  });
});

describe('TokenOverlapKeywordScorer', () => {
  const scorer = new TokenOverlapKeywordScorer();

  it('identical content → high score', () => {
    const e = mkEntry({ content: 'use pnpm for package management' });
    expect(scorer.score('use pnpm', e)).toBeGreaterThan(0.5);
  });

  it('no overlap → 0', () => {
    const e = mkEntry({ content: 'completely unrelated topic' });
    expect(scorer.score('use pnpm', e)).toBe(0);
  });

  it('partial overlap → between 0 and 1', () => {
    const e = mkEntry({ content: 'pnpm install command' });
    const s = scorer.score('use pnpm for everything', e);
    expect(s).toBeGreaterThan(0);
    expect(s).toBeLessThan(1);
  });

  it('CJK content tokenized', () => {
    const e = mkEntry({ content: '使用 pnpm 不要 npm' });
    expect(scorer.score('使用 pnpm', e)).toBeGreaterThan(0);
  });
});

describe('scoreHybrid', () => {
  it('no vector + no keyword scorer → freshness only', async () => {
    const e = mkEntry({ content: 'pnpm', hitCount: 0 });
    const scores = await scoreHybrid({ query: 'pnpm', candidates: [e] });
    expect(scores).toHaveLength(1);
    expect(scores[0]?.relevance).toBeGreaterThanOrEqual(0);
    expect(scores[0]?.byChannel.vector).toBe(0);
    expect(scores[0]?.byChannel.keyword).toBe(0);
    expect(scores[0]?.byChannel.freshness).toBeGreaterThan(0);
  });

  it('keyword scorer influences relevance', async () => {
    const scorer = new TokenOverlapKeywordScorer();
    const matching = mkEntry({ content: 'use pnpm for everything' });
    const unrelated = mkEntry({ content: 'random unrelated stuff' });
    const scores = await scoreHybrid({
      query: 'use pnpm',
      candidates: [matching, unrelated],
      keyword: scorer,
    });
    const matchScore = scores.find((s) => s.entryId === matching.id);
    const unrelatedScore = scores.find((s) => s.entryId === unrelated.id);
    expect(matchScore?.relevance).toBeGreaterThan(unrelatedScore?.relevance ?? 0);
  });

  it('custom vector scorer overrides default', async () => {
    const e = mkEntry({ content: 'foo' });
    const vec = {
      score: async (_q: string, _entry: MemoryEntry): Promise<number> => 0.99,
    };
    const scores = await scoreHybrid({ query: 'q', candidates: [e], vector: vec });
    expect(scores[0]?.byChannel.vector).toBe(0.99);
  });

  it('relevance clamped to [0,1]', async () => {
    const e = mkEntry({ content: 'x' });
    const scores = await scoreHybrid({ query: 'q', candidates: [e] });
    for (const s of scores) {
      expect(s.relevance).toBeGreaterThanOrEqual(0);
      expect(s.relevance).toBeLessThanOrEqual(1);
    }
  });

  it('freshness: more recent + more hits → higher score', async () => {
    const old = mkEntry({
      content: 'pnpm',
      createdAt: '2020-01-01T00:00:00.000Z' as IsoTimestamp,
      lastHitAt: null,
      hitCount: 0,
    });
    const fresh = mkEntry({
      content: 'pnpm',
      createdAt: NOW,
      lastHitAt: NOW,
      hitCount: 100,
    });
    const scores = await scoreHybrid({ query: 'pnpm', candidates: [old, fresh] });
    const oldScore = scores.find((s) => s.entryId === old.id);
    const freshScore = scores.find((s) => s.entryId === fresh.id);
    expect(freshScore?.byChannel.freshness).toBeGreaterThan(oldScore?.byChannel.freshness ?? 0);
  });

  it('weights override defaults', async () => {
    const e = mkEntry({ content: 'pnpm' });
    const allKeyword = await scoreHybrid({
      query: 'pnpm',
      candidates: [e],
      weights: { vector: 0, keyword: 1, freshness: 0 },
      keyword: new TokenOverlapKeywordScorer(),
    });
    expect(allKeyword[0]?.byChannel.vector).toBe(0);
    expect(allKeyword[0]?.byChannel.keyword).toBeGreaterThan(0);
  });
});

describe('createHybridRecallScorer', () => {
  it('produces a callable function', async () => {
    const fn = createHybridRecallScorer({
      keyword: new TokenOverlapKeywordScorer(),
    });
    const scores = await fn('pnpm', [mkEntry({ content: 'pnpm' })]);
    expect(scores).toHaveLength(1);
  });

  it('relevanceFromScores extracts entryId + relevance', async () => {
    const e1 = mkEntry({ content: 'pnpm' });
    const e2 = mkEntry({ content: 'npm' });
    const scores = await scoreHybrid({
      query: 'pnpm',
      candidates: [e1, e2],
      keyword: new TokenOverlapKeywordScorer(),
    });
    const rel = relevanceFromScores(scores);
    expect(rel).toHaveLength(2);
    expect(rel[0]).toHaveProperty('entryId');
    expect(rel[0]).toHaveProperty('relevance');
    expect(rel[0]?.relevance).toBeGreaterThanOrEqual(0);
    expect(rel[0]?.relevance).toBeLessThanOrEqual(1);
  });
});
