// P2 — Stable Memory Pack 编译器 / 发布器（§9.2–§9.5）
//
//   目标：把「值得常驻」的记忆编译成一段确定性的文本，放进 cache 前缀；
//        通过 epoch 发布把「记忆自更新」与「前缀缓存稳定」解耦。
//
//   不变量：
//     1) run 内 pack 冻结（由 runtime 缓存 snapshot；本服务不感知 run 边界）
//     2) 同一内容 → 同一 contentHash → 不重复发布、不 bump version
//     3) 渲染不含时间戳 / 随机序；条目按 pinned → project → longterm → 分数 → id 排序
//     4) 发布有 delta 门槛：新增/删除 < 3 条且 token 差 < 200 时，新记忆只走 Volatile Slice
//     5) 只有 pinned 新增/删除或内容变更时立即发布（避免关键记忆延迟）

import type { IsoTimestamp, MemoryEntry, MemoryId, MemoryScope } from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import { estimateCharsToTokens } from '@shanhai/providers';
import type {
  MemoryPackRecord,
  MemoryPackRepository,
  MemorySearchRepository,
} from '@shanhai/storage';
import { estimateEntryTokens, renderMemoryBlock } from './memory-injector.ts';

export const MEMORY_PACK_COMPILER_VERSION = 'memory-pack@v1';

export interface MemoryPackConfig {
  // 双上限：取更小值生效（128k 窗口下 pack 不应线性膨胀）
  maxTokens: number;
  maxEntries: number;
  minConfidence: number;
  minDeltaEntries: number;
  minDeltaTokens: number;
  // epoch：空闲超过该时长才考虑刷新（与 provider cache TTL 对齐）
  idleRefreshMs: number;
  // epoch：每 N 个 run 最多考虑一次刷新
  maxRunsBetweenPublish: number;
}

export const DEFAULT_MEMORY_PACK_CONFIG: MemoryPackConfig = {
  maxTokens: 1200,
  maxEntries: 20,
  minConfidence: 0.6,
  minDeltaEntries: 3,
  minDeltaTokens: 200,
  idleRefreshMs: 10 * 60 * 1000,
  maxRunsBetweenPublish: 10,
};

export interface MemoryPackSnapshot {
  id: string;
  scopeKey: string;
  version: number;
  contentHash: string;
  renderedBlock: string;
  tokens: number;
  entryIds: MemoryId[];
  publishedAt: IsoTimestamp;
  // 用户回滚锁定的版本（自动 epoch 不覆盖）
  pinned: boolean;
}

export interface EnsurePackInput {
  scopeKey: string;
  scope: MemoryScope;
  sessionId: string;
  runId?: string;
  // 手动刷新：忽略 delta 门槛，但仍跳过「内容完全没变」
  force?: boolean;
}

export interface CompiledPack {
  entries: MemoryEntry[];
  contentHash: string;
  body: string;
  tokens: number;
}

interface PackCheckState {
  lastRunId: string;
  runs: number;
  lastCheckedAtMs: number;
  lastCheckedSession: string | null;
}

export interface MemoryPackServiceDeps {
  repo: MemoryPackRepository;
  search: MemorySearchRepository;
  now?: () => Date;
  config?: Partial<MemoryPackConfig>;
}

export class MemoryPackService {
  private readonly repo: MemoryPackRepository;
  private readonly search: MemorySearchRepository;
  private readonly now: () => Date;
  private readonly config: MemoryPackConfig;
  private readonly states = new Map<string, PackCheckState>();

  constructor(deps: MemoryPackServiceDeps) {
    this.repo = deps.repo;
    this.search = deps.search;
    this.now = deps.now ?? (() => new Date());
    this.config = { ...DEFAULT_MEMORY_PACK_CONFIG, ...(deps.config ?? {}) };
  }

