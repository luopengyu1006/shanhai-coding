// SPEC §8.3 retrieval_search 双通道融合（lexical + syntax，RRF）
//   RRF(d) = Σ_r 1 / (k + rank_r(d))   k=60 是常用的稳定参数
//   通道命中分布指标可见（用于 UI 与 telemetry）
//   权重可配

export interface RankedItem<T> {
  item: T;
  rank: number;
  score: number;
  channels: string[];
}

export interface FusionInput<T> {
  channels: Array<{ name: string; items: T[] }>;
  k?: number;
  weights?: Record<string, number>;
  topK?: number;
}

export interface FusedItem<T> {
  item: T;
  score: number;
  channels: string[];
  ranks: Record<string, number>;
}

export function reciprocalRankFusion<T extends { id: string }>(
  input: FusionInput<T>,
): FusedItem<T>[] {
  const k = input.k ?? 60;
  const weights = input.weights ?? {};
  const topK = input.topK ?? 20;
  const acc = new Map<
    string,
    { item: T; score: number; channels: Set<string>; ranks: Record<string, number> }
  >();

  for (const ch of input.channels) {
    const w = weights[ch.name] ?? 1;
    const ranked = ch.items;
    for (let i = 0; i < ranked.length; i += 1) {
      const item = ranked[i];
      if (!item) continue;
      const rank = i + 1;
      const inc = w * (1 / (k + rank));
      const cur = acc.get(item.id);
      if (cur) {
        cur.score += inc;
        cur.channels.add(ch.name);
        cur.ranks[ch.name] = rank;
      } else {
        acc.set(item.id, {
          item,
          score: inc,
          channels: new Set([ch.name]),
          ranks: { [ch.name]: rank },
        });
      }
    }
  }

  return [...acc.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((e) => ({
      item: e.item,
      score: e.score,
      channels: [...e.channels],
      ranks: e.ranks,
    }));
}

export interface ChannelMetrics {
  channel: string;
  totalRanked: number;
  inTopK: number;
  topScore: number;
}

export function computeChannelMetrics<T extends { id: string }>(input: {
  channels: Array<{ name: string; items: T[] }>;
  fused: FusedItem<T>[];
}): ChannelMetrics[] {
  const out: ChannelMetrics[] = [];
  for (const ch of input.channels) {
    const ids = new Set(ch.items.map((i) => i.id));
    const inTop = input.fused.filter((f) => f.channels.includes(ch.name)).length;
    out.push({
      channel: ch.name,
      totalRanked: ch.items.length,
      inTopK: inTop,
      topScore:
        ch.items.length > 0
          ? Math.max(...input.fused.filter((f) => f.channels.includes(ch.name)).map((f) => f.score))
          : 0,
    });
    void ids;
  }
  return out;
}

export const DEFAULT_RRF_K = 60;
