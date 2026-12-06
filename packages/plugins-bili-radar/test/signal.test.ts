// 信号计算测试 — 倍数口径 / 阈值 / 基线窗口（纯函数：无 IO、时钟显式注入）

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BURST_OPTIONS,
  evaluateBurst,
  formatCount,
  growthSummary,
  scanBursts,
} from '../src/signal.ts';
import type { AgeAnchor, Content, Creator, MetricSample } from '../src/types.ts';

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

function creator(mid: string): Creator {
  return {
    mid,
    name: `UP${mid}`,
    category: 'history',
    tier: 'mid',
    addedAt: '2026-11-01T00:00:00Z',
    lastDiscoverAt: null,
  };
}

function content(bvid: string, mid: string, publishedAt: string): Content {
  return {
    bvid,
    aid: bvid,
    creatorMid: mid,
    title: `t-${bvid}`,
    description: '',
    url: `https://www.bilibili.com/video/${bvid}`,
    publishedAt,
    firstSeenAt: publishedAt,
    durationSec: 60,
  };
}

function sample(bvid: string, anchor: AgeAnchor, views: number, older = true): MetricSample {
  return {
    bvid,
    sampledAt: older ? '2026-01-01T00:00:00Z' : '2026-06-01T00:00:00Z',
    ageHours: anchor,
    anchor,
    views,
    likes: 0,
    coins: 0,
    shares: 0,
    replies: 0,
    favorites: 0,
    danmakus: 0,
  };
}

describe('evaluateBurst — 倍数口径', () => {
  it('同档基线中位数 × 阈值以上 → 信号；倍数按中位数', () => {
    // UP 主「1」：历史 4 条在 24h 档 {10万,20万,30万,40万} → 中位 25万
    // 新内容 x 在 24h 档 80 万 → multiple=3.2 → 爆
    const c = creator('1');
    const baseline = ['a', 'b', 'c', 'd'].map((bvid, i) => ({
      content: content(bvid, '1', `2026-11-${10 + i}T00:00:00Z`),
      samples: [sample(bvid, 24, [100_000, 200_000, 300_000, 400_000][i]!)],
    }));
    const newContent = content('x', '1', '2026-11-30T12:00:00Z');
    const hit = evaluateBurst({
      creator: c,
      content: newContent,
      samples: [sample('x', 6, 500_000), sample('x', 24, 800_000)],
      nowMs: NOW,
      baselineContents: baseline,
    });
    expect(hit).not.toBeNull();
    expect(hit?.signal.multiple).toBe(3.2);
    expect(hit?.signal.anchor).toBe(24);
    expect(hit?.signal.views).toBe(800_000);
    expect(hit?.signal.baselineViews).toBe(250_000);
    expect(hit?.baselineSampleCount).toBe(4);
  });

  it('未过阈值 → null；基线样本不足 → null', () => {
    const c = creator('1');
    const baseline = ['a', 'b'].map((bvid, i) => ({
      content: content(bvid, '1', '2026-11-10T00:00:00Z'),
      samples: [sample(bvid, 24, 100_000 + i * 10_000)],
    }));
    const newContent = content('y', '1', '2026-11-30T12:00:00Z');
    // 只有 2 条基线（< minBaselineContents=3）→ null
    expect(
      evaluateBurst({
        creator: c,
        content: newContent,
        samples: [sample('y', 24, 1_000_000)],
        nowMs: NOW,
        baselineContents: baseline,
      }),
    ).toBeNull();

    // 阈值未过（multiple=1.5）→ null
    const baseline3 = ['a', 'b', 'c'].map((bvid) => ({
      content: content(bvid, '1', '2026-11-10T00:00:00Z'),
      samples: [sample(bvid, 24, 100_000)],
    }));
    expect(
      evaluateBurst({
        creator: c,
        content: newContent,
        samples: [sample('z', 24, 150_000)],
        nowMs: NOW,
        baselineContents: baseline3,
      }),
    ).toBeNull();
  });

  it('观测点取已达到的最高档（不用更低档的虚高倍数）', () => {
    const c = creator('1');
    const baseline = ['a', 'b', 'c'].map((bvid, i) => ({
      content: content(bvid, '1', '2026-11-10T00:00:00Z'),
      samples: [sample(bvid, 2, 20_000), sample(bvid, 24, 400_000 - i * 10_000)],
    }));
    const hit = evaluateBurst({
      creator: c,
      content: content('x', '1', '2026-11-30T12:00:00Z'),
      samples: [sample('x', 2, 100_000), sample('x', 24, 1_000_000)], // 24h=100万，基线中位 39万 → 2.56 <3 不爆
      nowMs: NOW,
      baselineContents: baseline,
    });
    expect(hit).toBeNull();
  });

  it('头部 UP 高基线抑制误报：绝对量高但倍数低 → 不爆', () => {
    const head: Creator = { ...creator('9'), tier: 'heads' };
    const baseline = ['a', 'b', 'c'].map((bvid) => ({
      content: content(bvid, '9', '2026-11-10T00:00:00Z'),
      samples: [sample(bvid, 24, 5_000_000)],
    }));
    const hit = evaluateBurst({
      creator: head,
      content: content('new', '9', '2026-11-30T12:00:00Z'),
      samples: [sample('new', 24, 8_000_000)], // 800万 vs 基线 500万 → 1.6x
      nowMs: NOW,
      baselineContents: baseline,
    });
    expect(hit).toBeNull();
  });
});

