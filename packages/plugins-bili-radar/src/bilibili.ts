// bili-radar B站采集客户端 — 公开接口 + WBI 签名 + 限频/退避
//
//   只用三个公开端点（无登录、无 cookie 依赖；带 buvid3 降低风控概率）：
//     1) GET /x/web-interface/nav                       — WBI keys（未登录也返回 img_url/sub_key）
//     2) GET /x/space/wbi/arc/search?mid=...            — UP 主投稿列表（需 WBI 签名）
//     3) GET /x/web-interface/view?bvid=...             — 视频数据（播放/点赞/投币…，无需签名）
//     SPI GET /x/frontend/finger/spi                    — buvid3/buvid4（匿名设备指纹）
//
//   风控策略（B站 -352/-412）：
//     * 全局串行队列 + 请求间隔 1.2~2.2s 随机抖动
//     * 每次会话请求预算（默认 240）——超限立即收口，绝不硬顶
//     * -352 / -412 / 429 / 5xx → 指数退避（60s × 2^n，上限 15min），期间整体暂停
//   所有时间依赖与 fetch 均可注入（确定性测试）。

import { createHash } from 'node:crypto';
import { anchorOf } from './store.ts';
import type { Content, MetricSample } from './types.ts';

// ─── 可注入依赖 ────────────────────────────────────────────────

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{
  status: number;
  json(): Promise<unknown>;
  headers?: { getSetCookie?: () => string[]; get?: (name: string) => string | null };
}>;

export type SleepLike = (ms: number) => Promise<void>;

export type NowLike = () => number;

export interface BilibiliClientOptions {
  fetch?: FetchLike;
  sleep?: SleepLike;
  now?: NowLike;
  /** 请求预算（默认 240）。 */
  requestBudget?: number;
  /** 每次请求间隔上限（默认 1000ms；测试注入 0）。 */
  pacingMs?: number;
  /**
   * 登录态 cookie（用户从浏览器复制）。
   * 匿名时 view 可用但 arc/search 是 -352 风控（实测 2026-12）。
   */
  cookie?: string;
  logger?: { warn(msg: string): void; debug(msg: string): void };
}

// ─── WBI 签名（bilibili-API-collect 公开算法） ─────────────────

// 混淆索引表：imgKey+subKey 拼接串按此表取样 32 字符为 mixinKey。
const WBI_MIXIN_KEY_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54,
  21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
] as const;

export function getMixinKey(orig: string): string {
  return WBI_MIXIN_KEY_TAB.slice(0, 32)
    .map((i) => orig.charAt(i))
    .join('');
}

export function extractWbiKeys(imgUrl: string, subUrl: string): { imgKey: string; subKey: string } {
  // https://i0.hdslb.com/bfs/wbi/<key>.png → 取文件名去扩展名
  const pick = (u: string): string => u.slice(u.lastIndexOf('/') + 1).replace(/\.[^.]+$/u, '');
  return { imgKey: pick(imgUrl), subKey: pick(subUrl) };
}

