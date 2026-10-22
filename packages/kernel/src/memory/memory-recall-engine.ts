// P1 — Hybrid Recall Engine（§7.7）
//
//   三通道：
//     1) FTS5 / BM25（MemorySearchRepository）
//     2) 向量（本地 e5-small 384 维；未装配 / 失败时通道权重归零）
//     3) 结构先验（confidence + recency + hitCount + pinned）
//   融合：RRF（对通道分数尺度不敏感）+ MMR（去冗，避免一次注入 8 条同义偏好）
//
//   关键不变量：
//     * 确定性：同输入（含相同向量）→ 同输出顺序；同分按 id 升序兜底
//     * 可降级：embedding 缺失 / 向量缺失 → 仍能用 FTS + 先验返回结果
//     * 只读：不写 DB，不更新 hitCount（由 MemoryService 统一处理）

import type {
  IsoTimestamp,
  MemoryEntry,
  MemoryKind,
  MemoryLayer,
  MemoryRecallChannelScores,
  MemoryScope,
} from '@shanhai/contracts';

// ─── 1. 端口 ─────────────────────────────────────────
export interface MemoryEmbeddingPort {
  readonly model: string;
  readonly dimensions: number;
  embed(text: string, purpose: 'memory' | 'query'): Promise<number[] | null>;
}

export interface MemoryRecallIndexPort {
  listCandidates(opts: {
    layers: readonly MemoryLayer[];
    scope: MemoryScope;
    limit: number;
  }): MemoryEntry[];
  searchFts(
    query: string,
    opts: { scope: MemoryScope; limit: number },
  ): Array<{
    id: string;
    rawScore: number;
  }>;
  getVectors(ids: readonly string[]): Map<string, Float32Array>;
}

// ─── 2. 输入 / 输出 ──────────────────────────────────
export interface RecallWeights {
  fts: number;
  vector: number;
  prior: number;
}

export const DEFAULT_RECALL_WEIGHTS: RecallWeights = {
  fts: 0.35,
  vector: 0.45,
  prior: 0.2,
};

export interface RecallOptions {
  text: string;
  layers: readonly MemoryLayer[];
  scope: MemoryScope;
  candidateLimit: number;
  topK: number;
  minConfidence: number;
  kinds?: readonly MemoryKind[];
  weights?: RecallWeights;
  mmrLambda?: number;
  maxPerKind?: number;
  embedding?: MemoryEmbeddingPort;
  now?: () => IsoTimestamp;
}

export interface RecallHit {
  entry: MemoryEntry;
  score: number;
  channels: MemoryRecallChannelScores;
}

// ─── 3. 主入口 ───────────────────────────────────────
export async function recallMemories(
  index: MemoryRecallIndexPort,
  opts: RecallOptions,
): Promise<RecallHit[]> {
  const weights = opts.weights ?? DEFAULT_RECALL_WEIGHTS;
  const nowMs = Date.parse((opts.now ?? (() => new Date().toISOString()))());
  const candidates = index
    .listCandidates({
      layers: opts.layers,
      scope: opts.scope,
      limit: Math.max(opts.candidateLimit, 60),
    })
    .filter(
      (e) =>
        e.confidence >= opts.minConfidence &&
        (!opts.kinds || opts.kinds.length === 0 || opts.kinds.includes(e.kind)),
    );
  if (candidates.length === 0) return [];

  const byId = new Map(candidates.map((e) => [e.id as string, e]));
  const maxHit = candidates.reduce((m, e) => Math.max(m, e.hitCount), 0);

  // ─── 3.1 FTS 通道 ────────────────────────────────
  const ftsHits =
    opts.text.trim().length > 0 ? index.searchFts(opts.text, { scope: opts.scope, limit: 50 }) : [];
  const ftsRank = rankMap(ftsHits.filter((h) => byId.has(h.id)).map((h) => h.id));

  // ─── 3.2 向量通道 ────────────────────────────────
  const queryVec = await embedQuery(opts.embedding, opts.text);
  const vectors = queryVec
    ? index.getVectors(candidates.map((e) => e.id as string))
    : new Map<string, Float32Array>();
  const vectorScores = new Map<string, number>();
  if (queryVec && vectors.size > 0) {
    for (const entry of candidates) {
      const vec = vectors.get(entry.id as string);
      if (!vec) continue;
      vectorScores.set(entry.id as string, cosine01(queryVec, vec));
    }
  }
  const vectorRank = rankMap(
    [...vectorScores.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([id]) => id),
  );

  // ─── 3.3 先验 ────────────────────────────────────
  const prior = new Map<string, number>();
  for (const entry of candidates) {
    prior.set(entry.id as string, priorScore(entry, nowMs, maxHit));
  }

  // ─── 3.4 通道归一化 + 加权融合 ────────────────────
  // 通道内用 1/rank 归一化（top=1, 第二=0.5, ...），只依赖排序、对分数尺度不敏感；
  //   再按权重加权：score = wFts*ftsNorm + wVec*vecNorm + wPrior*prior。
  //   （不用原始 RRF 1/(K+rank)：raw 值 ~0.01，会被 prior 完全压制。）
  const vectorAvailable = vectorScores.size > 0;
  const [wFts, wVec, wPrior] = normalizeWeights(weights, vectorAvailable);
  const ftsRawById = new Map<string, number>();
  for (const [id, rank] of ftsRank) ftsRawById.set(id, 1 / rank);
  const vecRawById = new Map<string, number>();
  for (const [id, rank] of vectorRank) vecRawById.set(id, 1 / rank);
  const maxFts = Math.max(1e-9, ...ftsRawById.values());
  const maxVec = Math.max(1e-9, ...vecRawById.values());

  const fused: Array<{ entry: MemoryEntry; score: number; channels: MemoryRecallChannelScores }> =
    [];
  for (const entry of candidates) {
    const id = entry.id as string;
    const ftsNorm = (ftsRawById.get(id) ?? 0) / maxFts;
    const vecNorm = (vecRawById.get(id) ?? 0) / maxVec;
    const priorNorm = prior.get(id) ?? 0;
    const ftsContribution = wFts * ftsNorm;
    const vecContribution = wVec * vecNorm;
    const priorContribution = wPrior * priorNorm;
    const score = ftsContribution + vecContribution + priorContribution;
    if (score <= 0) continue;
    fused.push({
      entry,
      score,
      channels: {
        fts: ftsContribution,
        vector: vecContribution,
        prior: priorContribution,
      },
    });
  }
  fused.sort((a, b) => b.score - a.score || compareId(a.entry, b.entry));

  // ─── 3.5 MMR 去冗 ────────────────────────────────
  const lambda = clamp01(opts.mmrLambda ?? 0.7);
  const maxPerKind = opts.maxPerKind ?? 2;
  const maxScore = fused[0]?.score ?? 1;
  const selected: typeof fused = [];
  const pinned = fused.filter((h) => h.entry.status === 'pinned');
  for (const hit of pinned.slice(0, opts.topK)) selected.push(hit);

  const kindCount = new Map<MemoryKind, number>();
  for (const h of selected) {
    kindCount.set(h.entry.kind, (kindCount.get(h.entry.kind) ?? 0) + 1);
  }
  const selectedIds = new Set(selected.map((h) => h.entry.id as string));

  while (selected.length < opts.topK) {
    let best: (typeof fused)[number] | null = null;
    let bestMmr = Number.NEGATIVE_INFINITY;
    for (const hit of fused) {
      if (selectedIds.has(hit.entry.id as string)) continue;
      const count = kindCount.get(hit.entry.kind) ?? 0;
      if (count >= maxPerKind) continue;
      const maxSim = maxSimilarity(hit.entry, selected, vectors);
      const mmr = lambda * (hit.score / maxScore) - (1 - lambda) * maxSim;
      if (
        mmr > bestMmr ||
        (mmr === bestMmr && best !== null && compareId(hit.entry, best.entry) < 0)
      ) {
        best = hit;
        bestMmr = mmr;
      }
    }
    if (!best) break;
    selected.push(best);
    selectedIds.add(best.entry.id as string);
    kindCount.set(best.entry.kind, (kindCount.get(best.entry.kind) ?? 0) + 1);
  }

  return selected.slice(0, opts.topK);
}

