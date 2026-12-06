// bili-radar 信号计算 — 相对博主自身基线的倍数偏离
//
//   为什么是「倍数」而不是绝对播放量：
//     千万粉 UP 主随便一条破百万（那是基线），50 万粉 UP 主 24h 30 万可能就是爆了。
//     baseline = 该 UP 主近 N 条投稿在「同一年龄档」的播放中位数（纯代码、可解释）。
//     multiple = views@anchor / max(baseline, 1)。
//
// 与 store 的分工：signal 只做纯计算（无 IO、无时钟），便于确定性测试与回放。

import { ageHoursBetween } from './store.ts';
import type { AgeAnchor, BurstSignal, Content, Creator, MetricSample } from './types.ts';

export interface BurstCandidate {
  signal: BurstSignal;
  /** 参与基线的样本量（< 3 时信号证据不足，调用方应降权提示）。 */
  baselineSampleCount: number;
}

export interface BurstOptions {
  /** 倍数阈值（默认 3.0）。 */
  threshold: number;
  /** 基线窗口：近 N 条投稿（默认 10）。 */
  baselineWindow: number;
  /** 基线最少样本条数（低于此数不产信号，默认 3）。 */
  minBaselineContents: number;
}

export const DEFAULT_BURST_OPTIONS: BurstOptions = {
  threshold: 3.0,
  baselineWindow: 10,
  minBaselineContents: 3,
};

/**
 * 单条投稿的爆款判定。
 *   viewsAtAnchor：该内容在 anchor 档的最新采样播放
 *   baselineContents：同 UP 主其它投稿在同档的采样（含旧投稿的历史样本）
 * 返回 null = 不构成信号（样本不足 / 未过阈值）。
 */
export function evaluateBurst(args: {
  creator: Creator;
  content: Content;
  samples: MetricSample[];
  nowMs: number;
  baselineContents: Array<{ content: Content; samples: MetricSample[] }>;
  options?: Partial<BurstOptions>;
}): BurstCandidate | null {
  const opts = { ...DEFAULT_BURST_OPTIONS, ...(args.options ?? {}) };
  const { creator, content, samples, baselineContents } = args;

  if (samples.length === 0) return null;
  // 取「该内容已达到的最高年龄档」的采样作为观测点
  const withViews = samples.filter((s) => s.views > 0);
  if (withViews.length === 0) return null;
  const observed = withViews.reduce(
    (best, s) => (s.anchor > best.anchor ? s : best),
    withViews[0]!,
  );
  const anchor = observed.anchor;

  // 基线：同 UP 主、排除当条、锚定同一年龄档（时间口径严格一致，见 baselineSampleFor 注释）、
  // 近 baselineWindow 条内取播放中位数
  const pool: number[] = [];
  const historical = baselineContents
    .filter((b) => b.content.bvid !== content.bvid)
    .map((b) => {
      const s = baselineSampleFor(b.samples, anchor);
      return s ? { publishedAt: b.content.publishedAt, views: s.views } : null;
    })
    .filter((x): x is { publishedAt: string; views: number } => x !== null)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
    .slice(0, opts.baselineWindow);
  for (const h of historical) pool.push(h.views);

  if (pool.length < opts.minBaselineContents) return null;
  const baseline = median(pool);
  if (baseline <= 0) return null;

  const multiple = observed.views / baseline;
  if (multiple < opts.threshold) return null;

  return {
    signal: {
      bvid: content.bvid,
      creatorMid: creator.mid,
      creatorName: creator.name,
      category: creator.category,
      tier: creator.tier,
      title: content.title,
      url: content.url,
      publishedAt: content.publishedAt,
      computedAt: new Date(args.nowMs).toISOString(),
      anchor,
      views: observed.views,
      baselineViews: baseline,
      multiple: Math.round(multiple * 10) / 10,
    },
    baselineSampleCount: pool.length,
  };
}

/**
 * 全库扫描：对「最近 windowHours 内发布的投稿」逐条判定，返回按倍数降序的候选清单。
 *   纯函数（nowMs 显式传入）——同一库状态 + 同一时刻 → 同一结果，天然可回放验证。
 */
export function scanBursts(args: {
  creators: Creator[];
  allContents: Map<string, Content>;
  samplesOf: (bvid: string) => MetricSample[];
  nowMs: number;
  windowHours: number;
  options?: Partial<BurstOptions>;
  categoryFilter?: string | null;
}): BurstCandidate[] {
  const opts = { ...DEFAULT_BURST_OPTIONS, ...(args.options ?? {}) };
  const creatorByMid = new Map(args.creators.map((c) => [c.mid, c]));
  const candidates: BurstCandidate[] = [];

  // 预取每个 UP 主的投稿（排除窗口过滤只是为了减少重复 map 扫描）
  const byCreator = new Map<string, Array<{ content: Content; samples: MetricSample[] }>>();
  for (const content of args.allContents.values()) {
    const list = byCreator.get(content.creatorMid) ?? [];
    list.push({ content, samples: args.samplesOf(content.bvid) });
    byCreator.set(content.creatorMid, list);
  }

  for (const [mid, list] of byCreator) {
    const creator = creatorByMid.get(mid);
    if (!creator) continue; // 博主已退订：跳过但不删历史
    if (args.categoryFilter && creator.category !== args.categoryFilter) continue;
    for (const { content } of list) {
      const age = ageHoursBetween(content.publishedAt, args.nowMs);
      if (age > args.windowHours || age < 0) continue;
      const hit = evaluateBurst({
        creator,
        content,
        samples: args.samplesOf(content.bvid),
        nowMs: args.nowMs,
        baselineContents: list,
        options: opts,
      });
      if (hit) candidates.push(hit);
    }
  }

  candidates.sort(
    (a, b) => b.signal.multiple - a.signal.multiple || b.signal.views - a.signal.views,
  );
  return candidates;
}

/** 所在 UP 主当前可用的曲线摘要（供工具输出，不必等 72h 走完）。 */
export function growthSummary(samples: MetricSample[]): string {
  if (samples.length === 0) return 'no samples';
  return samples.map((s) => `${s.anchor}h:${formatCount(s.views)}`).join(' → ');
}

export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const abs = Math.abs(n);
  if (abs >= 100_000_000) return `${(n / 100_000_000).toFixed(1)}亿`;
  if (abs >= 10_000) return `${(n / 10_000).toFixed(1)}万`;
  return String(n);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * 基线样本选定规则：**只用同年龄档样本**（取该档最新一次采样）。
 *
 *   为什么不允许跨档借基线：
 *     小档（如 2h）借给大档观测 → 基线偏低 → 倍数虚高 → 误报；
 *     大档（如 72h 现行值）借给小档观测 → 基线失真。
 *   冷启动代价（有意取舍）：订阅后前 2~3 天 24/48h 档基线未养成 → 无信号；
 *   72h 档当轮即可出（存量投稿的现行播放进 72 档初始样本，bilibili.ts rawItemToInitialSample）。
 */
function baselineSampleFor(samples: MetricSample[], anchor: AgeAnchor): MetricSample | null {
  let best: MetricSample | null = null;
  for (const s of samples) {
    if (s.anchor !== anchor || s.views <= 0) continue;
    if (best === null || s.sampledAt > best.sampledAt) best = s;
  }
  return best;
}

/** 供排序/展示用的档位引用（AgeAnchor 数值本身可比较）。 */
export const ANCHOR_ORDER: readonly AgeAnchor[] = [2, 6, 24, 48, 72];
