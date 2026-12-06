// bili-radar 存储层 — JSONL 追加写 + 启动全量加载 + 内存索引
//
//   为什么不用 better-sqlite3：
//     插件部署目录在 <dataDir>/plugins/bili-radar/，远离仓库 node_modules，
//     pnpm 隔离布局下原生模块解析不到；且 Electron ABI 重建会让插件分发复杂化。
//     M1 数据量级（百级博主 × 万级采样行）下 JSONL + 内存索引完全够用。
//     本文件对外暴露 BiliRadarStore，字段与 SQLite 三表一一对应，
//     后续量级增长时平移到 FTS5 只需要换实现，不动调用方。
//
//   崩溃安全：append-only；启动时逐行解析、丢弃损坏行（半写入的尾行不致命）。
//   中文检索：标题 2-gram 倒排召回 + 子串确认（万级标题内 <5ms，M1 不引分词器）。

import * as fsLib from 'node:fs';
import {
  AGE_ANCHOR_HOURS,
  type AgeAnchor,
  type BurstSignal,
  type Content,
  type Creator,
  MAX_REVISIT_AGE_HOURS,
  type MetricSample,
} from './types.ts';

const CREATORS_FILE = 'creators.json';
const CONTENTS_FILE = 'contents.jsonl';
const SAMPLES_FILE = 'samples.jsonl';
const SIGNALS_FILE = 'signals.jsonl';

// ─── 文件系统注入（测试可 mock；生产用 node:fs） ─────────────────

export interface StoreFs {
  exists(path: string): boolean;
  readTextFile(path: string): string;
  writeTextFile(path: string, content: string): void;
  appendFile(path: string, line: string): void;
  mkdirs(path: string): void;
}

export function createNodeStoreFs(): StoreFs {
  return {
    exists: (p) => fsLib.existsSync(p),
    readTextFile: (p) => fsLib.readFileSync(p, 'utf-8'),
    writeTextFile: (p, c) => fsLib.writeFileSync(p, c, 'utf-8'),
    appendFile: (p, l) => fsLib.appendFileSync(p, l, 'utf-8'),
    mkdirs: (p) => fsLib.mkdirSync(p, { recursive: true }),
  };
}

// ─── JSONL 解析（丢弃损坏行） ───────────────────────────────────

function parseJsonl<T>(raw: string): { items: T[]; dropped: number } {
  const items: T[] = [];
  let dropped = 0;
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const s = line.trim();
    if (s.length === 0) continue;
    try {
      items.push(JSON.parse(s) as T);
    } catch {
      dropped += 1;
    }
  }
  return { items, dropped };
}

// ─── 2-gram 倒排索引（中文标题检索） ───────────────────────────

class BigramIndex {
  private readonly map = new Map<string, Set<string>>();

  add(bvid: string, text: string): void {
    const s = text.toLowerCase();
    for (let i = 0; i < s.length; i += 1) {
      // 长度 >= 2 的文本走 2-gram；首字符的 1-gram 兜底供单字查询
      const gram = s.length > 1 ? s.slice(i, i + 2) : s.slice(i, i + 1);
      if (gram.length === 0) continue;
      let set = this.map.get(gram);
      if (!set) {
        set = new Set<string>();
        this.map.set(gram, set);
      }
      set.add(bvid);
    }
  }

  /** 查询召回：查询串全部 2-gram 命中任一即入候选（调用方再做子串确认/精排）。 */
  candidates(query: string): Set<string> {
    const q = query.toLowerCase();
    if (q.length === 0) return new Set();
    const result = new Set<string>();
    for (let i = 0; i < q.length; i += 1) {
      const gram = q.length > 1 ? q.slice(i, i + 2) : q.slice(i, i + 1);
      if (gram.length === 0) continue;
      for (const bvid of this.map.get(gram) ?? []) result.add(bvid);
    }
    return result;
  }
}

// ─── Store 实现 ────────────────────────────────────────────────

export interface ContentWithMetrics {
  content: Content;
  /** 该投稿的全部采样点（按年龄档升序）。 */
  samples: MetricSample[];
}

/** 需要回访的内容：发布未超过停采线、且仍存在缺档。 */
export interface RevisitPlanItem {
  content: Content;
  missingAnchors: AgeAnchor[];
  /** 下次应采时刻（最近缺档的容差推进，详见 store 内计算）。 */
  nextDueAt: Date;
}

export function ageHoursBetween(publishedIso: string, nowMs: number): number {
  return (nowMs - new Date(publishedIso).getTime()) / 3600_000;
}

