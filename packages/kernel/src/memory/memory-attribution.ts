// P3 — 价值闭环：结果归因 + utility 更新（§8.1 / §8.2）
//
//   原则：
//     1) 只对「本 run 真正曝光过」的 entry 做归因（查 memory_exposure）
//     2) 没有信号 ≠ 负反馈；只有明确纠正 / 点踩 / 删除才降权
//     3) 用户信号 α=0.2，系统信号 α=0.1；模型自述权重最低
//     4) 所有信号落 memory_outcome，可审计、可回放
//     5) pinned 永不自动降级

import type {
  IsoTimestamp,
  MemoryEntry,
  MemoryFeedbackSignal,
  MemoryId,
  MemoryScope,
  MemoryStatus,
  SessionId,
} from '@shanhai/contracts';
import type { MemoryRepository, MemorySearchRepository } from '@shanhai/storage';
import { tokenizeForMemoryFts } from '@shanhai/storage';
import { detectUserCorrection } from './memory-extractor.ts';

export type MemorySignal =
  | 'run_success'
  | 'explicit_useful'
  | 'explicit_not_useful'
  | 'user_correction'
  | 'repeated_preference'
  | 'user_edit'
  | 'user_delete'
  | 'model_reported_useful'
  | 'model_reported_not_useful'
  | 'contradiction';

export interface SignalSpec {
  reward: number;
  weight: number;
  // user = 用户行为（α 0.2）；system = 可验证结果 / 系统推断（α 0.1）
  style: 'user' | 'system';
  /**
   * 是否计入 Beta 置信度的 confirmations / contradictions。
   * run_success 只是「任务成功」，不能证明每一条被曝光的记忆都有用；
   * 如果计入，Pack 里 20 条记忆会被每个成功 run 刷成高置信，utility 也会被平均化。
   */
  evidence?: boolean;
}

export const SIGNAL_SPECS: Record<MemorySignal, SignalSpec> = {
  explicit_useful: { reward: 1, weight: 1, style: 'user' },
  explicit_not_useful: { reward: -1, weight: 1, style: 'user' },
  user_correction: { reward: -1, weight: 1, style: 'user' },
  // §8.1：同一偏好被再次提出 → 说明上次没被遵守，轻度降权
  repeated_preference: { reward: -0.8, weight: 1, style: 'user' },
  user_edit: { reward: 0.6, weight: 1, style: 'user' },
  user_delete: { reward: -1, weight: 1, style: 'user' },
  run_success: { reward: 0.4, weight: 0.5, style: 'system', evidence: false },
  contradiction: { reward: -0.5, weight: 0.7, style: 'system' },
  // 模型自述只作为弱信号，避免自激
  model_reported_useful: { reward: 0.3, weight: 0.3, style: 'system' },
  model_reported_not_useful: { reward: -0.3, weight: 0.3, style: 'system' },
};

export interface AttributionDeps {
  repo: MemoryRepository;
  index?: MemorySearchRepository;
  now?: () => IsoTimestamp;
  alphaUser?: number;
  alphaSystem?: number;
}

export interface ApplySignalInput {
  signal: MemorySignal;
  sessionId: SessionId;
  entryId?: MemoryId;
  runId?: string;
  note?: string;
  evidence?: Record<string, unknown>;
}

export interface ApplySignalResult {
  updated: MemoryEntry[];
  skipped: number;
}

export class MemoryAttributionService {
  private readonly repo: MemoryRepository;
  private readonly index: MemorySearchRepository | undefined;
  private readonly now: () => IsoTimestamp;
  private readonly alphaUser: number;
  private readonly alphaSystem: number;

  constructor(deps: AttributionDeps) {
    this.repo = deps.repo;
    this.index = deps.index;
    this.now = deps.now ?? (() => new Date().toISOString() as IsoTimestamp);
    this.alphaUser = clamp01(deps.alphaUser ?? 0.2);
    this.alphaSystem = clamp01(deps.alphaSystem ?? 0.1);
  }

  // 显式点赞 / 点踩（设置面板）
  feedback(input: {
    id: MemoryId;
    signal: MemoryFeedbackSignal;
    sessionId: SessionId;
    note?: string;
  }): ApplySignalResult {
    return this.applySignal({
      signal: input.signal === 'useful' ? 'explicit_useful' : 'explicit_not_useful',
      sessionId: input.sessionId,
      entryId: input.id,
      ...(input.note ? { note: input.note } : {}),
    });
  }

