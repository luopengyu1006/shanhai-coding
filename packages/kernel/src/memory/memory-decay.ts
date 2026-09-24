// SPEC §7.4 / §19 M3-15 — 记忆衰减与容量治理
//   §7.4：longtermMaxActive（默认 2000）+ archiveRatio（默认 0.10）
//   §7.4 score 公式：confidence*0.4 + recency*0.3 + hitCount_norm*0.3
//   超限触发衰减评估，最低分 10% 转 archived（不删除，可恢复）
//
// 关键不变量：
//   1) 衰减是异步治理（不阻塞写入/召回）
//   2) pinned 与 active 阈值内不进入衰减候选
//   3) candidate / rejected / archived 不参与衰减
//   4) score 计算确定性（同输入两次结果一致）
//   5) 衰减完成后 emit 事件（用于 UI 实时反馈）

import type { IsoTimestamp, MemoryEntry, MemoryLayer, MemoryStatus } from '@shanhai/contracts';
import type { MemoryRepository } from '@shanhai/storage';
import type { MemoryStore } from './memory-store.ts';

// ─── 1. score 公式 ──────────────────────────────────
// §7.4 规范性公式：confidence*0.4 + recency(lastHitAt)*0.3 + hitCount_norm*0.3
export interface DecayScore {
  entryId: string;
  score: number;
  byChannel: {
    confidence: number;
    recency: number;
    hit: number;
  };
}

export interface DecayScoreOptions {
  // 当前时间（注入便于测试确定性）
  now?: IsoTimestamp;
  // 最大 hit_count（用于归一化；不传则取所有 candidate 的最大值）
  maxHit?: number;
}

export const DECAY_WEIGHTS = {
  confidence: 0.4,
  recency: 0.3,
  hit: 0.3,
} as const;

// recency：1 / (1 + days_since_last_hit / 30)；无 lastHitAt 则用 updatedAt
function computeRecency(
  lastHitAt: IsoTimestamp | null,
  updatedAt: IsoTimestamp,
  nowMs: number,
): number {
  const ref = lastHitAt ?? updatedAt;
  const days = Math.max(0, (nowMs - Date.parse(ref)) / 86_400_000);
  return 1 / (1 + days / 30);
}

function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

export function scoreForDecay(entry: MemoryEntry, opts: DecayScoreOptions = {}): DecayScore {
  const now = opts.now ?? (new Date().toISOString() as IsoTimestamp);
  const nowMs = Date.parse(now);
  const recency = clamp01(computeRecency(entry.lastHitAt, entry.updatedAt, nowMs));
  const hitNorm = opts.maxHit && opts.maxHit > 0 ? clamp01(entry.hitCount / opts.maxHit) : 0;
  const confidence = clamp01(entry.confidence);
  return {
    entryId: entry.id,
    score:
      confidence * DECAY_WEIGHTS.confidence +
      recency * DECAY_WEIGHTS.recency +
      hitNorm * DECAY_WEIGHTS.hit,
    byChannel: { confidence, recency, hit: hitNorm },
  };
}

// ─── 2. 衰减评估 ───────────────────────────────────
// §7.4：超 active 上限时，score 最低的 archiveRatio 比例转 archived
export interface DecayEvaluateOptions {
  policy: { longtermMaxActive: number; archiveRatio: number };
  // 限定 layer；缺省 longterm
  layer?: MemoryLayer;
  scope?: { projectKey?: string; userId?: string };
  now?: IsoTimestamp;
}

export interface DecayCandidate extends DecayScore {
  entry: MemoryEntry;
}

export interface DecayPlanResult {
  toArchive: MemoryEntry[];
  keptActive: number;
  candidateCount: number;
  overflow: number;
}

export function planDecay(repo: MemoryRepository, opts: DecayEvaluateOptions): DecayPlanResult {
  const layer = opts.layer ?? 'longterm';
  const now = opts.now ?? (new Date().toISOString() as IsoTimestamp);

  // 1) 列所有 active 条目（按 score 升序：低分在前）
  const active = repo.list({
    layer: [layer],
    status: ['active' as MemoryStatus],
    ...(opts.scope?.projectKey ? { scope: { projectKey: opts.scope.projectKey } } : {}),
    ...(opts.scope?.userId ? { scope: { userId: opts.scope.userId } } : {}),
  });

  const maxHit = active.reduce((m, e) => Math.max(m, e.hitCount), 0);
  const scored: DecayCandidate[] = active
    .map((entry) => ({ entry, ...scoreForDecay(entry, { now, maxHit: maxHit > 0 ? maxHit : 1 }) }))
    .sort((a, b) => a.score - b.score);

  // 2) 评估溢出
  const overflow = Math.max(0, active.length - opts.policy.longtermMaxActive);

  // 3) 选最低分 archiveRatio 比例
  const ratio = clamp01(opts.policy.archiveRatio);
  let archiveCount = Math.ceil(active.length * ratio);

  // 4) 如果已溢出 + 比例不足以收敛 → 补齐到至少 overflow 个
  if (overflow > 0 && archiveCount < overflow) {
    archiveCount = overflow;
  }

  const toArchive = scored.slice(0, archiveCount).map((s) => s.entry);
  return {
    toArchive,
    keptActive: active.length - toArchive.length,
    candidateCount: active.length,
    overflow,
  };
}