describe('scanBursts — 全库窗口', () => {
  it('窗口外/垂类过滤/退订博主跳过；按倍数降序', () => {
    const c1 = creator('1');
    const c2: Creator = { ...creator('2'), category: 'zhiguai' };
    // 「3」号博主不进 creators（模拟退订场景「contents 有历史、订阅已撤」→ 跳过）
    const contents = new Map<string, Content>();
    const samplesOf = new Map<string, MetricSample[]>();

    const add = (bvid: string, mid: string, publishedAt: string, views24: number | null) => {
      const ct = content(bvid, mid, publishedAt);
      contents.set(bvid, ct);
      if (views24 !== null) samplesOf.set(bvid, [sample(bvid, 24, views24)]);
    };
    // c1：基线 10 万×3，新条 40 万（4x，窗口内）
    add('a', '1', '2026-11-25T12:00:00Z', 100_000);
    add('b', '1', '2026-11-26T12:00:00Z', 100_000);
    add('cc', '1', '2026-11-27T12:00:00Z', 100_000);
    add('hot1', '1', '2026-11-30T05:00:00Z', 400_000);
    // c2（zhiguai）：基线 5 万，新条 25 万（5x，更高倍数）
    add('p', '2', '2026-11-25T12:00:00Z', 50_000);
    add('q', '2', '2026-11-26T12:00:00Z', 50_000);
    add('r', '2', '2026-11-27T12:00:00Z', 50_000);
    add('hot2', '2', '2026-11-30T08:00:00Z', 250_000);
    // c1 的一条窗口外爆款（10 天前）
    add('old', '1', '2026-11-20T12:00:00Z', 1_000_000);
    // c3（未订阅成功场景：contents 里有但 creators 没样本）→ 跳过
    add('zzz', '3', '2026-11-30T09:00:00Z', 999_999);

    const hits = scanBursts({
      creators: [c1, c2],
      allContents: contents,
      samplesOf: (bvid) => samplesOf.get(bvid) ?? [],
      nowMs: NOW,
      windowHours: 72,
      options: DEFAULT_BURST_OPTIONS,
    });
    expect(hits.length).toBe(2);
    expect(hits[0]?.signal.bvid).toBe('hot2'); // 5x > 4x
    expect(hits[1]?.signal.bvid).toBe('hot1');
    expect(hits.find((h) => h.signal.bvid === 'old')).toBeUndefined(); // 窗口外
    expect(hits.find((h) => h.signal.bvid === 'zzz')).toBeUndefined(); // 无基线样本

    // 垂类过滤
    const onlyZhiguai = scanBursts({
      creators: [c1, c2],
      allContents: contents,
      samplesOf: (bvid) => samplesOf.get(bvid) ?? [],
      nowMs: NOW,
      windowHours: 72,
      options: DEFAULT_BURST_OPTIONS,
      categoryFilter: 'zhiguai',
    });
    expect(onlyZhiguai.length).toBe(1);
    expect(onlyZhiguai[0]?.signal.bvid).toBe('hot2');
  });
});

describe('展示辅助', () => {
  it('growthSummary / formatCount', () => {
    expect(growthSummary([sample('x', 2, 100), sample('x', 6, 500)])).toBe('2h:100 → 6h:500');
    expect(growthSummary([])).toBe('no samples');
    expect(formatCount(123_456)).toBe('12.3万');
    expect(formatCount(1_2345_6789)).toBe('1.2亿');
    expect(formatCount(900)).toBe('900');
  });
});
