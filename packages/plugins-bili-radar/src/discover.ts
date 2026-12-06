// bili-radar 博主发现 — 方向关键词 → 候选UP主 → 打分与分层建议
//
//   数据源（实测 2026-12，匿名可用）：
//     1) 主站视频搜索 search/type（WBI 签名）→ 关键词空间内「谁在出内容、流量多大、活跃度」
//     2) relation/stat 粉丝数 → heads/mid 分层依据
//   产出：推荐清单（供用户确认后 bili_creator_add 订阅）——发现只读不写，
//   与订阅动作（write 权限档）分离。
//
//   打分口径（可解释，黑盒最小化）：
//     medianPlay = 该 UP 主在搜索结果中命中视频的播放中位数 —— 方向内的真实流量证据
//     recent30d  = 近 30 天新作数 —— 活跃度（追踪不活跃账号无价值）
//     score      = log10(medianPlay+10) × 活跃系数(1.2/0.8/0.5) × 多关键词命中加成(1.15)
//   分层建议：
//     fans ≥ 100w → heads；AI 方向 → peers（AI 同行）；其余 → mid
//   噪声过滤：medianPlay < 300 丢弃；最近更新 > 90 天丢弃（不活跃）。

import { type BilibiliClient, stripHighlightTags } from './bilibili.ts';
import { formatCount } from './signal.ts';
import type { BiliDirectionConfig } from './types.ts';

const AI_HINT_RE = /AI|人工智能|智能体|生成式|AIGC|大模型/iu;

/** 方向（用户长期偏好；配置在 plugins['bili-radar'].directions）。 */
export type DiscoveryDirection = BiliDirectionConfig;

export interface CreatorRecommendation {
  mid: string;
  name: string;
  fans: number | null;
  videos_found: number;
  median_play: number;
  recent_videos_30d: number;
  last_published_at: string | null;
  sample_titles: string[];
  suggested_tier: 'heads' | 'mid' | 'peers';
  score: number;
  reasons: string[];
}

export interface DiscoverResult {
  keywords: string[];
  scanned_results: number;
  /** 命中后被过滤的候选数（噪声 / 不活跃 / 已订阅）。 */
  filtered_out: number;
  recommendations: CreatorRecommendation[];
}

export interface DiscoverOptions {
  keywords: string[];
  category: string;
  aiContent: boolean;
  excludeMids: ReadonlySet<string>;
  /** 返回推荐条数上限。 */
  limit: number;
  /** 粉丝数查询预算（按初步中位播放取 top N 查，控制请求数）。 */
  followerLookups: number;
  /** 噪声下限：中位播放低于此值丢弃。 */
  minMedianPlay?: number;
  nowMs: number;
}

const DAY_MS = 24 * 3600_000;