  // run 成功：对本 run 曝光过的条目 +0.4（系统信号）
  recordRunSuccess(input: { runId: string; sessionId: SessionId }): ApplySignalResult {
    return this.applySignal({
      signal: 'run_success',
      sessionId: input.sessionId,
      runId: input.runId,
    });
  }

  // 新一轮用户消息里出现纠正 → 惩罚「上一个 run」曝光过的条目。
  //   只在上一条消息明确否定时才触发；没有 runId 曝光记录时 no-op。
  //
  // P4：如果用户是在「重复同一个偏好/纠正」，同时对语义最相近的记忆应用
  //   repeated_preference（-0.8）——说明这条记忆存在但没被遵守。
  attributeUserMessage(input: {
    sessionId: SessionId;
    currentRunId?: string;
    text: string;
    scope?: MemoryScope;
  }): ApplySignalResult {
    if (!input.text || detectUserCorrection(input.text).length === 0) {
      return { updated: [], skipped: 0 };
    }
    const updated: MemoryEntry[] = [];
    let skipped = 0;
    if (this.index) {
      const previousRunId = this.index.latestRunForSession(input.sessionId, input.currentRunId);
      if (previousRunId) {
        // 只惩罚「和这次纠正内容词面相关」的曝光条目。
        //   旧实现把整个 run 的 20 条 Pack 记忆全部 -1，一条无关纠正会连坐整个 Pack。
        const exposed = this.index.listRunExposureEntryIds(previousRunId);
        const targets = this.narrowByText(exposed, input.text, 3);
        for (const entryId of targets) {
          const r = this.applySignal({
            signal: 'user_correction',
            sessionId: input.sessionId,
            entryId,
            evidence: {
              text: input.text.slice(0, 200),
              runId: previousRunId,
              narrowedFrom: exposed.length,
            },
          });
          updated.push(...r.updated);
          skipped += r.skipped;
        }
      }
    }

    if (input.scope && this.index) {
      const similar = this.index.searchFts(input.text, { scope: input.scope, limit: 2 });
      for (const hit of similar) {
        const r = this.applySignal({
          signal: 'repeated_preference',
          sessionId: input.sessionId,
          entryId: hit.id,
          evidence: { text: input.text.slice(0, 200), channel: 'fts' },
        });
        updated.push(...r.updated);
        skipped += r.skipped;
      }
    }
    return { updated, skipped };
  }

  /**
   * P4：归档复活判定（§8.5）。
   *   archived 条目只参与「影子召回」（zone=archived_probe，不注入）；
   *   30 天内被命中 ≥3 次 → 允许调用方把状态改回 candidate。
   */
  shouldResurrect(
    entryId: MemoryId,
    opts: { windowDays?: number; minHits?: number } = {},
  ): boolean {
    if (!this.index) return false;
    const entry = this.repo.getById(entryId);
    if (!entry) return false;
    if (entry.status !== 'archived') return false;
    const windowDays = opts.windowDays ?? 30;
    const minHits = opts.minHits ?? 3;
    const since = new Date(Date.parse(this.now()) - windowDays * 86_400_000).toISOString();
    return this.index.countExposuresSince(entryId, since, 'archived_probe') >= minHits;
  }

  /**
   * 应用一个信号：
   *   entryId 优先；否则按 runId 展开该 run 的所有曝光条目
   */
  applySignal(input: ApplySignalInput): ApplySignalResult {
    const spec = SIGNAL_SPECS[input.signal];
    const entryIds = this.resolveEntryIds(input);
    if (entryIds.length === 0) return { updated: [], skipped: 0 };

    const outcomes: Array<{
      runId?: string;
      sessionId: string;
      entryId: string;
      signal: string;
      reward: number;
      weight: number;
      evidence?: Record<string, unknown>;
    }> = [];
    const updated: MemoryEntry[] = [];
    const nowMs = Date.parse(this.now());
    let skipped = 0;

    for (const entryId of entryIds) {
      const entry = this.repo.getById(entryId);
      if (!entry || entry.status === 'rejected') {
        skipped += 1;
        continue;
      }
      const next = computeNextState(entry, input.signal, spec, {
        alphaUser: this.alphaUser,
        alphaSystem: this.alphaSystem,
        nowMs,
      });
      this.repo.updateUtility(entryId, next);
      const after = this.repo.getById(entryId);
      if (after) updated.push(after);
      outcomes.push({
        ...(input.runId ? { runId: input.runId } : {}),
        sessionId: input.sessionId,
        entryId,
        signal: input.signal,
        reward: spec.reward,
        weight: spec.weight,
        evidence: {
          ...(input.note ? { note: input.note } : {}),
          ...(input.evidence ?? {}),
          before: {
            utility: entry.utility ?? 0.5,
            confidence: entry.confidence,
            status: entry.status,
          },
          after: {
            utility: next.utility,
            confidence: next.confidence,
            status: next.status ?? entry.status,
          },
        },
      });
    }

    if (outcomes.length > 0) {
      try {
        this.index?.logOutcomes(outcomes);
      } catch {
        // 归因日志失败不影响 utility 更新
      }
    }
    return { updated, skipped };
  }

