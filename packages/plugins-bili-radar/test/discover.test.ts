// 博主发现引擎测试 — 打分 / 过滤 / 分层 / 排除已订阅（mock 搜索与粉丝接口）

import { describe, expect, it } from 'vitest';
import { BilibiliClient, type FetchLike } from '../src/bilibili.ts';
import { discoverCreators } from '../src/discover.ts';

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

interface SearchItemSpec {
  mid: number;
  author: string;
  bvid: string;
  title: string;
  play: number;
  /** 相对 NOW 的发布偏移（小时）。 */
  pubHoursAgo: number;
}

function makeClient(
  searchItems: SearchItemSpec[],
  followerByMid: Record<string, number>,
): BilibiliClient {
  const fetchLike: FetchLike = async (url: string) => {
    if (url.startsWith('https://www.bilibili.com/')) {
      return { status: 404, json: async () => ({}) };
    }
    if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) {
      return {
        status: 200,
        json: async () => ({
          code: -101,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf86b70ac31.png',
            },
          },
        }),
      };
    }
    if (url.startsWith('https://api.bilibili.com/x/frontend/finger/spi')) {
      return { status: 200, json: async () => ({ code: 0, data: { b_3: 'test-buvid3' } }) };
    }
    if (url.startsWith('https://api.bilibili.com/x/web-interface/wbi/search/type')) {
      const u = new URL(url);
      if (u.searchParams.get('code') === '500') {
        return { status: 200, json: async () => ({ code: -352, message: '风控校验失败' }) };
      }
      return {
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            result: searchItems.map((s) => ({
              mid: s.mid,
              author: s.author,
              bvid: s.bvid,
              title: `<em>${s.title.slice(0, 2)}</em>${s.title.slice(2)}`,
              play: s.play,
              pubdate: Math.floor((NOW - s.pubHoursAgo * 3600_000) / 1000),
            })),
          },
        }),
      };
    }
    if (url.startsWith('https://api.bilibili.com/x/relation/stat')) {
      const u = new URL(url);
      const mid = u.searchParams.get('vmid') ?? '';
      const f = followerByMid[mid];
      if (f === undefined) {
        return { status: 200, json: async () => ({ code: 0, data: { follower: 0 } }) };
      }
      return { status: 200, json: async () => ({ code: 0, data: { follower: f } }) };
    }
    return { status: 404, json: async () => ({ code: -404, message: 'not found' }) };
  };
  return new BilibiliClient({
    fetch: fetchLike,
    sleep: async () => {},
    now: () => NOW,
    pacingMs: 0,
  });
}

const BASE_ITEMS: SearchItemSpec[] = [
  // A：两命中 40w/30w → 中位 35w，粉丝 120w → heads，活跃（5 天前）
  {
    mid: 101,
    author: 'A大历史',
    bvid: 'BV1a',
    title: '三国志人物志',
    play: 400_000,
    pubHoursAgo: 24 * 5,
  },
  {
    mid: 101,
    author: 'A大历史',
    bvid: 'BV1b',
    title: '赤壁之战全解密',
    play: 300_000,
    pubHoursAgo: 24 * 10,
  },
  // B：一命中 9w，粉丝 35w → mid，活跃（2 天前）
  {
    mid: 102,
    author: 'B说史',
    bvid: 'BV1c',
    title: '古代史冷知识',
    play: 90_000,
    pubHoursAgo: 24 * 2,
  },
  // C：不活跃（200 天前）→ 过滤
  {
    mid: 103,
    author: 'C故事',
    bvid: 'BV1d',
    title: '老历史杂谈',
    play: 80_000,
    pubHoursAgo: 24 * 200,
  },
  // D：噪声（中位 100 < 300）→ 过滤
  {
    mid: 104,
    author: 'D新人',
    bvid: 'BV1e',
    title: '历史小白入坑',
    play: 100,
    pubHoursAgo: 24 * 1,
  },
  // E：已订阅（excluded）
  {
    mid: 999,
    author: '已订阅UP',
    bvid: 'BV1f',
    title: '三国演义解读',
    play: 500_000,
    pubHoursAgo: 24 * 3,
  },
];

