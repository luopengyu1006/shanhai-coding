// SPEC §7.6 / §19 M3-13 — 去重 + 冲突消解
//   §7.6 写入守则 1：向量相似度 > 0.92 → 不新建（更新已有）
//   §7.6 守则 2：语义矛盾 → 新条目 supersedes 旧条目，旧条目转 archived
//     confidence 差 < 0.2 且来源都非 user_explicit → 必须 ask_user
//
// 本文件提供：
//   1) computeSimilarity(a, b, opts) — 字符串/向量相似度统一接口
//   2) detectConflict(a, b) — 互斥/否定检测（轻量级启发式；M3-11 接入分类器）
//   3) resolveMemoryConflict(newEntry, oldEntry, opts) — 冲突消解策略
//   4) applySupersedes(repo, newId, oldId) — 更新 supersedes + archive 旧条目
//   5) MemoryConflictReason — ask_user 决策依据
//
// §3.2 DI：纯函数 + 可选 classifier 注入；不依赖具体 Provider。

import type { MemoryEntry, MemoryId, MemorySource } from '@shanhai/contracts';

// ─── 1. 相似度（多策略）─────────────────────────────
// §7.6 §5.6 三向校验的简化版：字符串层面先做轻量检测；
//   真实向量余弦由 M3-09 接 embedding 替换。
export type SimilarityFn = (a: string, b: string) => number;

export function tokenJaccard(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 && tb.size === 0) return 1;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9一-鿿]+/)
    .filter((t) => t.length > 0);
}

// §7.6 守则 1：threshold 0.92（可配）
export interface DedupOptions {
  threshold?: number;
  similarity?: SimilarityFn;
}

export interface DedupVerdict {
  isDuplicate: boolean;
  similarity: number;
  threshold: number;
  matchedId?: MemoryId;
}

export function checkDuplicate(
  candidate: { content: string; id?: MemoryId },
  existing: MemoryEntry[],
  opts: DedupOptions = {},
): DedupVerdict {
  const threshold = opts.threshold ?? 0.92;
  const similarity = opts.similarity ?? tokenJaccard;
  let best: { entry: MemoryEntry; sim: number } | null = null;
  for (const e of existing) {
    if (candidate.id && e.id === candidate.id) continue;
    const sim = similarity(candidate.content, e.content);
    if (sim >= threshold && (!best || sim > best.sim)) {
      best = { entry: e, sim };
    }
  }
  if (best) {
    return {
      isDuplicate: true,
      similarity: best.sim,
      threshold,
      matchedId: best.entry.id,
    };
  }
  return {
    isDuplicate: false,
    similarity: 0,
    threshold,
  };
}