export function anchorOf(ageHours: number): AgeAnchor | null {
  // 已达到的最高档（该档采样窗口已打开）
  let anchor: AgeAnchor | null = null;
  for (const a of AGE_ANCHOR_HOURS) {
    if (Math.floor(ageHours) >= a) anchor = a;
  }
  return anchor;
}

export class BiliRadarStore {
  private readonly rootDir: string;
  private readonly fs: StoreFs;

  private creators = new Map<string, Creator>(); // mid -> creator
  private contents = new Map<string, Content>(); // bvid -> content
  private samplesByBvid = new Map<string, MetricSample[]>();
  private recentSignals: BurstSignal[] = [];
  private titleIndex = new BigramIndex();

  constructor(rootDir: string, fs: StoreFs) {
    this.rootDir = rootDir;
    this.fs = fs;
  }

  load(): void {
    this.fs.mkdirs(this.rootDir);
    this.creators = new Map();
    this.contents = new Map();
    this.samplesByBvid = new Map();
    this.recentSignals = [];
    this.titleIndex = new BigramIndex();

    if (this.fs.exists(this.creatorsPath())) {
      try {
        const parsed = JSON.parse(this.fs.readTextFile(this.creatorsPath())) as Creator[];
        for (const c of parsed) this.creators.set(c.mid, c);
      } catch {
        /* creators.json 损坏 → 视为空表，upsert 时重建 */
      }
    }
    if (this.fs.exists(this.contentsPath())) {
      const { items } = parseJsonl<Content>(this.fs.readTextFile(this.contentsPath()));
      for (const c of items) {
        // 形状防御：半行/缺字段的 JSONL 不至于炸掉索引与后续逻辑
        if (!c || typeof c.bvid !== 'string' || c.bvid.length === 0) continue;
        if (typeof c.title !== 'string') c.title = '';
        if (typeof c.description !== 'string') c.description = '';
        if (typeof c.publishedAt !== 'string') c.publishedAt = new Date(0).toISOString();
        if (!this.contents.has(c.bvid)) this.titleIndex.add(c.bvid, c.title);
        this.contents.set(c.bvid, c); // 同 bvid 以后写的为准
      }
    }
    if (this.fs.exists(this.samplesPath())) {
      const { items } = parseJsonl<MetricSample>(this.fs.readTextFile(this.samplesPath()));
      for (const s of items) {
        // 形状防御：缺 anchor/时间的脏行丢弃（anchor 必须是合法档位）
        if (
          !s ||
          typeof s.bvid !== 'string' ||
          typeof s.sampledAt !== 'string' ||
          !(AGE_ANCHOR_HOURS as readonly number[]).includes(s.anchor)
        ) {
          continue;
        }
        const list = this.samplesByBvid.get(s.bvid) ?? [];
        const idx = list.findIndex((x) => x.anchor === s.anchor);
        if (idx >= 0) {
          const prev = list[idx];
          if (prev && prev.sampledAt <= s.sampledAt) list[idx] = s; // 保留最新
        } else {
          list.push(s);
        }
        this.samplesByBvid.set(s.bvid, list);
      }
    }
    if (this.fs.exists(this.signalsPath())) {
      const { items } = parseJsonl<BurstSignal>(this.fs.readTextFile(this.signalsPath()));
      this.recentSignals = items.slice(-500); // 内存只留最近 500 条
    }
  }

  // ─── creators ─────────────────────────────────────

  listCreators(): Creator[] {
    return [...this.creators.values()].sort((a, b) => a.mid.localeCompare(b.mid));
  }

  getCreator(mid: string): Creator | undefined {
    return this.creators.get(mid);
  }

  upsertCreator(creator: Creator): void {
    this.creators.set(creator.mid, creator);
    this.fs.writeTextFile(this.creatorsPath(), `${JSON.stringify(this.listCreators())}\n`);
  }

  // ─── contents ─────────────────────────────────────

  /** 新投稿入库；bvid 已存在 → 忽略返回 false。 */
  addContent(content: Content): boolean {
    if (this.contents.has(content.bvid)) return false;
    this.contents.set(content.bvid, content);
    this.titleIndex.add(content.bvid, content.title);
    this.fs.appendFile(this.contentsPath(), `${JSON.stringify(content)}\n`);
    return true;
  }

  contentCount(): number {
    return this.contents.size;
  }

  listContents(predicate?: (c: Content) => boolean): Content[] {
    const all = [...this.contents.values()];
    all.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    return predicate ? all.filter(predicate) : all;
  }

  getContent(bvid: string): Content | undefined {
    return this.contents.get(bvid);
  }

  /** 该 UP 主的投稿（最新在前）。 */
  contentsOfCreator(mid: string): Content[] {
    return [...this.contents.values()]
      .filter((c) => c.creatorMid === mid)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  }

  // ─── samples ──────────────────────────────────────

