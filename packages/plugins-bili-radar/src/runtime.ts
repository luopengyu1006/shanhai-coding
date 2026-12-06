// bili-radar 同步引擎 — 发现 / 回访 / 信号 落库与查询面
//
//   依赖方向：tools.ts → runtime.ts → { store, bilibili, signal, types }
//   index.ts（插件入口）装配本模块并挂 timer；本模块不感知 PluginHost（可独立测试）。
//
//   同步节奏（一次 syncOnce）：
//     1) 发现：遍历订阅 UP 主 → arc/search 最新一页 → 新投稿入库（含初始样本）
//     2) 回访：store.revisitableContents 产出缺档清单 → view 接口补样
//     3) 信号：scanBursts 全库计算 → appendSignal（同 bvid+anchor 去重/显著变化才重写）
//   预算耗尽 → 立即收口（throttled=true），绝不硬顶风控。

import {
  BiliBudgetExhausted,
  BilibiliClient,
  type BilibiliClientOptions,
  rawItemToContent,
  rawItemToInitialSample,
  rawStatToSample,
} from './bilibili.ts';
import { type DiscoverResult, discoverCreators as runDiscovery } from './discover.ts';
import { type BurstOptions, growthSummary, scanBursts } from './signal.ts';
import { BiliRadarStore, type StoreFs } from './store.ts';
import {
  type AgeAnchor,
  type BiliCategory,
  type BiliRadarPluginConfig,
  type BurstSignal,
  type Content,
  type Creator,
  type CreatorTier,
  MAX_REVISIT_AGE_HOURS,
  type SyncStat,
} from './types.ts';

export interface AddCreatorArgs {
  mid: string;
  name: string;
  category: BiliCategory;
  tier: CreatorTier;
}

export interface RuntimeDeps {
  store: BiliRadarStore;
  storeFs: StoreFs;
  rootDir: string;
  config: BiliRadarPluginConfig;
  client: BilibiliClient;
  logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  now?: () => number;
}

export class BiliRadarRuntime {
  readonly store: BiliRadarStore;
  readonly burstThreshold: number;
  private readonly client: BilibiliClient;
  private readonly config: BiliRadarPluginConfig;
  private readonly logger: RuntimeDeps['logger'];
  private readonly now: () => number;
  private readonly rootDir: string;
  private readonly storeFs: StoreFs;

  private syncing = false;
  private lastStat: SyncStat | null = null;
  private stopped = false;