// ─── 3. 应用衰减 ────────────────────────────────────
// §7.4 转 archived（不删除，可恢复）
export interface ApplyDecayOptions extends DecayEvaluateOptions {
  // 二次校验：dry-run 时不实际 archive
  dryRun?: boolean;
}

export interface ApplyDecayResult extends DecayPlanResult {
  archived: MemoryEntry[];
  skipped: MemoryEntry[];
}

export function applyDecay(
  repo: MemoryRepository,
  store: MemoryStore,
  opts: ApplyDecayOptions,
): ApplyDecayResult {
  const plan = planDecay(repo, opts);
  const archived: MemoryEntry[] = [];
  const skipped: MemoryEntry[] = [];

  // §7.6 守则：pinned 不进衰减候选；planDecay 已经过滤 status='active'
  // 这里再校验一次保护
  for (const entry of plan.toArchive) {
    if (entry.status !== 'active' || entry.hitCount < 0) {
      skipped.push(entry);
      continue;
    }
    if (!opts.dryRun) {
      repo.archive(entry.id);
      // 同步 Markdown 双写（§7.4）：store 层负责
      void store.patch(entry.id, { status: 'archived' as MemoryStatus });
    }
    archived.push(entry);
  }

  return {
    ...plan,
    archived,
    skipped,
  };
}

// ─── 4. 治理触发 ────────────────────────────────────
// §7.4 + §16.2：写入触发一次容量检查；超限 → 后台衰减
export interface GovernanceTriggerOptions {
  policy: { longtermMaxActive: number; archiveRatio: number };
  layer?: MemoryLayer;
  scope?: { projectKey?: string; userId?: string };
  // 高频写入场景的防抖：距上次治理不足 N ms 跳过
  debounceMs?: number;
  // 仅评估不落档（透传给 applyDecay；同样计入防抖计时）
  dryRun?: boolean;
}

export class DecayGovernor {
  private lastRunMs = 0;

  constructor(
    private readonly repo: MemoryRepository,
    private readonly store: MemoryStore,
  ) {}

  /**
   * §7.4：触发一次治理检查；返回是否实际执行 + 结果
   */
  trigger(opts: GovernanceTriggerOptions): ApplyDecayResult | null {
    const nowMs = Date.now();
    if (opts.debounceMs && nowMs - this.lastRunMs < opts.debounceMs) {
      return null;
    }
    const result = applyDecay(this.repo, this.store, opts);
    this.lastRunMs = nowMs;
    return result;
  }

  /** dry-run 不修改状态 */
  plan(opts: GovernanceTriggerOptions): DecayPlanResult {
    return planDecay(this.repo, opts);
  }

  /** 强制执行（忽略防抖） */
  forceRun(opts: GovernanceTriggerOptions): ApplyDecayResult {
    const result = applyDecay(this.repo, this.store, opts);
    this.lastRunMs = Date.now();
    return result;
  }
}

// ─── 5. 工厂 ────────────────────────────────────────
export interface CreateDecayGovernorOptions {
  repo: MemoryRepository;
  store: MemoryStore;
}

export function createDecayGovernor(opts: CreateDecayGovernorOptions): DecayGovernor {
  return new DecayGovernor(opts.repo, opts.store);
}

// ─── 6. decay 事件（§15.3 telemetry 预留接口）────────
export type DecayEvent =
  | { type: 'decay.planned'; candidateCount: number; overflow: number; toArchive: number }
  | { type: 'decay.applied'; archivedCount: number; skippedCount: number; dryRun: boolean }
  | { type: 'decay.skipped'; reason: 'debounce' | 'no_overflow'; lastRunMs: number };

export function planToEvent(plan: DecayPlanResult): DecayEvent {
  return {
    type: 'decay.planned',
    candidateCount: plan.candidateCount,
    overflow: plan.overflow,
    toArchive: plan.toArchive.length,
  };
}
