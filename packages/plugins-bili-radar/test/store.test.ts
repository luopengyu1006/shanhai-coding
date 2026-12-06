// 存储层测试 — round-trip / 损坏行容忍 / 回访计划 / 2-gram 检索

import { describe, expect, it } from 'vitest';
import { ageHoursBetween, anchorOf, BiliRadarStore, type StoreFs } from '../src/store.ts';
import type { AgeAnchor, Content, Creator, MetricSample } from '../src/types.ts';

function memFs(): StoreFs & { dump(): Map<string, string> } {
  const files = new Map<string, string>();
  return {
    dump: () => files,
    exists: (p) => files.has(p),
    readTextFile: (p) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT: ${p}`);
      return v;
    },
    writeTextFile: (p, c) => files.set(p, c),
    appendFile: (p, l) => files.set(p, (files.get(p) ?? '') + l),
    mkdirs: () => {},
  };
}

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

function content(bvid: string, mid: string, publishedAt: string, title = `t-${bvid}`): Content {
  return {
    bvid,
    aid: bvid,
    creatorMid: mid,
    title,
    description: '',
    url: `https://www.bilibili.com/video/${bvid}`,
    publishedAt,
    firstSeenAt: publishedAt,
    durationSec: 60,
  };
}

function sample(bvid: string, anchor: AgeAnchor, views: number): MetricSample {
  return {
    bvid,
    sampledAt: `2026-12-01T0${anchor}:00:00Z`,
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

describe('anchorOf / ageHoursBetween', () => {
  it('档位覆盖：0.5h→null、2h→2、23h→6、72h+→72', () => {
    expect(anchorOf(0.5)).toBeNull();
    expect(anchorOf(1.9)).toBeNull();
    expect(anchorOf(2)).toBe(2);
    expect(anchorOf(23)).toBe(6);
    expect(anchorOf(70)).toBe(48);
    expect(anchorOf(100)).toBe(72);
  });
  it('ageHoursBetween 计算小时差', () => {
    expect(ageHoursBetween('2026-12-01T00:00:00Z', Date.UTC(2026, 11, 1, 6, 0, 0))).toBeCloseTo(
      6,
      5,
    );
  });
});

describe('BiliRadarStore round-trip', () => {
  it('creators/contents/samples/signals 写后重读一致（含 upsert 全量覆盖语义）', () => {
    const fs = memFs();
    const store = new BiliRadarStore('/data', fs);
    store.load();

    store.upsertCreator(creator('1'));
    store.upsertCreator(creator('2'));
    expect(store.addContent(content('BV1', '1', '2026-11-28T00:00:00Z'))).toBe(true);
    expect(store.addContent(content('BV1', '1', '2026-11-28T00:00:00Z'))).toBe(false); // 幂等
    store.addContent(content('BV2', '2', '2026-11-29T00:00:00Z', '三国志怪谈：白蛇传'));
    store.addSample(sample('BV1', 2, 100));
    store.addSample(sample('BV1', 6, 300));
    store.addSample(sample('BV1', 6, 400)); // 同档重采 → 覆盖

    // 模拟重启
    const store2 = new BiliRadarStore('/data', fs);
    store2.load();
    expect(store2.listCreators().map((c) => c.mid)).toEqual(['1', '2']);
    expect(store2.contentCount()).toBe(2);
    expect(store2.samplesOf('BV1')).toHaveLength(2); // 2h + 6h（重采覆盖后仍 2 条）
    expect(store2.samplesOf('BV1').at(-1)?.views).toBe(400);

    // signals round-trip
    store2.appendSignal({
      bvid: 'BV1',
      creatorMid: '1',
      creatorName: 'UP1',
      category: 'history',
      tier: 'mid',
      title: 't-BV1',
      url: 'https://www.bilibili.com/video/BV1',
      publishedAt: '2026-11-28T00:00:00Z',
      computedAt: '2026-12-01T00:00:00Z',
      anchor: 6,
      views: 400,
      baselineViews: 100,
      multiple: 4,
    });
    const store3 = new BiliRadarStore('/data', fs);
    store3.load();
    expect(store3.listSignals(null)).toHaveLength(1);
  });

  it('损坏行被忽略且不致命', () => {
    const fs = memFs();
    fs.writeTextFile('/data/creators.json', 'not json');
    fs.appendFile('/data/contents.jsonl', '{"bvid":"BV1"}\nBROKEN\n{"bvid":"BV2"}\n');
    fs.appendFile('/data/samples.jsonl', '{"bvid":"BV1"}\n');
    const store = new BiliRadarStore('/data', fs);
    store.load();
    // BV1（无 title，形状防御兜底为空串）与 BV2 两行存活；BROKEN 丢弃
    expect(store.contentCount()).toBe(2);
    expect(store.listCreators()).toEqual([]);
    // samples 的 {"bvid":"BV1"} 缺 anchor/sampledAt → 形状防御丢弃
    expect(store.samplesOf('BV1')).toHaveLength(0);
  });
});

describe('revisitableContents — 回访计划', () => {
  it('缺档才回访；超停采线（78h）不再出现；按到期排序', () => {
    const fs = memFs();
    const store = new BiliRadarStore('/data', fs);
    store.load();
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);

    // A：30h 前 → 档 2/6/24 应有；全缺 → 回访
    store.addContent(content('A', '1', new Date(now - 30 * 3600_000).toISOString()));
    // B：30h 前，24h 档已采样，6/2 缺 → 仍回访（但由 missing 覆盖判断）
    store.addContent(content('B', '1', new Date(now - 30 * 3600_000).toISOString()));
    store.addSample(sample('B', 24, 500));
    // C：100h 前 → 超停采线 → 不回访
    store.addContent(content('C', '1', new Date(now - 100 * 3600_000).toISOString()));
    // D：1h 前 → 没有任何档打开 → 不回访
    store.addContent(content('D', '1', new Date(now - 1 * 3600_000).toISOString()));

    const plan = store.revisitableContents(new Date(now), 100);
    const ids = plan.map((p) => p.content.bvid);
    expect(ids).toContain('A');
    expect(ids).toContain('B');
    expect(ids).not.toContain('C');
    expect(ids).not.toContain('D');
    const planA = plan.find((p) => p.content.bvid === 'A');
    expect(planA?.missingAnchors).toEqual([2, 6, 24]);
    const planB = plan.find((p) => p.content.bvid === 'B');
    expect(planB?.missingAnchors).toEqual([2, 6]);

    // cap 截断
    expect(store.revisitableContents(new Date(now), 1)).toHaveLength(1);
  });
});

describe('searchContents — 2-gram 中文检索', () => {
  it('中文关键词命中标题；短查询需子串确认', () => {
    const fs = memFs();
    const store = new BiliRadarStore('/data', fs);
    store.load();
    store.addContent(content('BV1', '1', '2026-11-28T00:00:00Z', '三国志怪谈：白蛇传'));
    store.addContent(content('BV2', '1', '2026-11-29T00:00:00Z', '赤壁之战的真相'));
    store.addContent(content('BV3', '1', '2026-11-30T00:00:00Z', '白蛇缘起全解析'));
    store.addSample(sample('BV2', 24, 1000));

    expect(store.searchContents('白蛇', 10).map((h) => h.content.bvid)).toEqual(['BV3', 'BV1']);
    expect(store.searchContents('赤壁', 10).map((h) => h.content.bvid)).toEqual(['BV2']);
    expect(store.searchContents('赤壁之战', 10)).toHaveLength(1);
    // 无子串但 gram 散命中：长查询不需要子串确认（gram 覆盖足够精确）
    expect(store.searchContents('不存在的词组', 10)).toHaveLength(0);
    // limit
    expect(store.searchContents('白蛇', 1)).toHaveLength(1);
  });

  it('检索结果带样本曲线', () => {
    const fs = memFs();
    const store = new BiliRadarStore('/data', fs);
    store.load();
    store.addContent(content('BV2', '1', '2026-11-29T00:00:00Z', '赤壁之战的真相'));
    store.addSample(sample('BV2', 2, 100));
    const hits = store.searchContents('赤壁', 10);
    expect(hits[0]?.samples).toHaveLength(1);
  });
});