// ─── 4. 持久化辅助（供 MemoryService 记录 exposure）────
export function toHitMeta(hits: readonly RecallHit[]): Array<{
  entryId: string;
  rank: number;
  score: number;
  channels: MemoryRecallChannelScores;
}> {
  return hits.map((h, i) => ({
    entryId: h.entry.id,
    rank: i + 1,
    score: h.score,
    channels: h.channels,
  }));
}

// ─── 5. helpers ──────────────────────────────────────
function rankMap(ids: readonly string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    if (id !== undefined) m.set(id, i + 1);
  }
  return m;
}

function normalizeWeights(w: RecallWeights, vectorAvailable: boolean): [number, number, number] {
  if (vectorAvailable) return [w.fts, w.vector, w.prior];
  const sum = Math.max(1e-6, w.fts + w.prior);
  return [w.fts / sum, 0, w.prior / sum];
}

async function embedQuery(
  embedding: MemoryEmbeddingPort | undefined,
  text: string,
): Promise<number[] | null> {
  if (!embedding || text.trim().length === 0) return null;
  try {
    return await embedding.embed(text, 'query');
  } catch {
    return null;
  }
}

function priorScore(entry: MemoryEntry, nowMs: number, maxHit: number): number {
  const confidence = clamp01(entry.confidence);
  const utility = clamp01(entry.utility ?? 0.5);
  const ref = entry.lastHitAt ?? entry.createdAt;
  const days = Math.max(0, (nowMs - Date.parse(ref)) / 86_400_000);
  const recency = 1 / (1 + days / 30);
  const hit = maxHit > 0 ? Math.min(1, entry.hitCount / maxHit) : 0;
  // P3：utility 进入先验，让「真正有用的记忆」在同等相似度下优先
  let score = confidence * 0.4 + utility * 0.25 + recency * 0.2 + hit * 0.15;
  if (entry.status === 'pinned') score = Math.min(1, score + 0.15);
  return score;
}

function maxSimilarity(
  entry: MemoryEntry,
  selected: ReadonlyArray<{ entry: MemoryEntry }>,
  vectors: Map<string, Float32Array>,
): number {
  let max = 0;
  const vecA = vectors.get(entry.id as string);
  for (const s of selected) {
    const vecB = vectors.get(s.entry.id as string);
    const sim = vecA && vecB ? cosine01(vecA, vecB) : tokenJaccard(entry.content, s.entry.content);
    if (sim > max) max = sim;
  }
  return max;
}

function cosine01(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return clamp01(dot / Math.sqrt(na * nb));
}

function tokenJaccard(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 && tb.size === 0) return 1;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function tokenize(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9一-鿿]+/)
      .filter((t) => t.length > 0),
  );
}

function compareId(a: MemoryEntry, b: MemoryEntry): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}