  /**
   * 取得「本 run 应使用的 pack」。
   *   - 非 epoch：直接返回当前 published，不编译
   *   - epoch：编译 → delta 门槛判断 → 发布或保持
   *   - 条目清空：下线当前 pack
   */
  ensurePack(input: EnsurePackInput): MemoryPackSnapshot | null {
    const current = this.repo.getPublished(input.scopeKey);
    const nowMs = this.now().getTime();
    const runId = input.runId ?? `session:${input.sessionId}`;
    const state = this.states.get(input.scopeKey) ?? {
      lastRunId: '',
      runs: 0,
      lastCheckedAtMs: 0,
      lastCheckedSession: null,
    };
    if (state.lastRunId !== runId) {
      state.runs += 1;
      state.lastRunId = runId;
    }
    this.states.set(input.scopeKey, state);

    // P4 修复：回滚锁定。用户回滚到旧版本后，自动 epoch（新 session / 空闲 / 10 run）
    //   不得重新发布新内容，否则回滚会在下一次会话被静默撤销。
    //   只有显式「刷新 Pack」（force=true）才解除锁定并发布新版本。
    if (current?.pinned && input.force !== true) {
      state.lastCheckedAtMs = nowMs;
      return toSnapshot(current);
    }

    const idleAnchor = Math.max(
      current ? Date.parse(current.publishedAt) : 0,
      state.lastCheckedAtMs,
    );
    const idle = current === null || nowMs - idleAnchor >= this.config.idleRefreshMs;
    const newSession =
      state.lastCheckedSession !== input.sessionId &&
      (current === null || current.publishedSessionId !== input.sessionId);
    const runBoundary = state.runs >= this.config.maxRunsBetweenPublish;
    const epoch = current === null || input.force === true || idle || newSession || runBoundary;
    if (!epoch) return current ? toSnapshot(current) : null;

    // 本次 epoch 已消费：记录检查时间 / 会话，重置 run 计数，避免每轮重复编译
    state.lastCheckedAtMs = nowMs;
    state.lastCheckedSession = input.sessionId;
    state.runs = 0;

    const next = this.compile(input.scopeKey, input.scope);
    if (!next) {
      if (current) this.repo.retirePublished(input.scopeKey);
      return null;
    }
    // 内容没变：不发布、不 bump version（也就不会改动 cache 前缀）
    if (current && next.contentHash === current.contentHash) return toSnapshot(current);

    if (current && input.force !== true) {
      const decision = shouldPublish(current, next, this.config);
      if (!decision.publish) return toSnapshot(current);
    }

    // 版本号从历史最大值 +1（不能只看当前 published：retired 版本占用唯一索引）
    const version = this.repo.nextVersion(input.scopeKey);
    const id = sha256Hex(
      `${input.scopeKey}|${MEMORY_PACK_COMPILER_VERSION}|${next.contentHash}|v${version}`,
    );
    const renderedText = renderPackText(next.body, version, next.contentHash);
    const record = this.repo.publish({
      id,
      scopeKey: input.scopeKey,
      version,
      contentHash: next.contentHash,
      entries: next.entries.map((e) => ({ id: e.id, contentHash: sha256Hex(e.content) })),
      renderedText,
      tokens: estimateCharsToTokens(renderedText),
      // 手动刷新不改变「上次发布的会话」，避免把下一次真实 run 误判成新 session
      publishedSessionId:
        input.force === true && current?.publishedSessionId
          ? current.publishedSessionId
          : input.sessionId,
      compiledAt: this.now().toISOString() as IsoTimestamp,
      publishedAt: this.now().toISOString() as IsoTimestamp,
    });
    return toSnapshot(record);
  }

  // 手动「整理记忆」入口：忽略 delta 门槛；内容没变时仍是 no-op
  refresh(input: Omit<EnsurePackInput, 'force'>): MemoryPackSnapshot | null {
    return this.ensurePack({ ...input, force: true });
  }

  getPublished(scopeKey: string): MemoryPackSnapshot | null {
    const record = this.repo.getPublished(scopeKey);
    return record ? toSnapshot(record) : null;
  }

  // P4：UI 预览 —— 按「下一次发布会生成的版本号」渲染，但不落库
  preview(
    scopeKey: string,
    scope: MemoryScope,
  ): {
    version: number;
    renderedBlock: string;
    tokens: number;
    entryIds: MemoryId[];
    contentHash: string;
  } | null {
    const next = this.compile(scopeKey, scope);
    if (!next) return null;
    const version = this.repo.nextVersion(scopeKey);
    const renderedBlock = renderPackText(next.body, version, next.contentHash);
    return {
      version,
      renderedBlock,
      tokens: estimateCharsToTokens(renderedBlock),
      entryIds: next.entries.map((e) => e.id),
      contentHash: next.contentHash,
    };
  }

  // P4：回滚到历史版本（不新建版本，直接把旧版本重新置为 published）
  rollback(scopeKey: string, version: number): MemoryPackSnapshot | null {
    const record = this.repo.activate(scopeKey, version);
    return record ? toSnapshot(record) : null;
  }

  // 供 UI 审计 / 回滚：历史版本
  listVersions(scopeKey: string, limit = 20): MemoryPackRecord[] {
    return this.repo.list(scopeKey, limit);
  }

