// runtime + 工具集成测试 — 同步循环（mock B站）、信号落库、工具面
//
//   关键场景：发现→初始样本→回访补档→信号去重；预算收口；并发合流。

import type { PluginHost, ToolManifest } from '@shanhai/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/bilibili.ts';
import { type BiliRadarRuntime, createBiliRadarRuntime } from '../src/runtime.ts';
import type { StoreFs } from '../src/store.ts';
import { registerBiliRadarTools } from '../src/tools.ts';

function memFs(): StoreFs {
  const files = new Map<string, string>();
  return {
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

let nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
const advance = (h: number) => {
  nowMs += h * 3600_000;
};

interface Route {
  /** 匹配 URL 前缀。 */
  match: string;
  respond: (url: URL) => { status: number; body: unknown };
}

function makeFetch(routes: Route[], log: string[] = []): FetchLike {
  return async (url: string) => {
    log.push(url);
    const u = new URL(url);
    for (const r of routes) {
      if (u.toString().startsWith(r.match) || u.pathname.startsWith(r.match)) {
        const res = r.respond(u);
        return {
          status: res.status,
          json: async () => res.body,
        };
      }
    }
    return { status: 404, json: async () => ({ code: -404, message: 'not found' }) };
  };
}

const OK = (data: unknown) => ({ status: 200, body: { code: 0, message: '0', data } });

function biliRoutes(args: {
  vlist: Array<{ bvid: string; created: number; play: number }>;
  stats: Record<string, { view: number; like?: number; pubdate: number }>;
}): Route[] {
  return [
    {
      match: 'https://api.bilibili.com/x/frontend/finger/spi',
      respond: () => OK({ b_3: 'fake-buvid3' }),
    },
    {
      match: 'https://api.bilibili.com/x/web-interface/nav',
      respond: () =>
        OK({
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf86b70ac31.png',
          },
        }),
    },
    {
      match: 'https://api.bilibili.com/x/space/wbi/arc/search',
      respond: () =>
        OK({
          list: {
            vlist: args.vlist.map((v) => ({
              bvid: v.bvid,
              aid: 1,
              title: `title-${v.bvid}`,
              description: '',
              created: v.created,
              length: '10:00',
              play: v.play,
              video_review: 0,
            })),
          },
        }),
    },
    {
      match: 'https://api.bilibili.com/x/web-interface/view',
      respond: (u) => {
        const bvid = u.searchParams.get('bvid') ?? '';
        const s = args.stats[bvid];
        if (!s) return { status: 200, body: { code: -404, message: 'not found' } };
        return OK({
          bvid,
          aid: 1,
          title: `title-${bvid}`,
          pubdate: s.pubdate,
          duration: 600,
          stat: {
            view: s.view,
            like: s.like ?? 0,
            coin: 0,
            share: 0,
            reply: 0,
            favorite: 0,
            danmaku: 0,
          },
        });
      },
    },
  ];
}

function noSleep(): Promise<void> {
  return Promise.resolve();
}

function makeRuntime(routes: Route[], log?: string[]) {
  return createBiliRadarRuntime({
    rootDir: '/data',
    storeFs: memFs(),
    config: {
      dataDir: '/data-root',
      seedCreators: [
        { mid: '1', name: 'UP1', category: 'history', tier: 'mid' },
        { mid: '2', name: 'UP2', category: 'history', tier: 'mid' },
      ],
      burstMultipleThreshold: 3,
      baselineWindow: 10,
      requestBudget: 100,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    clientOptions: { fetch: makeFetch(routes, log), sleep: noSleep, now: () => nowMs, pacingMs: 0 },
    now: () => nowMs,
  });
}

let runtime: BiliRadarRuntime;

/** startSync+runSync 组合（拿到执行权并执行一轮）。 */
async function syncNow(rt: BiliRadarRuntime) {
  expect(rt.startSync()).toBe(true);
  return rt.runSync();
}

beforeEach(() => {
  nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
});

describe('同步引擎', () => {
  it('发现 + 初始样本 + 回访补档 + 信号落库 + 去重', async () => {
    // 信号口径验证（同档基线）：
    //   UP1 存量 3 条老投稿（240h 前）→ arc/search 现行播放 10 万 → 72h 档初样（基线根基）
    //   新投稿 hot1（80h 前）→ 初样 72 档 40 万 → 40万/10万 = 4x ≥ 3 → 爆款信号
    //   同步后回访链路：hot1 缺 2/6/24/48 档 → view 接口补充（mock 返回 40 万）
    const oldVlist = ['o1', 'o2', 'o3'].map((bvid, i) => ({
      bvid,
      created: Math.floor((nowMs - (240 - i) * 3600_000) / 1000),
      play: 100_000,
    }));
    const fresh = {
      bvid: 'hot1',
      created: Math.floor((nowMs - 75 * 3600_000) / 1000), // 75h 前：72 档已开且在 78h 停采线内
      play: 400_000,
    };
    runtime = makeRuntime(
      biliRoutes({
        vlist: [...oldVlist, fresh],
        stats: {
          hot1: { view: 400_000, like: 2000, pubdate: fresh.created }, // 回访现行值与初样同值（80h 后基本稳定）
        },
      }),
    );
    const stat = await syncNow(runtime);
    expect(stat.creatorsScanned).toBe(2);
    expect(stat.contentsDiscovered).toBe(4);
    // 初样：老条现行播放 10 万 → 72 档（age 240h → anchorOf=72）；hot1 初样 72 档 40 万
    const samplesO1 = runtime.store.samplesOf('o1');
    expect(samplesO1.some((s) => s.anchor === 72 && s.views === 100_000)).toBe(true);
    // 回访：老条超 78h 停采线不回访；hot1 缺 2/6/24/48 档 → view 补样（anchor 72 已被初样占，不覆盖）
    const samplesHot1 = runtime.store.samplesOf('hot1');
    expect(samplesHot1.some((s) => s.anchor === 72 && s.views === 400_000)).toBe(true);
    // 信号：基线 = o1..o3 的 72 档中位 10 万 → hot1 72 档 40 万 = 4x
    const signals = runtime.store.listSignals(null);
    expect(signals.length).toBeGreaterThanOrEqual(1);
    expect(signals[0]?.bvid).toBe('hot1');
    expect(signals[0]?.multiple).toBe(4);

    // 再跑一轮：无新投稿，信号不重复 append（同 bvid+anchor，multiple 无显著变化）
    const stat2 = await syncNow(runtime);
    expect(stat2.contentsDiscovered).toBe(0);
    const after = runtime.store.listSignals(null);
    expect(after.filter((s) => s.bvid === 'hot1')).toHaveLength(1);
  });

  it('startSync CAS：在途时 tick 直接跳过', async () => {
    runtime = makeRuntime(biliRoutes({ vlist: [], stats: {} }));
    expect(runtime.startSync()).toBe(true);
    expect(runtime.startSync()).toBe(false); // 在途
    await runtime.runSync();
    expect(runtime.startSync()).toBe(true); // 完成后可再次拿锁
  });

  it('频控（-352）失败计入 failures 且连续两次终止本轮（throttled）', async () => {
    let calls = 0;
    const routes: Route[] = [
      {
        match: 'https://api.bilibili.com/x/frontend/finger/spi',
        respond: () => OK({ b_3: 'x' }),
      },
      {
        match: 'https://api.bilibili.com/x/web-interface/nav',
        respond: () =>
          OK({
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf86b70ac31.png',
            },
          }),
      },
      {
        match: 'https://api.bilibili.com/x/space/wbi/arc/search',
        respond: () => {
          calls += 1;
          return { status: 200, body: { code: -352, message: '风控校验失败' } };
        },
      },
    ];
    runtime = createBiliRadarRuntime({
      rootDir: '/data',
      storeFs: memFs(),
      config: {
        dataDir: '/data-root',
        // 两个种子博主：连续两次风控 → 本轮硬收口（不硬顶着冷却期继续打）
        seedCreators: [
          { mid: '1', name: 'UP1', category: 'history', tier: 'mid' },
          { mid: '2', name: 'UP2', category: 'history', tier: 'mid' },
        ],
        requestBudget: 100,
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      clientOptions: { fetch: makeFetch(routes), sleep: noSleep, now: () => nowMs, pacingMs: 0 },
      now: () => nowMs,
    });
    const stat = await syncNow(runtime);
    expect(stat.creatorsScanned).toBe(0);
    expect(stat.throttled).toBe(true);
    expect(stat.failures.length).toBe(2);
    expect(calls).toBe(2);
  });
});

describe('工具面', () => {
  it('注册 6 个工具 + execute 端到端（scan/search/creator_add/sync 快速路径）', async () => {
    // 72 档口径：老条现行播放 10 万（基线根基），hot1 75h 前现行 50 万 → 5x
    runtime = makeRuntime(
      biliRoutes({
        vlist: [
          { bvid: 'o1', created: Math.floor((nowMs - 240 * 3600_000) / 1000), play: 100_000 },
          { bvid: 'o2', created: Math.floor((nowMs - 240 * 3600_000) / 1000), play: 100_000 },
          { bvid: 'o3', created: Math.floor((nowMs - 240 * 3600_000) / 1000), play: 100_000 },
          { bvid: 'hot1', created: Math.floor((nowMs - 75 * 3600_000) / 1000), play: 500_000 },
        ],
        stats: {
          hot1: { view: 500_000, pubdate: Math.floor((nowMs - 75 * 3600_000) / 1000) },
        },
      }),
    );
    await syncNow(runtime);
    advance(2); // 时间推进不影响已有信号

    const registered: Array<
      ToolManifest & { origin: 'plugin'; execute: (i: unknown, c: unknown) => Promise<unknown> }
    > = [];
    const host: Pick<PluginHost, 'registerTool'> = {
      registerTool: (tool) => {
        registered.push(tool as never);
      },
    };
    registerBiliRadarTools(host as never, runtime);
    expect(registered.map((t) => t.name)).toEqual([
      'bili_creator_add',
      'bili_sync',
      'bili_trending_scan',
      'bili_content_search',
      'bili_creator_discover',
      'bili_creator_list',
    ]);
    const byName = (n: string) => registered.find((t) => t.name === n)!;

    // trending scan
    const scan = (await byName('bili_trending_scan').execute({ hours: 96 }, {})) as {
      ok: boolean;
      value: {
        candidates: Array<{ bvid: string; multiple: number; category: string }>;
        windowHours: number;
      };
    };
    expect(scan.ok).toBe(true);
    expect(scan.value.candidates[0]?.bvid).toBe('hot1');
    expect(scan.value.candidates[0]?.multiple).toBe(5); // 50万 / 10万

    // 预算受限的 sync（无 wait 后台路径）
    const sync = (await byName('bili_sync').execute({}, {})) as {
      ok: boolean;
      value: { started: boolean };
    };
    expect(sync.ok).toBe(true);
    expect(sync.value.started).toBe(true); // 无在途 sync → 后台启动
    // 等待后台完成（无真的 await 钩子——直接轮询 syncing）
    for (let i = 0; i < 100 && runtime.isSyncing(); i += 1) {
      await noSleep();
    }

    // creator add：错误输入
    const bad = (await byName('bili_creator_add').execute(
      { mid: 'abc', name: 'x', category: 'h', tier: 'mid' },
      {},
    )) as {
      ok: boolean;
    };
    expect(bad.ok).toBe(false);
    const good = (await byName('bili_creator_add').execute(
      { mid: '998877', name: '新UP', category: 'zhiguai', tier: 'peers' },
      {},
    )) as { ok: boolean; value: { added: boolean; totalCreators: number } };
    expect(good.ok).toBe(true);
    expect(good.value.added).toBe(true);
    expect(good.value.totalCreators).toBe(3);

    // search
    const search = (await byName('bili_content_search').execute(
      { query: 'title-hot', limit: 5 },
      {},
    )) as {
      ok: boolean;
      value: { hits: Array<{ bvid: string; views_latest: number }>; total: number };
    };
    expect(search.ok).toBe(true);
    expect(search.value.hits[0]?.bvid).toBe('hot1');
    expect(search.value.hits[0]?.views_latest).toBeGreaterThan(0);
  });

  it('bili_creator_list：订阅视图 + 最近信号时间', async () => {
    runtime = makeRuntime(
      biliRoutes({
        vlist: [
          // UP1 的基线（72 档初样 10 万）+ 爆款 hot1 → 产生信号归属 UP1
          { bvid: 'o1', created: Math.floor((nowMs - 240 * 3600_000) / 1000), play: 100_000 },
          { bvid: 'o2', created: Math.floor((nowMs - 240 * 3600_000) / 1000), play: 100_000 },
          { bvid: 'o3', created: Math.floor((nowMs - 240 * 3600_000) / 1000), play: 100_000 },
          { bvid: 'hot1', created: Math.floor((nowMs - 75 * 3600_000) / 1000), play: 500_000 },
        ],
        stats: {},
      }),
    );
    await syncNow(runtime);
    const registered: Array<{
      name: string;
      execute: (i: unknown, c: unknown) => Promise<unknown>;
    }> = [];
    const host: Pick<PluginHost, 'registerTool'> = {
      registerTool: (tool) => {
        registered.push(tool as never);
      },
    };
    registerBiliRadarTools(host as never, runtime);
    const list = (await registered
      .find((t) => t.name === 'bili_creator_list')!
      .execute({}, {})) as {
      ok: boolean;
      value: {
        creators: Array<{
          mid: string;
          name: string;
          contents: number;
          last_signal_at: string | null;
        }>;
        total: number;
        last_sync_at: string | null;
      };
    };
    expect(list.ok).toBe(true);
    expect(list.value.total).toBe(2);
    const first = list.value.creators[0]!;
    expect(first.mid).toBe('1');
    expect(first.contents).toBeGreaterThanOrEqual(1);
    expect(first.last_signal_at).not.toBeNull(); // syncNow 产生了 hot1 信号
    expect(list.value.last_sync_at).not.toBeNull();
  });

  it('bili_creator_discover：临时关键词发现（排除已订阅）+ 方向解析错误', async () => {
    // 搜索路由 + 粉丝路由（makeRuntime 的 biliRoutes 不含搜索，需自行构造）
    const routes = biliRoutes({
      vlist: [{ bvid: 'old', created: Math.floor((nowMs - 240 * 3600_000) / 1000), play: 50_000 }],
      stats: {},
    });
    routes.push({
      match: 'https://api.bilibili.com/x/web-interface/wbi/search/type',
      respond: () =>
        OK({
          result: [
            {
              mid: 201,
              author: '发现A',
              bvid: 'BV1x',
              title: '<em>志怪</em>故事会',
              play: 300_000,
              pubdate: Math.floor((nowMs - 3 * 3600_000) / 1000),
            },
            {
              mid: 202,
              author: '发现B',
              bvid: 'BV1y',
              title: '民间志怪',
              play: 12_000,
              pubdate: Math.floor((nowMs - 40 * 3600_000) / 1000),
            },
            // 种子博主 mid=1 已订阅 → 排除
            {
              mid: 1,
              author: 'UP1',
              bvid: 'BV1z',
              title: '志怪也讲',
              play: 200_000,
              pubdate: Math.floor((nowMs - 5 * 3600_000) / 1000),
            },
          ],
        }),
    });
    routes.push({
      match: 'https://api.bilibili.com/x/relation/stat',
      respond: (u) => {
        const vmid = u.searchParams.get('vmid') ?? '';
        const fans: Record<string, number> = { '201': 2_500_000, '202': 40_000 };
        return OK({ follower: fans[vmid] ?? 0 });
      },
    });
    runtime = createBiliRadarRuntime({
      rootDir: '/data',
      storeFs: memFs(),
      config: {
        dataDir: '/data-root',
        seedCreators: [{ mid: '1', name: 'UP1', category: 'history', tier: 'mid' }],
        directions: [{ name: 'zhiguai', keywords: ['志怪'], category: 'zhiguai' }],
        requestBudget: 100,
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      clientOptions: { fetch: makeFetch(routes), sleep: noSleep, now: () => nowMs, pacingMs: 0 },
      now: () => nowMs,
    });

    const registered: Array<{
      name: string;
      execute: (i: unknown, c: unknown) => Promise<unknown>;
    }> = [];
    const host: Pick<PluginHost, 'registerTool'> = {
      registerTool: (tool) => {
        registered.push(tool as never);
      },
    };
    registerBiliRadarTools(host as never, runtime);
    const discoverTool = registered.find((t) => t.name === 'bili_creator_discover')!;

    // 方向名发现
    const out = (await discoverTool.execute({ direction: 'zhiguai', limit: 5 }, {})) as {
      ok: boolean;
      value: {
        keywords: string[];
        recommendations: Array<{
          mid: string;
          suggested_tier: string;
          reasons: string[];
          sample_titles: string[];
        }>;
      };
    };
    expect(out.ok).toBe(true);
    expect(out.value.keywords).toEqual(['志怪']);
    const mids = out.value.recommendations.map((r) => r.mid);
    expect(mids).toContain('201');
    expect(mids).toContain('202');
    expect(mids).not.toContain('1'); // 已订阅排除
    const r201 = out.value.recommendations.find((r) => r.mid === '201')!;
    expect(r201.suggested_tier).toBe('heads'); // 250w 粉
    expect(r201.sample_titles[0]).not.toContain('<em>');
    expect(r201.sample_titles[0]).toContain('故事会');

    // 未知方向 → ok:false 且提示已配置方向
    const bad = (await discoverTool.execute({ direction: 'nope' }, {})) as {
      ok: boolean;
      error: Error;
    };
    expect(bad.ok).toBe(false);
    expect(bad.error.message).toContain('zhiguai');

    // 既无 direction 也无 keywords → ok:false
    const none = (await discoverTool.execute({}, {})) as { ok: boolean };
    expect(none.ok).toBe(false);
  });

  it('bili_sync 在途时返回合并提示（started=false）', async () => {
    runtime = makeRuntime(biliRoutes({ vlist: [], stats: {} }));
    expect(runtime.startSync()).toBe(true); // 模拟在途
    const registered: Array<{
      name: string;
      execute: (i: unknown, c: unknown) => Promise<unknown>;
    }> = [];
    const host: Pick<PluginHost, 'registerTool'> = {
      registerTool: (tool) => {
        registered.push(tool as never);
      },
    };
    registerBiliRadarTools(host as never, runtime);
    const sync = (await registered
      .find((t) => t.name === 'bili_sync')!
      .execute({ wait: true }, {})) as { ok: boolean; value: { started: boolean } };
    expect(sync.value.started).toBe(false);
    await runtime.runSync(); // 释放
  });
});
