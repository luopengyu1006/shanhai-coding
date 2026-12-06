// bili-radar 插件工具定义 — 注册给 PluginHost（origin: 'plugin'）
//
//   运行时边界：插件部署在 <dataDir>/plugins 下，无法解析 workspace node_modules，
//   因此本文件**只做 import type**（编译期），运行时对象全部本地构造
//   （ok/err 用字面量，不用 @shanhai/contracts 的运行时导出）。
//
//   四个能力面：
//     bili_creator_add     新增订阅（write —— 扩大采集面应被用户看见）
//     bili_sync            触发一轮采集（network —— 真实出网；默认后台跑）
//     bili_trending_scan   爆款候选（read —— 纯本地计算）
//     bili_content_search  标题检索（read —— 纯本地检索）

import type { ToolExample, ToolManifest } from '@shanhai/contracts';
import type { BiliRadarRuntime } from './runtime.ts';
import type { AgeAnchor, BiliCategory } from './types.ts';

export interface CreatorAddInput {
  mid: string;
  name: string;
  category: string;
  tier: 'heads' | 'mid' | 'peers';
}
export interface CreatorAddOutput {
  added: boolean;
  totalCreators: number;
  note: string;
}

export interface SyncInput {
  wait?: boolean;
}
export interface SyncOutput {
  started: boolean;
  /** wait=false 时为上一轮统计（可能为 null）。 */
  lastStat: unknown;
  note: string;
}

export interface TrendingScanInput {
  /** 回看窗口（小时，默认 96 覆盖 72h 档观察窗，上限 24*14）。 */
  hours?: number;
  /** 垂类过滤（history / zhiguai / ai-story / 自定义）。 */
  category?: string;
  /** 最低倍数（默认插件配置，一般 3.0）。 */
  min_multiple?: number;
  limit?: number;
}
export interface TrendingScanOutput {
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
    tier: 'heads' | 'mid' | 'peers';
    title: string;
    url: string;
    published_at: string;
    growth: string;
  }>;
  scannedContents: number;
  windowHours: number;
}

export interface ContentSearchInput {
  query: string;
  limit?: number;
  category?: string;
}
export interface ContentSearchOutput {
  hits: Array<{
    bvid: string;
    title: string;
    url: string;
    creator: string;
    category: BiliCategory;
    tier: 'heads' | 'mid' | 'peers';
    published_at: string;
    duration_sec: number;
    views_latest: number;
    growth: string;
  }>;
  total: number;
}

export interface CreatorDiscoverInput {
  direction?: string;
  keywords?: string[];
  category?: string;
  limit?: number;
}

// ─── 本地 manifest 构造（对齐 contracts.ToolManifest 必填字段） ──

interface PluginManifestSpec {
  name: string;
  title: string;
  description: string;
  whenToUse: string;
  whenNotToUse?: string;
  permission: 'read' | 'write' | 'network';
  tags: string[];
  schema: unknown;
  examples?: ToolExample[];
  timeoutMs?: number;
  concurrencySafe?: boolean;
}

function pluginManifest(spec: PluginManifestSpec): ToolManifest {
  return {
    name: spec.name,
    version: '0.1.0',
    title: spec.title,
    description: spec.description,
    whenToUse: spec.whenToUse,
    ...(spec.whenNotToUse ? { whenNotToUse: spec.whenNotToUse } : {}),
    inputSchema: spec.schema,
    permission: spec.permission,
    cost: { tier: 'medium', estOutputBytes: 4096 },
    stages: ['explore', 'plan', 'implement', 'verify'],
    tags: spec.tags,
    concurrencySafe: spec.concurrencySafe ?? false,
    externalizesResult: false,
    timeoutMs: spec.timeoutMs ?? 30_000,
    retryable: false,
    maxRetries: 0,
    requires: [],
    origin: 'plugin',
    cacheable: false,
    schemaTokens: 0,
    ...(spec.examples ? { examples: spec.examples } : {}),
  };
}