  constructor(deps: RuntimeDeps) {
    this.store = deps.store;
    this.storeFs = deps.storeFs;
    this.rootDir = deps.rootDir;
    this.config = deps.config;
    this.client = deps.client;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => Date.now());
    this.burstThreshold = deps.config.burstMultipleThreshold ?? 3.0;
    this.lastStat = this.readPersistedStat();
  }

  // ─── 订阅管理 ─────────────────────────────────────

  addCreator(args: AddCreatorArgs): { added: boolean } {
    const existed = this.store.getCreator(args.mid);
    this.store.upsertCreator({
      mid: args.mid,
      name: args.name,
      category: args.category,
      tier: args.tier,
      addedAt: existed?.addedAt ?? new Date(this.now()).toISOString(),
      lastDiscoverAt: existed?.lastDiscoverAt ?? null,
    });
    return { added: !existed };
  }

  seedFromConfig(): number {
    let n = 0;
    for (const c of this.config.seedCreators ?? []) {
      if (!/^\d{1,16}$/.test(c.mid)) continue;
      if (this.store.getCreator(c.mid)) continue;
      this.addCreator({ mid: c.mid, name: c.name, category: c.category, tier: c.tier });
      n += 1;
    }
    return n;
  }

  // ─── 同步 ─────────────────────────────────────────

  /** CAS：true = 获得本轮执行权；已在途 → false（timer 与手动合流）。 */
  startSync(): boolean {
    if (this.syncing || this.stopped) return false;
    this.syncing = true;
    return true;
  }

  /**
   * 执行一轮同步（须先 startSync() 成功；返回后自动释放执行权）。
   * 不抛错：一切失败都记入 stat.failures / throttled。
   */
  async runSync(): Promise<SyncStat> {
    const stat: SyncStat = {
      startedAt: new Date(this.now()).toISOString(),
      finishedAt: '',
      creatorsScanned: 0,
      contentsDiscovered: 0,
      samplesTaken: 0,
      failures: [],
      throttled: false,
    };
    try {
      await this.syncOnce(stat);
    } catch (e) {
      stat.failures.push({ mid: '-', stage: 'sync', message: (e as Error).message });
    } finally {
      stat.finishedAt = new Date(this.now()).toISOString();
      this.lastStat = stat;
      this.persistStat(stat);
      this.syncing = false;
    }
    this.logger.info(
      `sync done: creators=${stat.creatorsScanned} contents+${stat.contentsDiscovered} samples+${stat.samplesTaken}` +
        ` failures=${stat.failures.length} throttled=${stat.throttled}`,
    );
    return stat;
  }

  /** 后台无锁触发：拿不到执行权就直接跳过（timer 心跳语义）。 */
  async tick(): Promise<void> {
    if (!this.startSync()) return;
    await this.runSync();
  }

  isSyncing(): boolean {
    return this.syncing;
  }

  lastSyncStat(): SyncStat | null {
    return this.lastStat;
  }

  requestsUsed(): number {
    return this.client.requestsUsed();
  }

  /** 停机：拒绝后续 sync（deactivate 调用）。 */
  stop(): void {
    this.stopped = true;
  }

  // ─── 查询面（工具直接复用） ────────────────────────

  scanBursts(args: {
    windowHours: number;
    threshold: number;
    category: string | null;
    limit: number;
  }): {
    candidates: Array<{
      bvid: string;
      multiple: number;
      views: number;
      baseline_views: number;
      baseline_sample_count: number;
      anchor_hours: AgeAnchor;
      creator: string;
      creator_mid: string;
      category: BiliCategory;
      tier: CreatorTier;
      title: string;
      url: string;
      published_at: string;
      growth: string;
    }>;
    scannedContents: number;
    windowHours: number;
  } {
    const options: Partial<BurstOptions> = { threshold: args.threshold };
    const all = this.store.listContents();
    const scanned = new Map<string, Content>(all.map((c) => [c.bvid, c]));
    const hits = scanBursts({
      creators: this.store.listCreators(),
      allContents: scanned,
      samplesOf: (bvid) => this.store.samplesOf(bvid),
      nowMs: this.now(),
      windowHours: args.windowHours,
      options,
      categoryFilter: args.category,
    });
    return {
      candidates: hits.slice(0, args.limit).map((h) => ({
        bvid: h.signal.bvid,
        multiple: h.signal.multiple,
        views: h.signal.views,
        baseline_views: h.signal.baselineViews,
        baseline_sample_count: h.baselineSampleCount,
        anchor_hours: h.signal.anchor,
        creator: h.signal.creatorName,
        creator_mid: h.signal.creatorMid,
        category: h.signal.category,
        tier: h.signal.tier,
        title: h.signal.title,
        url: h.signal.url,
        published_at: h.signal.publishedAt,
        growth: growthSummary(this.store.samplesOf(h.signal.bvid)),
      })),
      scannedContents: all.length,
      windowHours: args.windowHours,
    };
  }

  searchContents(args: { query: string; limit: number; category: string | null }): {
    hits: Array<{
      bvid: string;
      title: string;
      url: string;
      creator: string;
      category: BiliCategory;
      tier: CreatorTier;
      published_at: string;
      duration_sec: number;
      views_latest: number;
      growth: string;
    }>;
    total: number;
  } {
    const matched = this.store.searchContents(
      args.query,
      args.category ? Math.max(args.limit * 5, 50) : args.limit,
    );
    const byCreator = new Map(this.store.listCreators().map((c) => [c.mid, c]));
    const hits = matched
      .filter(({ content }) => {
        if (!args.category) return true;
        const c = byCreator.get(content.creatorMid);
        return c?.category === args.category;
      })
      .slice(0, args.limit)
      .map(({ content }) => {
        const creator = byCreator.get(content.creatorMid);
        const samples = this.store.samplesOf(content.bvid);
        const latest = samples.length > 0 ? samples[samples.length - 1]! : null;
        return {
          bvid: content.bvid,
          title: content.title,
          url: content.url,
          creator: creator?.name ?? content.creatorMid,
          category: (creator?.category ?? '') as BiliCategory,
          tier: (creator?.tier ?? 'mid') as CreatorTier,
          published_at: content.publishedAt,
          duration_sec: content.durationSec,
          views_latest: latest?.views ?? 0,
          growth: growthSummary(samples),
        };
      });
    return { hits, total: hits.length };
  }

  // ─── 发现推荐与订阅查询 ──────────────────────────

  /** 配置的内容方向清单。 */
  directions(): Array<{ name: string; keywords: string[]; category: string; aiContent?: boolean }> {
    return this.config.directions ?? [];
  }

  /**
   * 按方向（配置名）或临时关键词发现候选UP主。
   *   只读不订阅：推荐清单交用户确认后逐个 bili_creator_add。
   */
  async discoverCreators(args: {
    direction?: string | null;
    keywords?: string[];
    category?: string | null;
    limit: number;
  }): Promise<DiscoverResult & { category: string; directionUsed: string | null }> {
    let keywords: string[];
    let category: string;
    let aiContent = false;
    let directionUsed: string | null = null;

    if (typeof args.direction === 'string' && args.direction !== '') {
      const d = this.directions().find((x) => x.name === args.direction);
      if (!d) {
        const known = this.directions()
          .map((x) => x.name)
          .join(', ');
        throw new Error(
          `unknown direction "${args.direction}"${known ? `；已配置方向：${known}` : '（config 未配置任何 direction）'}`,
        );
      }
      directionUsed = d.name;
      keywords = d.keywords;
      category = d.category;
      aiContent = d.aiContent === true;
    } else if (args.keywords && args.keywords.length > 0) {
      keywords = args.keywords;
      category = args.category ?? 'custom';
    } else {
      throw new Error('需要 direction（已配置方向名）或 keywords（临时关键词）之一');
    }

    const excludeMids = new Set(this.store.listCreators().map((c) => c.mid));
    const result = await runDiscovery(this.client, {
      keywords,
      category,
      aiContent,
      excludeMids,
      limit: args.limit,
      followerLookups: Math.max(args.limit + 5, 10),
      nowMs: this.now(),
    });
    return { ...result, category, directionUsed };
  }

  /** 当前订阅视图（工具 bili_creator_list 的数据面）。 */
  listSubscriptions(): {
    creators: Array<{
      mid: string;
      name: string;
      category: string;
      tier: 'heads' | 'mid' | 'peers';
      contents: number;
      last_discover_at: string | null;
      last_signal_at: string | null;
    }>;
    total: number;
    last_sync_at: string | null;
  } {
    const creatorList = this.store.listCreators();
    const signals = this.store.listSignals(null);
    const lastSyncAt = this.lastStat?.finishedAt ?? null;
    return {
      creators: creatorList.map((c) => {
        let lastSignalAt: string | null = null;
        for (const s of signals) {
          if (s.creatorMid !== c.mid) continue;
          if (lastSignalAt === null || s.computedAt > lastSignalAt) lastSignalAt = s.computedAt;
        }
        return {
          mid: c.mid,
          name: c.name,
          category: c.category,
          tier: c.tier,
          contents: this.store.contentsOfCreator(c.mid).length,
          last_discover_at: c.lastDiscoverAt,
          last_signal_at: lastSignalAt,
        };
      }),
      total: creatorList.length,
      last_sync_at: lastSyncAt,
    };
  }

  // ─── 内部：单轮同步 ───────────────────────────────

  private async syncOnce(stat: SyncStat): Promise<void> {
    // 1) 发现
    let riskStreak = 0;
    for (const creator of this.store.listCreators()) {
      if (this.stopped) return;
      try {
        const items = await this.client.fetchArcPage(creator.mid, 30);
        riskStreak = 0;
        const nowMs = this.now();
        let discovered = 0;
        for (const item of items) {
          const firstSeenAt = new Date(nowMs).toISOString();
          const content = rawItemToContent(item, creator.mid, firstSeenAt);
          if (this.store.addContent(content)) {
            discovered += 1;
            const init = rawItemToInitialSample(item, nowMs);
            if (init) {
              this.store.addSample(init);
              stat.samplesTaken += 1;
            }
          }
        }
        stat.contentsDiscovered += discovered;
        stat.creatorsScanned += 1;
        this.store.upsertCreator({ ...creator, lastDiscoverAt: new Date(nowMs).toISOString() });
        if (discovered > 0)
          this.logger.info(`discovered ${discovered} new videos from ${creator.name}`);
      } catch (e) {
        if (e instanceof BiliBudgetExhausted) {
          stat.throttled = true;
          return; // 预算收口：直接结束本轮（不再回访）
        }
        stat.failures.push({ mid: creator.mid, stage: 'discover', message: (e as Error).message });
        const name = (e as Error).name;
        if (name === 'BiliRiskControlError') {
          // 风控命中即视为本轮受限；连续 2 次 → 冷却期内硬收口
          stat.throttled = true;
          riskStreak += 1;
          if (riskStreak >= 2) return;
        }
      }
    }

    // 2) 回访（预算剩余作为上限）
    const budget = this.config.requestBudget ?? 240;
    let remaining = budget - this.client.requestsUsed();
    if (remaining <= 0) {
      stat.throttled = true;
      return;
    }
    const plan = this.store.revisitableContents(new Date(this.now()), Math.min(remaining, 200));
    for (const item of plan) {
      if (this.stopped) return;
      if (remaining <= 0) {
        stat.throttled = true;
        break;
      }
      try {
        const stat_ = await this.client.fetchVideoStat(item.content.bvid);
        if (stat_) {
          const sample = rawStatToSample(stat_, this.now());
          if (sample) {
            // 无条件写当前档现行值（同档覆盖语义）：
            //   错过窗口的历史档补不回来（现行值冒充当时值会失真），
            //   但当前档每次刷新都让曲线最新点更准。
            this.store.addSample(sample);
            stat.samplesTaken += 1;
          }
        }
        remaining -= 1;
      } catch (e) {
        if (e instanceof BiliBudgetExhausted) {
          stat.throttled = true;
          break;
        }
        stat.failures.push({
          mid: item.content.creatorMid,
          stage: 'revisit',
          message: (e as Error).message,
        });
        remaining -= 1;
        const name = (e as Error).name;
        if (name === 'BiliRiskControlError') {
          stat.throttled = true;
          riskStreak += 1;
          if (riskStreak >= 2) break;
        }
      }
    }

    // 3) 信号计算与去重落库
    this.recordSignals();
  }

  /** 全库扫描 → 去重 append（同 bvid+anchor：multiple 变化 >50% 才重写一条）。 */
  private recordSignals(): void {
    const all = this.store.listContents();
    const scanned = new Map(all.map((c) => [c.bvid, c]));
    const hits = scanBursts({
      creators: this.store.listCreators(),
      allContents: scanned,
      samplesOf: (bvid) => this.store.samplesOf(bvid),
      nowMs: this.now(),
      // 窗口与停采线对齐（MAX_REVISIT_AGE_HOURS）：72h 档刚到的内容（如 75h 前发布）不应被 72h 窗口排除
      windowHours: MAX_REVISIT_AGE_HOURS,
      options: { threshold: this.burstThreshold, baselineWindow: this.config.baselineWindow ?? 10 },
    });
    for (const hit of hits) {
      const sig = hit.signal;
      const existing = this.latestSignalOf(sig.bvid, sig.anchor);
      const changed = existing !== null && sig.multiple > existing.multiple * 1.5;
      if (existing === null || changed) {
        this.store.appendSignal(sig);
      }
    }
  }

  private latestSignalOf(bvid: string, anchor: AgeAnchor): BurstSignal | null {
    let best: BurstSignal | null = null;
    for (const s of this.store.listSignals(null)) {
      if (s.bvid !== bvid || s.anchor !== anchor) continue;
      if (best === null || s.computedAt > best.computedAt) best = s;
    }
    return best;
  }

  // ─── 内部：状态持久化 ─────────────────────────────

  private statePath(): string {
    return this.rootDir.endsWith('/') ? `${this.rootDir}state.json` : `${this.rootDir}/state.json`;
  }

  private persistStat(stat: SyncStat): void {
    try {
      this.storeFs.writeTextFile(this.statePath(), `${JSON.stringify({ lastSync: stat })}\n`);
    } catch {
      /* 状态写失败不致命 */
    }
  }

  private readPersistedStat(): SyncStat | null {
    try {
      if (!this.storeFs.exists(this.statePath())) return null;
      const parsed = JSON.parse(this.storeFs.readTextFile(this.statePath())) as {
        lastSync?: SyncStat;
      };
      return parsed?.lastSync ?? null;
    } catch {
      return null;
    }
  }
}

// ─── 装配工厂（index.ts 用） ────────────────────────────────────

export function createBiliRadarRuntime(deps: {
  rootDir: string;
  storeFs: StoreFs;
  config: BiliRadarPluginConfig;
  logger: RuntimeDeps['logger'];
  clientOptions?: BilibiliClientOptions;
  now?: () => number;
}): BiliRadarRuntime {
  const store = new BiliRadarStore(deps.rootDir, deps.storeFs);
  store.load();
  const client = new BilibiliClient({
    requestBudget: deps.config.requestBudget ?? 240,
    ...(deps.config.cookie ? { cookie: deps.config.cookie } : {}),
    ...(deps.clientOptions ?? {}),
  });
  const runtime = new BiliRadarRuntime({
    store,
    storeFs: deps.storeFs,
    rootDir: deps.rootDir,
    config: deps.config,
    client,
    logger: deps.logger,
    ...(deps.now ? { now: deps.now } : {}),
  });
  runtime.seedFromConfig();
  return runtime;
}

/** Creator 工具输出/入库的类型收敛（tools.ts 不感知 store 细节时使用）。 */
export type { Creator };
