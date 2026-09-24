// SPEC §7.7 / §19 M3-09 — Hybrid Recall
//   §7.7 hybrid 策略 = 向量 0.6 + BM25/关键词 0.3 + 新鲜度/热度 0.1
//   §7.7 召回 deterministic + 相关性人工抽检 + 单测
//
// 本文件提供：
//   1) HybridRecallScorer — 三通道融合（向量 + 关键词 + freshness/hit）
//   2) HybridRecallWeights — 权重配置（§7.7 规范性：vector=0.6 / keyword=0.3 / freshness=0.1）
//   3) scoreEntry — 单条打分（暴露给 MemoryInjector.relevance）
//   4) recallHybrid — 顶层入口：从候选池 → 相关性分数数组 → 排序

import type { IsoTimestamp, MemoryEntry } from '@shanhai/contracts';

// ─── 1. 权重（§7.7 规范性）───────────────────────────
export interface HybridRecallWeights {
  vector: number;
  keyword: number;
  freshness: number;
}

export const DEFAULT_HYBRID_WEIGHTS: HybridRecallWeights = {
  vector: 0.6,
  keyword: 0.3,
  freshness: 0.1,
};

// ─── 2. 通道签名 ──────────────────────────────────────
// §3.2 DI：vector / keyword 通道作为回调注入；freshness 由 entry 自身字段计算
export interface VectorScorer {
  // 返回 0..1 相似度（已 L2 归一化向量的余弦）
  score(query: string, entry: MemoryEntry): number | Promise<number>;
}

export interface KeywordScorer {
  // 返回 0..1 相关性（BM25 / token-overlap 等）
  score(query: string, entry: MemoryEntry): number | Promise<number>;
}

export type SyncOrAsync<T> = T | Promise<T>;

// ─── 3. freshness / hit 计算 ──────────────────────────
// §7.7 公式：freshness = 1 / (1 + days_since_last_hit / 30)；hit norm = hit_count / max_hit
function computeFreshness(
  lastHitAt: IsoTimestamp | null,
  createdAt: IsoTimestamp,
  nowMs: number,
): number {
  const ref = lastHitAt ?? createdAt;
  const days = Math.max(0, (nowMs - Date.parse(ref)) / 86_400_000);
  return 1 / (1 + days / 30);
}

function normalizeHitCount(entry: MemoryEntry, maxHit: number): number {
  if (maxHit <= 0) return 0;
  return Math.min(1, entry.hitCount / maxHit);
}

// ─── 4. 顶层 HybridRecallScorer ───────────────────────
export interface HybridRecallScore {
  entryId: string;
  // 0..1 合成相关性（用于 MemoryInjector.relevance）
  relevance: number;
  // 分通道贡献（用于 trace / 调优）
  byChannel: {
    vector: number;
    keyword: number;
    freshness: number;
  };
}

export interface HybridRecallOptions {
  query: string;
  candidates: readonly MemoryEntry[];
  weights?: HybridRecallWeights;
  vector?: VectorScorer;
  keyword?: KeywordScorer;
  now?: () => IsoTimestamp;
}

export async function scoreHybrid(opts: HybridRecallOptions): Promise<HybridRecallScore[]> {
  const weights = opts.weights ?? DEFAULT_HYBRID_WEIGHTS;
  const now = opts.now ?? (() => new Date().toISOString() as IsoTimestamp);
  const nowMs = Date.parse(now());

  // 计算 maxHit 用于 hit 归一化（freshness 通道辅助）
  const maxHit = opts.candidates.reduce((m, e) => Math.max(m, e.hitCount), 0);

  const out: HybridRecallScore[] = [];
  for (const entry of opts.candidates) {
    const vec = opts.vector ? clamp01(await opts.vector.score(opts.query, entry)) : 0;
    const kw = opts.keyword ? clamp01(await opts.keyword.score(opts.query, entry)) : 0;
    const fr =
      weights.freshness *
      (computeFreshness(entry.lastHitAt, entry.createdAt, nowMs) * 0.7 +
        normalizeHitCount(entry, maxHit) * 0.3);
    const relevance = weights.vector * vec + weights.keyword * kw + fr;
    out.push({
      entryId: entry.id,
      relevance: clamp01(relevance),
      byChannel: { vector: vec, keyword: kw, freshness: fr },
    });
  }
  return out;
}

// ─── 5. 纯同步版本（无需向量通道时）──────────────────
export interface KeywordOnlyScorerOptions {
  // 简单 BM25-lite：term overlap + 长度惩罚
  minTokenLen?: number;
}

export class TokenOverlapKeywordScorer implements KeywordScorer {
  constructor(private readonly opts: KeywordOnlyScorerOptions = {}) {}

  score(query: string, entry: MemoryEntry): number {
    const minLen = this.opts.minTokenLen ?? 1;
    const qTokens = tokenize(query).filter((t) => t.length >= minLen);
    const eTokens = tokenize(entry.content).filter((t) => t.length >= minLen);
    if (qTokens.length === 0) return 0;
    const eSet = new Set(eTokens);
    let hits = 0;
    for (const qt of qTokens) if (eSet.has(qt)) hits++;
    // 长度惩罚：候选长度远大于 query 时相关性衰减
    const lenRatio = Math.min(1, qTokens.length / Math.max(1, eTokens.length));
    return clamp01((hits / qTokens.length) * (0.5 + 0.5 * lenRatio));
  }
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9一-鿿]+/)
    .filter((t) => t.length > 0);
}

// ─── 6. 工厂 ──────────────────────────────────────────
export interface HybridRecallOptionsFull extends HybridRecallOptions {
  keyword: KeywordScorer;
}

export function createHybridRecallScorer(opts: {
  weights?: HybridRecallWeights;
  keyword?: KeywordScorer;
  vector?: VectorScorer;
}): (query: string, candidates: readonly MemoryEntry[]) => Promise<HybridRecallScore[]> {
  const keyword = opts.keyword ?? new TokenOverlapKeywordScorer();
  return async (query, candidates) =>
    scoreHybrid({
      query,
      candidates,
      ...(opts.weights ? { weights: opts.weights } : {}),
      keyword,
      ...(opts.vector ? { vector: opts.vector } : {}),
    });
}

// ─── helpers ──────────────────────────────────────────
function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

// ─── 7. Convenience: relevance for MemoryInjector ─────
export function relevanceFromScores(
  scores: readonly HybridRecallScore[],
): Array<{ entryId: string; relevance: number }> {
  return scores.map((s) => ({ entryId: s.entryId, relevance: s.relevance }));
}