const description =
  'B站雷达：订阅对标UP主并持续采集投稿与播放曲线，基于「播放量相对UP主自身基线的倍数」发现爆款候选，为视频选题提供素材依据';

// ─── 注册（插件 activate 时由 host.registerTool 调用；rt 为插件运行时） ──

export function registerBiliRadarTools(
  host: {
    registerTool(
      tool: ToolManifest & {
        origin: 'plugin';
        execute: (input: unknown, ctx: unknown) => Promise<unknown>;
      },
    ): void;
  },
  rt: BiliRadarRuntime,
): void {
  // ── bili_creator_add ─────────────────────────────
  host.registerTool({
    ...(pluginManifest({
      name: 'bili_creator_add',
      title: 'B站雷达 · 新增订阅UP主',
      description,
      whenToUse:
        '用户要追踪某位B站UP主（对标监控 / 选题素材采集）时先订阅；mid 从B站空间页 URL（space.bilibili.com/<mid>）获取',
      whenNotToUse: '查找/报告已有订阅情况 → 先用 bili_content_search / bili_trending_scan',
      permission: 'write',
      tags: ['bilibili', 'radar', 'subscribe'],
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['mid', 'name', 'category', 'tier'],
        properties: {
          mid: { type: 'string', description: 'B站空间 mid（数字字符串）' },
          name: { type: 'string', description: 'UP主昵称' },
          category: {
            type: 'string',
            description:
              '垂类：history（历史人物）/ zhiguai（志怪故事）/ ai-story（AI内容）或自定义',
          },
          tier: {
            type: 'string',
            enum: ['heads', 'mid', 'peers'],
            description: 'heads=头部（垂类上限参照）mid=腰部（流量真相）peers=同行（AI内容容纳度）',
          },
        },
      },
      examples: [
        {
          description: '订阅历史区腰部UP主（space.bilibili.com/12345678）',
          input: { mid: '12345678', name: '某历史UP主', category: 'history', tier: 'mid' },
        },
      ],
    }) as ToolManifest),
    origin: 'plugin' as const,
    async execute(input: unknown): Promise<unknown> {
      const args = (input ?? {}) as Partial<CreatorAddInput>;
      const mid = typeof args.mid === 'string' ? args.mid.trim() : '';
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      const category =
        typeof args.category === 'string' && args.category.trim() ? args.category.trim() : '';
      const tier =
        args.tier === 'heads' || args.tier === 'mid' || args.tier === 'peers' ? args.tier : null;
      if (!/^\d{1,16}$/u.test(mid) || name === '' || category === '' || tier === null) {
        return {
          ok: false,
          error: new Error(
            'invalid args: mid(数字字符串)/name/category 必填，tier ∈ heads|mid|peers',
          ),
        };
      }
      const result = rt.addCreator({ mid, name, category, tier });
      return {
        ok: true,
        value: {
          added: result.added,
          totalCreators: rt.store.listCreators().length,
          note: result.added
            ? `已订阅 ${name}（${mid}）；数据在下一轮 bili_sync 采集`
            : '已存在，更新了订阅信息',
        } satisfies CreatorAddOutput,
      };
    },
  });

  // ── bili_sync ────────────────────────────────────
  host.registerTool({
    ...(pluginManifest({
      name: 'bili_sync',
      title: 'B站雷达 · 触发一轮采集',
      description,
      whenToUse:
        '刚订阅了新UP主要立刻拉数据；或用户想刷新榜单/曲线。默认后台执行立即返回；wait=true 阻塞等待本轮完成（可能数分钟，因限频刻意放慢）',
      whenNotToUse: '只是查看已有数据 → bili_trending_scan / bili_content_search（不联网）',
      permission: 'network',
      tags: ['bilibili', 'radar', 'sync'],
      timeoutMs: 15 * 60_000,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          wait: { type: 'boolean', description: 'true = 等待本轮完成再返回统计；缺省后台执行' },
        },
      },
    }) as ToolManifest),
    origin: 'plugin' as const,
    async execute(input: unknown): Promise<unknown> {
      const args = (input ?? {}) as Partial<SyncInput>;
      const wait = args.wait === true;
      if (!rt.startSync()) {
        return {
          ok: true,
          value: {
            started: false,
            lastStat: rt.lastSyncStat(),
            note: '已有采集在途（timer 或上一轮 bili_sync），本轮合并进现有执行；稍后用 bili_trending_scan 查看结果',
          } satisfies SyncOutput,
        };
      }
      const done = rt.runSync();
      if (!wait) {
        return {
          ok: true,
          value: {
            started: true,
            lastStat: rt.lastSyncStat(),
            note: '采集已在后台启动（每请求 1~2s 限频，预计数分钟）；完成后 bili_trending_scan 即可看到新数据',
          } satisfies SyncOutput,
        };
      }
      const stat = await done;
      return {
        ok: true,
        value: { started: true, lastStat: stat, note: 'sync finished' } satisfies SyncOutput,
      };
    },
  });

  // ── bili_trending_scan ──────────────────────────
  host.registerTool({
    ...(pluginManifest({
      name: 'bili_trending_scan',
      title: 'B站雷达 · 爆款候选扫描',
      description,
      whenToUse:
        '找选题：列出「播放量 ≥ 自身基线 N 倍」的对标UP主近期投稿（倍数口径在头部/腰部之间可比）。纯本地计算不联网',
      whenNotToUse: '按关键词找具体视频 → bili_content_search；刷新数据 → bili_sync',
      permission: 'read',
      tags: ['bilibili', 'radar', 'trending'],
      concurrencySafe: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hours: {
            type: 'number',
            description: '回看窗口小时数（默认 96 覆盖 72h 档观察窗，上限 336）',
          },
          category: { type: 'string', description: '按垂类过滤（缺省全垂类）' },
          min_multiple: { type: 'number', description: '最低倍数阈值（默认 3.0）' },
          limit: { type: 'integer', description: '返回条数上限（默认 10）' },
        },
      },
      examples: [
        {
          description: '最近 24h 历史垂类的爆款候选',
          input: { hours: 24, category: 'history', limit: 10 },
        },
      ],
    }) as ToolManifest),
    origin: 'plugin' as const,
    async execute(input: unknown): Promise<unknown> {
      const args = (input ?? {}) as Partial<TrendingScanInput>;
      const hours = clampNum(args.hours ?? 96, 1, 24 * 14);
      const limit = clampNum(Math.trunc(args.limit ?? 10), 1, 50);
      const threshold = clampNum(args.min_multiple ?? rt.burstThreshold, 1, 1000);
      const category =
        typeof args.category === 'string' && args.category.trim() !== ''
          ? args.category.trim()
          : null;

      const out = rt.scanBursts({ windowHours: hours, threshold, category, limit });
      return { ok: true, value: out };
    },
  });

  // ── bili_content_search ─────────────────────────
  host.registerTool({
    ...(pluginManifest({
      name: 'bili_content_search',
      title: 'B站雷达 · 投稿检索',
      description,
      whenToUse:
        '按关键词在已采集的对标UP主投稿库里检索（标题+简介），返回带数据曲线的匹配结果。纯本地不联网',
      whenNotToUse: '找爆款信号 → bili_trending_scan；库还没数据 → 先 bili_sync',
      permission: 'read',
      tags: ['bilibili', 'radar', 'search'],
      concurrencySafe: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, description: '中文/英文关键词（2-gram 召回）' },
          limit: { type: 'integer', description: '返回条数上限（默认 15）' },
          category: { type: 'string', description: '按垂类过滤' },
        },
      },
    }) as ToolManifest),
    origin: 'plugin' as const,
    async execute(input: unknown): Promise<unknown> {
      const args = (input ?? {}) as Partial<ContentSearchInput>;
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const limit = clampNum(Math.trunc(args.limit ?? 15), 1, 50);
      const category =
        typeof args.category === 'string' && args.category.trim() !== ''
          ? args.category.trim()
          : null;
      if (query === '') {
        return { ok: false, error: new Error('query is required') };
      }
      const out = rt.searchContents({ query, limit, category });
      return { ok: true, value: out };
    },
  });

  // ── bili_creator_discover ──────────────────────
  host.registerTool({
    ...(pluginManifest({
      name: 'bili_creator_discover',
      title: 'B站雷达 · 按方向发现博主',
      description,
      whenToUse:
        '用户给出内容方向/关键词，要我找可对标的UP主并推荐（发现只读不订阅，确认后再逐个 bili_creator_add）',
      whenNotToUse: '已确定要订阅谁 → bili_creator_add；查看已订阅 → bili_creator_list',
      permission: 'network',
      tags: ['bilibili', 'radar', 'discover'],
      timeoutMs: 120_000,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          direction: {
            type: 'string',
            description:
              '已配置的方向名（plugins config 的 directions[].name），如 history / zhiguai',
          },
          keywords: {
            type: 'array',
            items: { type: 'string' },
            description: '临时搜索关键词（最多取前 3 个，每词一页）',
          },
          category: { type: 'string', description: '临时发现时建议归入的垂类（默认 custom）' },
          limit: { type: 'integer', description: '返回推荐条数上限（默认 10，上限 20）' },
        },
      },
      examples: [
        {
          description: '按已配置的「历史」方向推荐 10 位UP主',
          input: { direction: 'history', limit: 10 },
        },
        {
          description: '临时按关键词发现',
          input: { keywords: ['三国', '历史人物'], category: 'history' },
        },
      ],
    }) as ToolManifest),
    origin: 'plugin' as const,
    async execute(input: unknown): Promise<unknown> {
      const args = (input ?? {}) as Partial<CreatorDiscoverInput>;
      const limit = clampNum(Math.trunc(args.limit ?? 10), 1, 20);
      const keywords = Array.isArray(args.keywords)
        ? args.keywords.filter((k): k is string => typeof k === 'string' && k.trim() !== '')
        : undefined;
      const hasDirection = typeof args.direction === 'string' && args.direction.trim() !== '';
      if (!hasDirection && (!keywords || keywords.length === 0)) {
        return {
          ok: false,
          error: new Error('需要 direction（已配置方向名）或 keywords（至少一个关键词）'),
        };
      }
      try {
        const out = await rt.discoverCreators({
          ...(hasDirection ? { direction: args.direction?.trim() ?? null } : {}),
          ...(keywords ? { keywords } : {}),
          ...(typeof args.category === 'string' && args.category.trim() !== ''
            ? { category: args.category }
            : {}),
          limit,
        });
        return {
          ok: true,
          value: {
            ...out,
            note: '推荐清单仅供参考（搜索结果窗口内的中位流量证据）；确认订阅的条目逐个调 bili_creator_add（tier 用 suggested_tier 建议，可改）',
          },
        };
      } catch (e) {
        return { ok: false, error: e as Error };
      }
    },
  });

  // ── bili_creator_list ──────────────────────────
  host.registerTool({
    ...(pluginManifest({
      name: 'bili_creator_list',
      title: 'B站雷达 · 查看已订阅',
      description,
      whenToUse: '查看当前订阅了哪些UP主（垂类/层级/采集量/最近信号）；发现推荐前先看避免重复订阅',
      whenNotToUse: '新增订阅 → bili_creator_add；按方向找新博主 → bili_creator_discover',
      permission: 'read',
      tags: ['bilibili', 'radar', 'list'],
      concurrencySafe: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    }) as ToolManifest),
    origin: 'plugin' as const,
    async execute(): Promise<unknown> {
      return { ok: true, value: rt.listSubscriptions() };
    },
  });
}

function clampNum(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(Math.max(v, min), max);
}