const BASE_OPTS = {
  keywords: ['三国'],
  category: 'history',
  aiContent: false,
  excludeMids: new Set<string>(['999']),
  limit: 10,
  followerLookups: 10,
  nowMs: NOW,
};

describe('discoverCreators — 打分与过滤', () => {
  it('分组聚合、标签清洗、过滤噪声/不活跃/已订阅、分层建议、按分排序', async () => {
    const client = makeClient(BASE_ITEMS, {
      '101': 1_200_000,
      '102': 350_000,
      '103': 60_000,
      '104': 800,
    });
    const out = await discoverCreators(client, BASE_OPTS);
    expect(out.scanned_results).toBe(6);
    const mids = out.recommendations.map((r) => r.mid);
    expect(mids).toEqual(['101', '102']); // 999 排除、103 不活跃、104 噪声
    expect(out.filtered_out).toBe(2);

    const a = out.recommendations[0]!;
    expect(a.name).toBe('A大历史');
    expect(a.videos_found).toBe(2);
    expect(a.median_play).toBe(350_000);
    expect(a.fans).toBe(1_200_000);
    expect(a.suggested_tier).toBe('heads');
    expect(a.recent_videos_30d).toBe(2);
    expect(a.last_published_at).toBe(new Date(NOW - 24 * 5 * 3600_000).toISOString());
    expect(a.reasons.some((r) => r.includes('粉丝 120.0万'))).toBe(true);

    const b = out.recommendations[1]!;
    expect(b.suggested_tier).toBe('mid');
    expect(b.fans).toBe(350_000);
  });

  it('标题高亮标签被清洗（推荐样本是干净文本）', async () => {
    const client = makeClient(BASE_ITEMS, { '101': 1_200_000, '102': 350_000 });
    const out = await discoverCreators(client, BASE_OPTS);
    for (const r of out.recommendations) {
      for (const s of r.sample_titles) {
        expect(s).not.toMatch(/<[^>]+>/u);
      }
    }
    expect(out.recommendations[0]?.sample_titles[0]).toContain('人物志');
  });

  it('AI 方向 → 建议归 peers 层', async () => {
    const client = makeClient(BASE_ITEMS, { '101': 1_200_000, '102': 350_000 });
    const out = await discoverCreators(client, {
      ...BASE_OPTS,
      aiContent: true,
      category: 'ai-story',
    });
    expect(out.recommendations.every((r) => r.suggested_tier === 'peers')).toBe(true);
    expect(out.recommendations[0]?.reasons.some((r) => r.includes('AI同行'))).toBe(true);
  });

  it('小体量（<10w 粉）在 reasons 中提示小体量归属', async () => {
    const client = makeClient(BASE_ITEMS, { '102': 8_000 });
    const out = await discoverCreators(client, BASE_OPTS);
    const small = out.recommendations.find((r) => r.mid === '102');
    expect(small?.suggested_tier).toBe('mid');
    expect(small?.reasons.some((r) => r.includes('小体量'))).toBe(true);
  });

  it('limit 截断返回条数', async () => {
    const client = makeClient(BASE_ITEMS, { '101': 1_200_000, '102': 350_000 });
    const out = await discoverCreators(client, { ...BASE_OPTS, limit: 1 });
    expect(out.recommendations).toHaveLength(1);
    expect(out.recommendations[0]?.mid).toBe('101'); // 高分在前
  });

  it('空关键词 → 空结果；无匹配 → 空推荐', async () => {
    const client = makeClient([], {});
    const empty = await discoverCreators(client, { ...BASE_OPTS, keywords: ['   '] });
    expect(empty.recommendations).toEqual([]);
    const none = await discoverCreators(client, BASE_OPTS);
    expect(none.scanned_results).toBe(0);
    expect(none.recommendations).toEqual([]);
  });
});