/** 参数签名：字典序拼接 + wts + md5 → w_rid。导出便于向量测试。 */
export function wbiSign(
  params: Record<string, string | number>,
  mixinKey: string,
  wts: number,
): { query: string; wRid: string } {
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    // 过滤 !'()* 字符（B站要求剔除的字符集）
    filtered[k] = String(v).replace(/[!'()*]/gu, '');
  }
  filtered['wts'] = String(wts);
  const keys = Object.keys(filtered).sort();
  const query = keys
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(filtered[k]!)}`)
    .join('&');
  const wRid = createHash('md5')
    .update(query + mixinKey)
    .digest('hex');
  return { query, wRid };
}

// ─── 响应模型 ──────────────────────────────────────────────────

export interface RawVideoListItem {
  bvid: string;
  aid: number;
  title: string;
  description?: string;
  created: number; // unix 秒
  length: string; // "MM:SS" 或 "HH:MM:SS"
  play?: number;
  video_review?: number;
}

export interface RawVideoStat {
  bvid: string;
  aid: number;
  title: string;
  pubdate: number; // unix 秒
  view: number;
  like: number;
  coin: number;
  share: number;
  reply: number;
  favorite: number;
  danmaku: number;
}

// ─── 搜索（发现链路：博主推荐） ───────────────────────────────

export interface RawSearchVideoItem {
  author: string;
  mid: number;
  bvid: string;
  /** 带 <em> 高亮标签（stripHighlightTags 清洗）。 */
  title: string;
  description?: string;
  play: number;
  /** unix 秒；搜索结果偶发 0（无效行，调用方过滤）。 */
  pubdate: number;
  duration?: string;
}

// ─── 限频门 ────────────────────────────────────────────────────

class RateGate {
  private queue: Promise<void> = Promise.resolve();
  private cooldownUntil = 0;
  private backoffRound = 0;
  readonly budget: number;

  constructor(
    private readonly pacingMs: number,
    budget: number,
    private readonly now: NowLike,
    private readonly sleep: SleepLike,
  ) {
    this.budget = budget;
  }

  /** 串行准入：间隔抖动 + 冷却等待 + 预算检查。返回 false = 预算耗尽。 */
  async acquire(): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const t = this.now();
      const wait = Math.max(
        Math.round(this.pacingMs * (0.8 + Math.random() * 1.0)),
        this.cooldownUntil - t,
      );
      if (wait > 0) await this.sleep(wait);
      if (this.budgetUsed >= this.budget) return false;
      this.budgetUsed += 1;
      return true;
    };
    const p = this.queue.then(run, run);
    this.queue = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  private budgetUsed = 0;

  used(): number {
    return this.budgetUsed;
  }

  /** 命中风控：整体冷却退避（60s × 2^n，上限 15min）。 */
  punished(): void {
    const seconds = Math.min(60 * 2 ** this.backoffRound, 900);
    this.backoffRound = Math.min(this.backoffRound + 1, 5);
    this.cooldownUntil = this.now() + seconds * 1000;
  }

  relax(): void {
    this.backoffRound = 0;
  }
}

// ─── 客户端 ────────────────────────────────────────────────────

export class BilibiliClient {
  private readonly fetchLike: FetchLike;
  private readonly sleepImpl: SleepLike;
  private readonly nowImpl: NowLike;
  private readonly gate: RateGate;
  private readonly userCookie: string;
  private readonly logger?: BilibiliClientOptions['logger'];

  private wbiKeys: { imgKey: string; subKey: string } | null = null;
  private buvid3 = '';

  constructor(opts: BilibiliClientOptions = {}) {
    this.fetchLike = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.sleepImpl = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.nowImpl = opts.now ?? (() => Date.now());
    this.gate = new RateGate(
      opts.pacingMs ?? 1000,
      opts.requestBudget ?? 240,
      this.nowImpl,
      this.sleepImpl,
    );
    this.userCookie = opts.cookie?.trim() ?? '';
    this.logger = opts.logger;
  }

  /** 匿名接口（view 等）可用但 arc/search 需登录态（-352 风控，实测 2026-12）。 */
  hasLoginCookie(): boolean {
    return /SESSDATA=/u.test(this.userCookie);
  }

  private cookieHeader(): string {
    // 合并：匿名 buvid3（风控降低）+ 用户登录 cookie（SESSDATA 等）；
    // 用户 cookie 里可能自带 buvid3，去重规则：用户优先。
    if (this.userCookie === '') return this.buvid3 ? `buvid3=${this.buvid3}` : '';
    if (this.buvid3 && !/buvid3=/u.test(this.userCookie)) {
      return `buvid3=${this.buvid3}; ${this.userCookie}`;
    }
    return this.userCookie;
  }

  requestsUsed(): number {
    return this.gate.used();
  }

  /** 独立于请求预算的一次性预热：buvid3 + WBI keys（计入预算但通常仅 2~3 次）。 */
  async warmup(): Promise<void> {
    if (this.buvid3 === '') {
      // 顺序实测（2026-12）：finger/spi 匿名请求在部分网络不可用 / 被风控；
      // 首页 Set-Cookie 是 buvid3 最可靠来源。失败不致命（继续裸请求，只是风控概率升高）。
      try {
        const home = await this.fetchLike('https://www.bilibili.com/', {
          headers: {
            'User-Agent': BILI_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml',
            'Accept-Language': 'zh-CN,zh;q=0.9',
          },
        });
        const cookies = home.headers?.getSetCookie?.() ?? [];
        for (const c of cookies) {
          const m = /buvid3=([^;]+)/u.exec(c);
          if (m?.[1]) {
            this.buvid3 = m[1];
            break;
          }
        }
      } catch {
        /* 首页不可达：忽略，走 spi 后备 */
      }
      if (this.buvid3 === '') {
        try {
          const spi = (await this.rawJson('https://api.bilibili.com/x/frontend/finger/spi', {
            lenient: true,
          })) as { code?: number; data?: { b_3?: string } };
          if (spi?.code === 0 && spi.data?.b_3) this.buvid3 = spi.data.b_3;
        } catch {
          /* buvid 缺失不致命 */
        }
      }
    }
    if (this.wbiKeys === null) {
      // 实测：未登录的 nav 返回 code=-101 但 data.wbi_img 仍然下发（2026-12），
      // 因此走 lenient 路径 —— 只要 keys 在就提取，不把 -101 当失败。
      const nav = (await this.rawJson('https://api.bilibili.com/x/web-interface/nav', {
        lenient: true,
      })) as { code?: number; data?: { wbi_img?: { img_url?: string; sub_url?: string } } };
      const img = nav?.data?.wbi_img?.img_url ?? '';
      const sub = nav?.data?.wbi_img?.sub_url ?? '';
      if (img && sub) {
        this.wbiKeys = extractWbiKeys(img, sub);
      } else {
        throw new Error(`nav: missing wbi_img keys (code=${nav?.code ?? 'unknown'})`);
      }
    }
  }

  /** 投稿列表一页（order=pubdate，取最新 pageSize 条）。需要登录 cookie（匿名 -352）。 */
  async fetchArcPage(mid: string, pageSize: number): Promise<RawVideoListItem[]> {
    if (this.wbiKeys === null) await this.warmup();
    if (!this.hasLoginCookie()) {
      this.logger?.warn(
        `fetchArcPage(${mid}): no SESSDATA cookie configured; B站对匿名投稿列表请求返回 -352 风控`,
      );
    }
    const mixinKey = getMixinKey(this.wbiKeys!.imgKey + this.wbiKeys!.subKey);
    const wts = Math.floor(this.nowImpl() / 1000);
    const params: Record<string, string | number> = {
      mid,
      ps: pageSize,
      tid: 0,
      pn: 1,
      keyword: '',
      order: 'pubdate',
      platform: 'web',
      web_location: '1550101',
      order_avoided: 'true',
    };
    const { query, wRid } = wbiSign(params, mixinKey, wts);
    const url = `https://api.bilibili.com/x/space/wbi/arc/search?${query}&w_rid=${wRid}`;
    const resp = (await this.rawJson(url, {
      referer: `https://space.bilibili.com/${mid}`,
    })) as {
      data?: { list?: { vlist?: RawVideoListItem[] } };
    };
    return resp?.data?.list?.vlist ?? [];
  }

  /** 视频当前数据（回访采样用）。 */
  async fetchVideoStat(bvid: string): Promise<RawVideoStat | null> {
    const resp = (await this.rawJson(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
    )) as {
      data?: RawVideoStat & { pubdate?: number; stat?: Record<string, number>; duration?: number };
    };
    const d = resp?.data;
    if (!d) return null;
    const stat = d.stat ?? {};
    return {
      bvid: d.bvid,
      aid: d.aid,
      title: d.title,
      pubdate: d.pubdate ?? 0,
      view: stat['view'] ?? d.view ?? 0,
      like: stat['like'] ?? d.like ?? 0,
      coin: stat['coin'] ?? d.coin ?? 0,
      share: stat['share'] ?? d.share ?? 0,
      reply: stat['reply'] ?? d.reply ?? 0,
      favorite: stat['favorite'] ?? d.favorite ?? 0,
      danmaku: stat['danmaku'] ?? d.danmaku ?? 0,
    };
  }

  /**
   * 主站视频搜索（发现链路主数据源；WBI 签名）。
   *   实测（2026-12）：匿名（buvid3）可用；返回项含 author/mid/play/pubdate。
   */
  async fetchSearchVideo(keyword: string, page: number): Promise<RawSearchVideoItem[]> {
    if (this.wbiKeys === null) await this.warmup();
    const mixinKey = getMixinKey(this.wbiKeys!.imgKey + this.wbiKeys!.subKey);
    const wts = Math.floor(this.nowImpl() / 1000);
    const params: Record<string, string | number> = {
      search_type: 'video',
      keyword,
      page,
      page_size: 20,
      highlight: 0,
      platform: 'web',
      web_location: '1430654',
    };
    const { query, wRid } = wbiSign(params, mixinKey, wts);
    const url = `https://api.bilibili.com/x/web-interface/wbi/search/type?${query}&w_rid=${wRid}`;
    const resp = (await this.rawJson(url, {
      referer: `https://search.bilibili.com/all?keyword=${encodeURIComponent(keyword)}`,
    })) as { data?: { result?: RawSearchVideoItem[] } };
    const items = resp?.data?.result ?? [];
    return items.filter(
      (v): v is RawSearchVideoItem =>
        v !== null &&
        typeof v === 'object' &&
        typeof v.mid === 'number' &&
        v.mid > 0 &&
        typeof v.bvid === 'string' &&
        v.bvid !== '',
    );
  }

  /** 粉丝数（relation/stat；实测匿名可用）。失败/无数据 → null（不抛）。 */
  async fetchFollowerStat(mid: string): Promise<number | null> {
    try {
      const resp = (await this.rawJson(
        `https://api.bilibili.com/x/relation/stat?vmid=${encodeURIComponent(mid)}`,
        { referer: `https://space.bilibili.com/${mid}` },
      )) as { code?: number; data?: { follower?: number } };
      const f = resp?.data?.follower;
      return typeof f === 'number' && f >= 0 ? f : null;
    } catch {
      return null;
    }
  }

  // ─── 内部：带预算/退避的 GET ───────────────────────

  private async rawJson(
    url: string,
    opts?: { lenient?: boolean; referer?: string },
  ): Promise<unknown> {
    if (!(await this.gate.acquire())) {
      throw new BiliBudgetExhausted();
    }
    const headers: Record<string, string> = {
      'User-Agent': BILI_USER_AGENT,
      Referer: opts?.referer ?? 'https://www.bilibili.com/',
      Origin: 'https://www.bilibili.com',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Accept: 'application/json, text/plain, */*',
    };
    const cookie = this.cookieHeader();
    if (cookie) headers['Cookie'] = cookie;
    let resp: Awaited<ReturnType<FetchLike>>;
    try {
      resp = await this.fetchLike(url, { headers });
    } catch (e) {
      // 网络层失败：轻退避后让调用方决定重试（sync 循环逐博主容错）
      this.gate.punished();
      throw new BiliRequestError(`network error: ${(e as Error).message}`);
    }
    if (resp.status === 412 || resp.status === 429) {
      this.gate.punished();
      throw new BiliRiskControlError(`http ${resp.status}`);
    }
    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      throw new BiliRequestError(`invalid json (http ${resp.status})`);
    }
    const asCode = body as { code?: number; message?: string };
    // B站风控码 -352（风控校验失败 / JS 挑战）：匿名请求 arc/search 必中；
    // 参见 BilibiliClientOptions.cookie
    if (asCode?.code === -352) {
      this.gate.punished();
      throw new BiliRiskControlError(
        'code -352 (risk control): 匿名请求被B站风控拦截；请为 bili-radar 配置登录 cookie（SESSDATA）',
      );
    }
    if (asCode?.code !== 0 && !opts?.lenient) {
      // 业务错误不退避（如 -404），但要向上抛
      throw new BiliRequestError(`code ${asCode?.code}: ${asCode?.message ?? 'unknown'}`);
    }
    this.gate.relax();
    return body;
  }
}