  /** 采样写入：同 anchor 重采以最新覆盖（内存），历史行保留在文件（审计）。 */
  addSample(sample: MetricSample): void {
    const list = this.samplesByBvid.get(sample.bvid) ?? [];
    const idx = list.findIndex((x) => x.anchor === sample.anchor);
    if (idx >= 0) list[idx] = sample;
    else list.push(sample);
    this.samplesByBvid.set(sample.bvid, list);
    this.fs.appendFile(this.samplesPath(), `${JSON.stringify(sample)}\n`);
  }

  samplesOf(bvid: string): MetricSample[] {
    return [...(this.samplesByBvid.get(bvid) ?? [])].sort((a, b) => a.anchor - b.anchor);
  }

  /**
   * 需要回访的内容清单（按到期先后排序）。
   *   停采线：发布 78h（72h 档 + 6h 完成窗口）后不再回访。
   *   到期：最近缺档已打开采样窗口。nextDueAt 用「缺档上界的完成容差点」：
   *   发布 + missing*1h + (下一档-当前档)*0.5h —— 采样窗口打开即尽快补，
   *   同时给刚发布的内容留半档间隔，避免 2h 档前后过度密集请求。
   */
  revisitableContents(now: Date, cap: number): RevisitPlanItem[] {
    const due: RevisitPlanItem[] = [];
    const nowMs = now.getTime();
    for (const content of this.contents.values()) {
      const ageHours = ageHoursBetween(content.publishedAt, nowMs);
      if (ageHours > MAX_REVISIT_AGE_HOURS) continue;
      const reachable = AGE_ANCHOR_HOURS.filter((a) => Math.floor(ageHours) >= a);
      const covered = new Set((this.samplesByBvid.get(content.bvid) ?? []).map((s) => s.anchor));
      const missing = reachable.filter((a) => !covered.has(a));
      if (missing.length === 0) continue;
      const next = anchorOf(ageHours);
      const anchorsDone = AGE_ANCHOR_HOURS.filter((a) => covered.has(a));
      const maxDone = anchorsDone.length > 0 ? Math.max(...anchorsDone) : 0;
      const anchorStride = (next ?? maxDone + 2) - maxDone;
      const dueAt = new Date(
        new Date(content.publishedAt).getTime() +
          missing[0]! * 3600_000 +
          Math.max(anchorStride, 1) * 0.5 * 3600_000,
      );
      due.push({ content, missingAnchors: missing, nextDueAt: dueAt });
    }
    due.sort((a, b) => a.nextDueAt.getTime() - b.nextDueAt.getTime());
    return due.slice(0, cap);
  }

  // ─── signals ──────────────────────────────────────

  appendSignal(signal: BurstSignal): void {
    this.recentSignals.push(signal);
    if (this.recentSignals.length > 500)
      this.recentSignals.splice(0, this.recentSignals.length - 500);
    this.fs.appendFile(this.signalsPath(), `${JSON.stringify(signal)}\n`);
  }

  listSignals(sinceIso: string | null): BurstSignal[] {
    return sinceIso
      ? this.recentSignals.filter((s) => s.computedAt >= sinceIso)
      : [...this.recentSignals];
  }

  // ─── 检索 ─────────────────────────────────────────

  searchContents(query: string, limit: number): ContentWithMetrics[] {
    const hits = this.titleIndex.candidates(query);
    const q = query.toLowerCase();
    const out: ContentWithMetrics[] = [];
    const sorted = [...hits]
      .map((bvid) => this.contents.get(bvid))
      .filter((c): c is Content => c !== undefined)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    for (const content of sorted) {
      // 2-gram 是召回；标题/描述子串是确认（短查询必须确认，长查询 gram 覆盖已足够）
      const hay = `${content.title}\n${content.description}`.toLowerCase();
      const needConfirm = q.length <= 6;
      if (needConfirm && !hay.includes(q)) continue;
      out.push({ content, samples: this.samplesOf(content.bvid) });
      if (out.length >= limit) break;
    }
    return out;
  }

  // ─── 内部 ─────────────────────────────────────────

  private creatorsPath(): string {
    return joinPath(this.rootDir, CREATORS_FILE);
  }
  private contentsPath(): string {
    return joinPath(this.rootDir, CONTENTS_FILE);
  }
  private samplesPath(): string {
    return joinPath(this.rootDir, SAMPLES_FILE);
  }
  private signalsPath(): string {
    return joinPath(this.rootDir, SIGNALS_FILE);
  }
}

/** 极简 join（避免引 node:path 造成测试 mock 负担；目录恒为 forward slash 可接受）。 */
function joinPath(dir: string, file: string): string {
  return dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${file}` : `${dir}/${file}`;
}