/** 发现执行（幂等、纯读）。搜索失败会向上抛（-352 等），由工具层转成指引。 */
export async function discoverCreators(
  client: BilibiliClient,
  opts: DiscoverOptions,
): Promise<DiscoverResult> {
  const minMedianPlay = opts.minMedianPlay ?? 300;
  const keywords = opts.keywords
    .slice(0, 3)
    .map((k) => k.trim())
    .filter((k) => k !== '');
  if (keywords.length === 0) {
    return { keywords, scanned_results: 0, filtered_out: 0, recommendations: [] };
  }

  interface Acc {
    name: string;
    videos: Array<{ title: string; play: number; pubdateMs: number }>;
    matchedKeywords: Set<string>;
  }
  const byMid = new Map<string, Acc>();
  let scanned = 0;

  for (const kw of keywords) {
    const items = await client.fetchSearchVideo(kw, 1);
    scanned += items.length;
    for (const v of items) {
      // 无效行（pubdate=0）已过滤；这里再挡 play 缺失
      if (typeof v.play !== 'number' || v.play < 0) continue;
      const mid = String(v.mid);
      if (opts.excludeMids.has(mid)) continue;
      const acc = byMid.get(mid) ?? {
        name: v.author,
        videos: [],
        matchedKeywords: new Set<string>(),
      };
      acc.videos.push({
        title: stripHighlightTags(v.title).trim(),
        play: v.play,
        pubdateMs: v.pubdate * 1000,
      });
      acc.matchedKeywords.add(kw);
      byMid.set(mid, acc);
    }
  }

  if (byMid.size === 0) {
    return { keywords, scanned_results: scanned, filtered_out: 0, recommendations: [] };
  }

  // 初步排序：按命中视频中位数播放降序 → 粉丝查询只打 top N
  const preliminary = [...byMid.entries()].map(([mid, acc]) => ({
    mid,
    acc,
    prelimMedian: median(acc.videos.map((v) => v.play)),
  }));
  preliminary.sort((a, b) => b.prelimMedian - a.prelimMedian);
  const lookupSet = new Set(preliminary.slice(0, opts.followerLookups).map((p) => p.mid));

  const now = opts.nowMs;
  const recommendations: CreatorRecommendation[] = [];
  let filteredOut = 0;

  for (const { mid, acc, prelimMedian } of preliminary) {
    const lastPubMs = acc.videos.reduce((m, v) => Math.max(m, v.pubdateMs), 0);
    const lastPublishedAt = lastPubMs > 0 ? new Date(lastPubMs).toISOString() : null;
    // 不活跃：最近命中视频 > 90 天 → 无跟踪价值
    if (lastPubMs > 0 && now - lastPubMs > 90 * DAY_MS) {
      filteredOut += 1;
      continue;
    }
    // 噪声：中位播放过低
    if (prelimMedian < minMedianPlay) {
      filteredOut += 1;
      continue;
    }
    const fans = lookupSet.has(mid) ? await client.fetchFollowerStat(mid) : null;
    const recent30d = acc.videos.filter((v) => now - v.pubdateMs <= 30 * DAY_MS).length;

    // 分层建议
    let suggestedTier: 'heads' | 'mid' | 'peers';
    if (opts.aiContent) {
      suggestedTier = 'peers';
    } else if (fans !== null && fans >= 1_000_000) {
      suggestedTier = 'heads';
    } else {
      suggestedTier = 'mid';
    }

    // 得分（透明可解释）
    const activityFactor = recent30d > 0 ? 1.2 : now - lastPubMs > 60 * DAY_MS ? 0.5 : 0.8;
    const keywordFactor = acc.matchedKeywords.size >= 2 ? 1.15 : 1;
    const score =
      Math.round(Math.log10(prelimMedian + 10) * activityFactor * keywordFactor * 100) / 100;

    const reasons: string[] = [
      `命中 ${acc.videos.length} 条视频（${[...acc.matchedKeywords].join(' / ')}），中位播放 ${formatCount(prelimMedian)}`,
      fans !== null ? `粉丝 ${formatCount(fans)}` : '粉丝数未获取（预算外的低流量候选）',
      recent30d > 0
        ? `近30天 ${recent30d} 条新作`
        : `最近更新 ${lastPublishedAt?.slice(0, 10) ?? '未知'}（>30天）`,
    ];
    if (suggestedTier === 'heads') reasons.push('粉丝 ≥ 100w，建议作为 heads 头部参照');
    if (suggestedTier === 'peers')
      reasons.push('AI 内容方向，建议作为 peers（AI同行）观察 AI 形态风评与容纳度');
    if (suggestedTier === 'mid' && fans !== null && fans < 100_000)
      reasons.push(`小体量（${formatCount(fans)}粉），归 mid 观察，也可按需归 peers`);

    const sample = acc.videos
      .sort((a, b) => b.play - a.play)
      .slice(0, 2)
      .map((v) => `《${v.title}》 ${formatCount(v.play)}播放`);
    // AI 特征提示（标题级证据，供(peers/小体量)判断参考）
    if (opts.aiContent || acc.videos.some((v) => AI_HINT_RE.test(v.title))) {
      reasons.push('样本标题含 AI/生成内容特征');
    }

    recommendations.push({
      mid,
      name: acc.name,
      fans,
      videos_found: acc.videos.length,
      median_play: prelimMedian,
      recent_videos_30d: recent30d,
      last_published_at: lastPublishedAt,
      sample_titles: sample,
      suggested_tier: suggestedTier,
      score,
      reasons,
    });
    if (recommendations.length >= opts.limit + 5) break; // 多取一点余量，最终再裁
  }

  recommendations.sort((a, b) => b.score - a.score);
  return {
    keywords,
    scanned_results: scanned,
    filtered_out: filteredOut,
    recommendations: recommendations.slice(0, opts.limit),
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}