export class BiliBudgetExhausted extends Error {
  constructor() {
    super('request budget exhausted for this sync session');
    this.name = 'BiliBudgetExhausted';
  }
}
export class BiliRiskControlError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'BiliRiskControlError';
  }
}
export class BiliRequestError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'BiliRequestError';
  }
}

const BILI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ─── 领域转换（raw → store 模型） ─────────────────────────────

export function rawItemToContent(
  item: RawVideoListItem,
  creatorMid: string,
  firstSeenAt: string,
): Content {
  return {
    bvid: item.bvid,
    aid: String(item.aid),
    creatorMid,
    title: decodeEntities(item.title),
    description: decodeEntities(item.description ?? ''),
    url: `https://www.bilibili.com/video/${item.bvid}`,
    publishedAt: new Date(item.created * 1000).toISOString(),
    firstSeenAt,
    durationSec: parseLength(item.length),
  };
}

/** 首次发现时把 arc/search 自带的 play 数作为 T0 附近样本（若有）。 */
export function rawItemToInitialSample(item: RawVideoListItem, nowMs: number): MetricSample | null {
  if (typeof item.play !== 'number' || item.play < 0) return null;
  const publishedMs = item.created * 1000;
  const ageHours = (nowMs - publishedMs) / 3600_000;
  const anchor = anchorOf(ageHours);
  if (anchor === null) return null;
  return {
    bvid: item.bvid,
    sampledAt: new Date(nowMs).toISOString(),
    ageHours: Math.round(ageHours * 10) / 10,
    anchor,
    views: item.play,
    likes: item.video_review ?? 0, // arc/search 的 video_review 为弹幕/评论合计口径，仅作粗值
    coins: 0,
    shares: 0,
    replies: 0,
    favorites: 0,
    danmakus: 0,
  };
}

export function rawStatToSample(stat: RawVideoStat, nowMs: number): MetricSample | null {
  const publishedMs = stat.pubdate * 1000;
  if (!Number.isFinite(publishedMs) || publishedMs <= 0) return null;
  const ageHours = (nowMs - publishedMs) / 3600_000;
  const anchor = anchorOf(ageHours);
  if (anchor === null) return null;
  return {
    bvid: stat.bvid,
    sampledAt: new Date(nowMs).toISOString(),
    ageHours: Math.round(ageHours * 10) / 10,
    anchor,
    views: stat.view,
    likes: stat.like,
    coins: stat.coin,
    shares: stat.share,
    replies: stat.reply,
    favorites: stat.favorite,
    danmakus: stat.danmaku,
  };
}

function parseLength(len: string): number {
  const parts = len.split(':').map((x) => Number.parseInt(x, 10));
  if (parts.some((p) => Number.isNaN(p))) return 0;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/** B站标题 HTML 实体（&amp; 等）解码。 */
export function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'");
}

/** 搜索结果标题高亮标签清洗：<em class="keyword">三国</em> → 三国（保留内文）。 */
export function stripHighlightTags(s: string): string {
  return s.replace(/<[^>]*>/gu, '');
}