  /**
   * 词面收窄：从一批曝光条目里挑出与用户消息最相关的 1–3 条。
   *   - 用汉字 bigram + 英文词，避免整句中文被当成一个 token
   *   - 没有共享词元就不惩罚（宁可漏归因，也不连坐无关记忆）
   */
  private narrowByText(entryIds: readonly MemoryId[], text: string, limit: number): MemoryId[] {
    const textTokens = new Set(tokenizeForMemoryFts(text));
    if (textTokens.size === 0) return [];
    const scored: Array<{ id: MemoryId; shared: number; utility: number }> = [];
    for (const id of entryIds) {
      const entry = this.repo.getById(id);
      if (!entry) continue;
      const tokens = new Set(tokenizeForMemoryFts(`${entry.content} ${entry.detail ?? ''}`));
      let shared = 0;
      for (const token of textTokens) {
        if (tokens.has(token)) shared += 1;
      }
      if (shared < 2) continue; // 单个通用字（如「用」）不算相关，避免误伤
      scored.push({ id, shared, utility: entry.utility ?? 0.5 });
    }
    scored.sort((a, b) => {
      if (a.shared !== b.shared) return b.shared - a.shared;
      if (a.utility !== b.utility) return b.utility - a.utility;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return scored.slice(0, limit).map((s) => s.id);
  }

  private resolveEntryIds(input: ApplySignalInput): MemoryId[] {
    if (input.entryId) return [input.entryId];
    if (!input.runId || !this.index) return [];
    return this.index.listRunExposureEntryIds(input.runId);
  }
}

// ─── 状态更新 ───────────────────────────────────────
function computeNextState(
  entry: MemoryEntry,
  signal: MemorySignal,
  spec: SignalSpec,
  opts: { alphaUser: number; alphaSystem: number; nowMs: number },
): {
  utility: number;
  confirmations: number;
  contradictions: number;
  confidence: number;
  status?: MemoryStatus;
} {
  const currentUtility = clamp01(entry.utility ?? 0.5);
  const alpha = spec.style === 'user' ? opts.alphaUser : opts.alphaSystem;
  const target = clamp01(0.5 + 0.5 * spec.reward);
  const utility = clamp01((1 - alpha) * currentUtility + alpha * target);

  const evidence = spec.evidence !== false;
  const confirmations = (entry.confirmations ?? 0) + (evidence && spec.reward > 0 ? 1 : 0);
  const contradictions = (entry.contradictions ?? 0) + (evidence && spec.reward < 0 ? 1 : 0);
  const beta = (confirmations + 1) / (confirmations + contradictions + 2);
  const blended = clamp01(0.5 * entry.confidence + 0.5 * beta);
  // 正向信号不应把「用户显式写入的高置信记忆」拉低：
  //   只允许它把 confidence 往上顶；负向信号按 Beta 校准下调。
  const confidence = spec.reward > 0 ? Math.max(entry.confidence, blended) : blended;

  let status: MemoryStatus | undefined;
  if (entry.status !== 'pinned') {
    const ageDays = Math.max(0, (opts.nowMs - Date.parse(entry.updatedAt)) / 86_400_000);
    if (entry.status === 'active' && contradictions >= 2 && utility < 0.4) {
      status = 'candidate';
    } else if (entry.status === 'active' && utility < 0.25 && ageDays > 60) {
      // §8.5：长期低价值 → 归档（不删除，可复活）
      status = 'archived';
    } else if (entry.status === 'candidate' && confirmations >= 3 && utility >= 0.7) {
      status = 'active';
    } else if (entry.status === 'candidate' && contradictions >= 3 && utility < 0.15) {
      status = 'archived';
    } else if (entry.status === 'archived' && spec.reward > 0 && utility >= 0.6) {
      // §8.5：归档记忆被用户明确认可 → 回到候选，等下一条正向证据再晋升
      status = 'candidate';
    }
  }

  // signal 仅用于未来扩展（如 correction 的额外惩罚）；当前不参与计算
  void signal;

  return {
    utility,
    confirmations,
    contradictions,
    confidence,
    ...(status ? { status } : {}),
  };
}

function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}