  private compile(scopeKey: string, scope: MemoryScope): CompiledPack | null {
    const candidates = this.search.listCandidates({
      layers: ['longterm', 'project'],
      scope,
      statuses: ['pinned', 'active'],
      limit: 500,
    });
    const eligible = candidates.filter(
      (e) =>
        // pinned 是用户的显式决定：即使 confidence 还是默认 0.5，也必须进 Pack
        (e.status === 'pinned' || e.confidence >= this.config.minConfidence) &&
        e.content.trim().length > 0,
    );
    eligible.sort(comparePackEntries);

    const selected: MemoryEntry[] = [];
    let used = 0;
    for (const entry of eligible) {
      const pinned = entry.status === 'pinned';
      // 非 pinned 受 maxEntries 限制；pinned 只受 token 预算限制
      if (!pinned && selected.length >= this.config.maxEntries) break;
      const cost = estimateEntryTokens(entry) + 8; // + tag / 换行 / 分组注释的余量
      if (used + cost > this.config.maxTokens) break;
      selected.push(entry);
      used += cost;
    }
    if (selected.length === 0) return null;

    const body = stripMemoryWrapper(renderMemoryBlock(selected));
    const refs = selected.map((e) => `${e.id}:${sha256Hex(e.content)}`);
    const contentHash = sha256Hex(`${scopeKey}|${MEMORY_PACK_COMPILER_VERSION}|${refs.join('|')}`);
    const tokens = estimateCharsToTokens(renderPackText(body, 1, contentHash));
    return { entries: selected, contentHash, body, tokens };
  }
}

// ─── helpers ─────────────────────────────────────────
export function renderPackText(body: string, version: number, contentHash: string): string {
  const header = `<!-- memory-pack v${version} hash=${contentHash.slice(0, 8)} -->`;
  return `<memory_pack>\n${header}\n${body}\n</memory_pack>`;
}

function stripMemoryWrapper(block: string): string {
  return block
    .replace(/^<memory>\n?/, '')
    .replace(/\n?<\/memory>\s*$/, '')
    .trimEnd();
}

function comparePackEntries(a: MemoryEntry, b: MemoryEntry): number {
  const pa = a.status === 'pinned' ? 0 : 1;
  const pb = b.status === 'pinned' ? 0 : 1;
  if (pa !== pb) return pa - pb;
  const la = layerRank(a);
  const lb = layerRank(b);
  if (la !== lb) return la - lb;
  // P3：高 utility 的经验优先进入常驻包
  const ua = a.utility ?? 0.5;
  const ub = b.utility ?? 0.5;
  if (ua !== ub) return ub - ua;
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function layerRank(e: MemoryEntry): number {
  return e.layer === 'project' ? 0 : 1;
}

function toSnapshot(record: MemoryPackRecord): MemoryPackSnapshot {
  return {
    id: record.id,
    scopeKey: record.scopeKey,
    version: record.version,
    contentHash: record.contentHash,
    renderedBlock: record.renderedText,
    tokens: record.tokens,
    entryIds: record.entries.map((e) => e.id as MemoryId),
    publishedAt: record.publishedAt,
    pinned: record.pinned,
  };
}

// 发布门槛判定：
//   * pinned 新增 / 删除 → 立即发布（关键记忆不能等 10 个 run）
//   * 内容变更（同 id 不同 hash）→ 立即发布（避免 pack 里留旧结论）
//   * 普通新增/删除：达到 3 条或 token 差 ≥200 才发布
export function shouldPublish(
  current: MemoryPackRecord,
  next: CompiledPack,
  config: Pick<MemoryPackConfig, 'minDeltaEntries' | 'minDeltaTokens'>,
): { publish: boolean; added: number; removed: number; changed: number; addedPinned: boolean } {
  const oldMap = new Map(current.entries.map((e) => [e.id, e.contentHash]));
  const newMap = new Map<string, string>();
  for (const entry of next.entries) newMap.set(entry.id, sha256Hex(entry.content));
  let added = 0;
  let removed = 0;
  let changed = 0;
  let addedPinned = false;
  for (const [id, hash] of newMap) {
    const old = oldMap.get(id);
    if (old === undefined) {
      added += 1;
      const entry = next.entries.find((e) => e.id === id);
      if (entry?.status === 'pinned') addedPinned = true;
    } else if (old !== hash) {
      changed += 1;
    }
  }
  for (const id of oldMap.keys()) {
    if (!newMap.has(id)) removed += 1;
  }
  const tokenDelta = Math.abs(next.tokens - current.tokens);
  const publish =
    addedPinned ||
    changed > 0 ||
    added + removed >= config.minDeltaEntries ||
    tokenDelta >= config.minDeltaTokens;
  return { publish, added, removed, changed, addedPinned };
}