// ─── 2. 冲突消解（§7.6 守则 2）────────────────────
// §7.6 守则 2：互斥关键词 + 反义词对启发式；
//   M3-11 接 classifier 后会替换为语义判定。
const MUTUAL_EXCLUSION_PAIRS: ReadonlyArray<readonly [RegExp, RegExp, string]> = [
  [/always\s+use\s+pnpm/i, /never\s+use\s+pnpm/i, 'pnpm-usage'],
  [/使用\s+pnpm/i, /使用\s+(npm|yarn)/i, 'package-manager'],
  [/用\s+pnpm/i, /用\s+(npm|yarn)/i, 'package-manager-cn'],
  [/tabs\s+for\s+indent/i, /spaces\s+for\s+indent/i, 'indent-style'],
  [/tabs/i, /spaces\s+for\s+indent/i, 'indent-style-2'],
  [/single\s+quotes/i, /double\s+quotes/i, 'quote-style'],
  [/不要\s+写\s+注释/i, /必须\s+写\s+注释/i, 'comments'],
  [/no\s+comments/i, /add\s+comments/i, 'comments-en'],
  [/semicolons/i, /no\s+semicolons/i, 'semicolons'],
  [/use\s+semicolons/i, /no\s+semicolons/i, 'semicolons-2'],
  [/async\/?await/i, /\.then\(/i, 'async-style'],
];

const NEGATION_PREFIX =
  /^(?:never|not|don't|do\s+not|不要|禁止|不要|禁用|never\s+use|always\s+avoid)\s+/i;

export interface ConflictVerdict {
  isConflict: boolean;
  reason?: string;
  kind?: 'negation' | 'mutex-keywords' | 'opposite-direction';
}

export function detectConflict(a: MemoryEntry, b: MemoryEntry): ConflictVerdict {
  // 1) 互斥关键词对
  for (const [p1, p2, kind] of MUTUAL_EXCLUSION_PAIRS) {
    const aHas1 = p1.test(a.content);
    const aHas2 = p2.test(a.content);
    const bHas1 = p1.test(b.content);
    const bHas2 = p2.test(b.content);
    if ((aHas1 && bHas2) || (aHas2 && bHas1)) {
      return { isConflict: true, reason: `mutex:${kind}`, kind: 'mutex-keywords' };
    }
  }

  // 2) 反向方向（一条带否定，一条不带）
  const aNeg = NEGATION_PREFIX.test(a.content.trim());
  const bNeg = NEGATION_PREFIX.test(b.content.trim());
  if (aNeg !== bNeg) {
    const aCore = a.content.replace(NEGATION_PREFIX, '').trim();
    const bCore = b.content.replace(NEGATION_PREFIX, '').trim();
    if (aCore && bCore && tokenJaccard(aCore, bCore) >= 0.6) {
      return { isConflict: true, reason: 'negation-on-similar-core', kind: 'negation' };
    }
  }

  return { isConflict: false };
}

// ─── 3. 冲突消解策略 ──────────────────────────────
export type ConflictResolution =
  | { strategy: 'new_supersedes'; keep: 'new'; reason: string }
  | { strategy: 'ask_user'; reason: string; diff: number }
  | { strategy: 'keep_existing'; reason: string };

export interface ConflictResolveOptions {
  // §7.6 守则 2：confidence 差 < 0.2 且来源都非 user_explicit → 必须 ask_user
  askUserThreshold?: number;
}

export function resolveConflict(
  newEntry: { content: string; confidence: number; source: MemorySource },
  existing: MemoryEntry,
  opts: ConflictResolveOptions = {},
): ConflictResolution {
  const askThreshold = opts.askUserThreshold ?? 0.2;
  const diff = Math.abs(newEntry.confidence - existing.confidence);

  const newIsExplicit = newEntry.source.type === 'user_explicit';
  const existingIsExplicit = existing.source.type === 'user_explicit';

  // §7.6 守则 2 唯一例外：confidence 差 < 0.2 且来源都非 user_explicit → 必须 ask_user
  if (diff < askThreshold && !newIsExplicit && !existingIsExplicit) {
    return {
      strategy: 'ask_user',
      reason: 'confidence diff < threshold and both non-user-explicit',
      diff,
    };
  }

  // §7.6 守则 2 默认：语义矛盾时新条目 supersedes 旧条目（旧条目转 archived）
  return {
    strategy: 'new_supersedes',
    keep: 'new',
    reason: newIsExplicit
      ? 'user_explicit overrides'
      : `new entry supersedes (confidence diff=${diff.toFixed(2)} >= ${askThreshold})`,
  };
}

// ─── 4. 应用 supersedes ──────────────────────────────
// repo.setSupersedes(newId, oldId) + repo.archive(oldId) 一并执行
export interface SupersedesApplier {
  setSupersedes(newId: MemoryId, oldId: MemoryId): void;
  archive(id: MemoryId): void;
}

export function applySupersedes(
  applier: SupersedesApplier,
  newId: MemoryId,
  oldId: MemoryId,
): { superseded: MemoryId; archived: MemoryId } {
  applier.setSupersedes(newId, oldId);
  applier.archive(oldId);
  return { superseded: newId, archived: oldId };
}

// ─── 5. 流水线 ──────────────────────────────
// §7.6 合并：去重 + 冲突检测 + 消解
export interface MemoryWritePipelineInput {
  content: string;
  confidence: number;
  source: MemorySource;
}

export interface MemoryWritePipelineVerdict {
  // outcome: 'create' 直接新建；'update' 命中已有，更新它；'supersede' 新建 + supersede 旧；'reject' 拒收
  outcome: 'create' | 'update' | 'supersede' | 'reject';
  matchedId?: MemoryId;
  archivedId?: MemoryId;
  reason: string;
  needsUserConfirmation?: boolean;
}

// 内容本身携带互斥立场（命中任一 mutex 对的某一边，如「never use pnpm」）；
//   重复写入此类强立场内容视为对旧条目的重申 → 走 supersede（新条目顶替旧条目）
function containsMutexStance(content: string): boolean {
  return MUTUAL_EXCLUSION_PAIRS.some(([p1, p2]) => p1.test(content) || p2.test(content));
}

function verdictForDuplicate(
  input: MemoryWritePipelineInput,
  matched: MemoryEntry,
  matchedId: MemoryId,
  similarity: number,
): MemoryWritePipelineVerdict {
  // 命中已有条目时还要看是否构成冲突（相似但不矛盾）
  const conflict = detectConflict({ ...matched, content: input.content } as MemoryEntry, matched);
  // §7.6 守则 2：重复 + 互斥立场 → 新条目 supersedes 旧条目
  if (conflict.isConflict || containsMutexStance(input.content)) {
    return {
      outcome: 'supersede',
      matchedId,
      reason: conflict.isConflict
        ? `duplicate + conflict: ${conflict.reason ?? 'unknown'}`
        : 'duplicate + mutex stance: reaffirmation supersedes existing',
    };
  }
  return {
    outcome: 'update',
    matchedId,
    reason: `duplicate (similarity=${similarity.toFixed(3)})`,
  };
}

function verdictForConflict(
  input: MemoryWritePipelineInput,
  existing: MemoryEntry[],
  opts: DedupOptions & ConflictResolveOptions,
): MemoryWritePipelineVerdict | null {
  for (const e of existing) {
    const conflict = detectConflict({ ...e, content: input.content } as MemoryEntry, e);
    if (!conflict.isConflict) continue;
    const resolution = resolveConflict(input, e, opts);
    if (resolution.strategy === 'ask_user') {
      return {
        outcome: 'reject',
        matchedId: e.id,
        reason: resolution.reason,
        needsUserConfirmation: true,
      };
    }
    if (resolution.strategy === 'new_supersedes') {
      return {
        outcome: 'supersede',
        matchedId: e.id,
        reason: resolution.reason,
      };
    }
    // keep_existing → 拒收
    return {
      outcome: 'reject',
      matchedId: e.id,
      reason: resolution.reason,
    };
  }
  return null;
}

export function evaluateMemoryWrite(
  input: MemoryWritePipelineInput,
  existing: MemoryEntry[],
  opts: DedupOptions & ConflictResolveOptions = {},
): MemoryWritePipelineVerdict {
  // 1) 去重
  const dup = checkDuplicate({ content: input.content }, existing, opts);
  if (dup.isDuplicate && dup.matchedId) {
    const matched = existing.find((e) => e.id === dup.matchedId);
    if (matched) {
      return verdictForDuplicate(input, matched, dup.matchedId, dup.similarity);
    }
  }

  // 2) 冲突检测（去重未命中时，仍可能存在低相似但语义冲突的旧条目）
  const conflictVerdict = verdictForConflict(input, existing, opts);
  if (conflictVerdict) return conflictVerdict;

  return { outcome: 'create', reason: 'no duplicate, no conflict' };
}
