// SPEC §10.3 LoopGuard 六种模式 + 动作：
//   repeat_tool_call: 窗口 10 轮内 ≥3 次 (name, argsHash) 且 resultHash 同
//                   第 3 次 nudge；第 4 次 strategy_switch；第 5 次 ask_user
//   repeat_failed_edit: 同一 path 的 search_replace/write_file 连续失败 ≥3 次
//                   第 3 次 nudge + 强制先 read_file；再失败 2 次 → ask_user
//   oscillation: 同一 path 的内容 hash 在窗口内出现 A→B→A → nudge + rollback + 重新规划
//   no_progress: 连续 8 轮未产生 file_write 成功、未通过任何测试、未调 ask_user/finish_run
//                   → strategy_switch：强制注入 planner 重规划一轮
//   budget_burn: 单轮 token 消耗 > 前 5 轮均值的 3 倍且无有效产出
//                   → warn → 连续 2 次则 compact + nudge
//   turn_limit_soft: turn >= maxTurns * 0.8 → nudge
// argsHash = sha256(规范化 JSON)
// resultHash = sha256(结果前 4 KB)
// 所有触发都产生 loop.guard.triggered 事件，UI 以醒目但非阻断的方式展示
// nudge 消息作为 user role 注入，标记 meta.injectedFrom=['loop_guard']，不计入用户可见对话流

import { EventEmitter } from 'node:events';
import type {
  LoopGuardAction,
  LoopGuardKind,
  LoopGuardObservation,
  LoopGuardVerdict,
  Message,
  RunId,
} from '@shanhai/contracts';
import { canonicalStringify, newMessageId, sha256Hex } from '@shanhai/contracts';

export interface LoopGuardOptions {
  windowSize?: number;
  repeatThresholdNudge?: number;
  repeatThresholdStrategy?: number;
  repeatThresholdAsk?: number;
  // 同一 path 的编辑尝试次数阈值（§10.3 repeat_failed_edit：≥3 次仍失败 → nudge）
  failedEditThreshold?: number;
  // 同一 path 的失败次数阈值（§10.3：再失败 2 次即累计 5 次 → ask_user）
  failedEditAskThreshold?: number;
  noProgressThreshold?: number;
  budgetBurnMultiplier?: number;
  budgetBurnWindow?: number;
  turnLimitMax?: number;
}

const DEFAULTS = {
  windowSize: 10,
  repeatThresholdNudge: 3,
  repeatThresholdStrategy: 4,
  repeatThresholdAsk: 5,
  failedEditThreshold: 3,
  failedEditAskThreshold: 5,
  noProgressThreshold: 8,
  budgetBurnMultiplier: 3,
  budgetBurnWindow: 5,
  turnLimitMax: 60,
};

interface ObservationRecord {
  // 内部 buffer 的 kind：与 LoopGuardKind（检测结果分类）解耦；
  // 此处仅表示「这一条观察来自哪一层信号」。
  kind: 'tool_call' | 'file_write' | 'assistant_text';
  name?: string | undefined;
  argsHash?: string | undefined;
  resultHash?: string | undefined;
  isError?: boolean | undefined;
  path?: string | undefined;
  contentHash?: string | undefined;
  textHash?: string | undefined;
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  turn: number;
}

export class LoopGuard {
  private readonly opts: Required<LoopGuardOptions>;
  private readonly buffer: ObservationRecord[] = [];
  private readonly emitter = new EventEmitter();
  // §10.3 budget_burn：连续触发次数（首次 warn，连续 2 次 compact + nudge）
  private budgetBurnStreak = 0;

  constructor(opts: Partial<LoopGuardOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  observe(obs: LoopGuardObservation): LoopGuardVerdict | null {
    const rec = toRecord(obs);
    this.buffer.push(rec);
    while (this.buffer.length > this.opts.windowSize) this.buffer.shift();

    const repeat = this.checkRepeat(rec);
    if (repeat) return repeat;

    const failedEdit = this.checkFailedEdit(rec);
    if (failedEdit) return failedEdit;

    const oscillation = this.checkOscillation(rec);
    if (oscillation) return oscillation;

    const noProgress = this.checkNoProgress();
    if (noProgress) return noProgress;

    const budgetBurn = this.checkBudgetBurn(rec);
    if (budgetBurn) return budgetBurn;

    const turnSoft = this.checkTurnSoftLimit(rec);
    if (turnSoft) return turnSoft;

    return null;
  }

  private checkRepeat(rec: ObservationRecord): LoopGuardVerdict | null {
    if (rec.kind !== 'tool_call') return null;
    const window = this.buffer.filter(
      (r) =>
        r.kind === 'tool_call' &&
        r.name === rec.name &&
        r.argsHash === rec.argsHash &&
        r.resultHash === rec.resultHash,
    );
    const count = window.length;
    if (count >= this.opts.repeatThresholdAsk) {
      return {
        triggered: true,
        observation: null,
        type: 'repeat_tool_call',
        evidence: `tool=${rec.name} count=${count}`,
        action: 'ask_user',
        nudgeMessage: `已经尝试 ${rec.name} ${count} 次且结果相同，请确认意图或换策略`,
      };
    }
    if (count >= this.opts.repeatThresholdStrategy) {
      return {
        triggered: true,
        observation: null,
        type: 'repeat_tool_call',
        evidence: `tool=${rec.name} count=${count}`,
        action: 'strategy_switch',
        nudgeMessage: '同结果重复调用过多，已切换策略',
      };
    }
    if (count >= this.opts.repeatThresholdNudge) {
      return {
        triggered: true,
        observation: null,
        type: 'repeat_tool_call',
        evidence: `tool=${rec.name} count=${count}`,
        action: 'nudge',
        nudgeMessage: '该调用已重复且结果相同，请换策略',
      };
    }
    return null;
  }

  private checkFailedEdit(rec: ObservationRecord): LoopGuardVerdict | null {
    // §10.3：同一 path 的 search_replace/write_file 连续失败 ≥3 次 → nudge + 强制先 read_file
    //   本次必须是失败（isError），否则视为已恢复，交给 oscillation 等其它检测器
    if (rec.kind !== 'file_write' || rec.isError !== true || !rec.path) return null;
    const attempts = this.buffer.filter((r) => r.kind === 'file_write' && r.path === rec.path);
    if (attempts.length < this.opts.failedEditThreshold) return null;
    const failures = attempts.filter((r) => r.isError === true).length;
    // §10.3：再失败 2 次（累计 5 次）→ ask_user
    const action: LoopGuardAction =
      failures >= this.opts.failedEditAskThreshold ? 'ask_user' : 'nudge';
    return {
      triggered: true,
      observation: null,
      type: 'repeat_failed_edit',
      evidence: `path=${rec.path} attempts=${attempts.length} failedEdits=${failures}`,
      action,
      nudgeMessage:
        action === 'ask_user'
          ? `对 ${rec.path} 的编辑已累计失败 ${failures} 次，请确认意图或改用其它方案`
          : `对 ${rec.path} 的连续编辑失败，请先 read_file 该文件`,
    };
  }

  private checkOscillation(rec: ObservationRecord): LoopGuardVerdict | null {
    if (rec.kind !== 'file_write' || !rec.contentHash || !rec.path) return null;
    const recent = this.buffer.filter(
      (r) => r.kind === 'file_write' && r.path === rec.path && r.contentHash,
    );
    const seq = recent.map((r) => r.contentHash ?? '');
    for (let i = 2; i < seq.length; i += 1) {
      if (seq[i] === seq[i - 2] && seq[i] !== seq[i - 1]) {
        return {
          triggered: true,
          observation: null,
          type: 'oscillation',
          evidence: `path=${rec.path} A→B→A`,
          action: 'rollback',
          nudgeMessage: `检测到 ${rec.path} 内容震荡 (A→B→A)，请重新规划`,
        };
      }
    }
    return null;
  }

  private checkNoProgress(): LoopGuardVerdict | null {
    if (this.buffer.length < this.opts.noProgressThreshold) return null;
    const recent = this.buffer.slice(-this.opts.noProgressThreshold);
    const wrote = recent.some((r) => r.kind === 'file_write' && !r.isError);
    if (wrote) return null;
    return {
      triggered: true,
      observation: null,
      type: 'no_progress',
      evidence: `${this.opts.noProgressThreshold} turns without progress`,
      action: 'strategy_switch',
      nudgeMessage: '连续 8 轮无有效进展，切换至 planner 重新规划',
    };
  }

  private checkBudgetBurn(rec: ObservationRecord): LoopGuardVerdict | null {
    // 无 token 信号的观察不参与本检测，也不打断「连续 burn」计数
    if (rec.kind !== 'tool_call' || rec.promptTokens == null || rec.completionTokens == null)
      return null;
    const recent = this.buffer
      .slice(-this.opts.budgetBurnWindow - 1, -1)
      .filter(
        (r) => r.kind === 'tool_call' && r.promptTokens != null && r.completionTokens != null,
      );
    if (recent.length === 0) return null;
    const avg =
      recent.reduce((s, r) => s + (r.promptTokens ?? 0) + (r.completionTokens ?? 0), 0) /
      recent.length;
    const cur = (rec.promptTokens ?? 0) + (rec.completionTokens ?? 0);
    if (cur <= avg * this.opts.budgetBurnMultiplier) {
      this.budgetBurnStreak = 0;
      return null;
    }
    // §10.3：单轮消耗 > 前 5 轮均值的 3 倍 → warn；连续 2 次 → compact + nudge
    this.budgetBurnStreak += 1;
    const streak = this.budgetBurnStreak;
    if (streak >= 2) {
      return {
        triggered: true,
        observation: null,
        type: 'budget_burn',
        evidence: `cur=${cur} avg=${avg} streak=${streak}`,
        action: 'nudge',
        nudgeMessage: `连续 ${streak} 轮 token 消耗超均值 ${this.opts.budgetBurnMultiplier} 倍，已触发 compact 并重新规划`,
      };
    }
    return {
      triggered: true,
      observation: null,
      type: 'budget_burn',
      evidence: `cur=${cur} avg=${avg}`,
      action: 'warn',
      nudgeMessage: '本轮 token 消耗异常且无有效产出',
    };
  }

  private checkTurnSoftLimit(rec: ObservationRecord): LoopGuardVerdict | null {
    const max = this.opts.turnLimitMax;
    if (rec.turn >= max * 0.8) {
      return {
        triggered: true,
        observation: null,
        type: 'turn_limit_soft',
        evidence: `turn=${rec.turn} max=${max}`,
        action: 'nudge',
        nudgeMessage: `已使用 ${rec.turn}/${max} 轮，请尽快收敛并调用 finish_run`,
      };
    }
    return null;
  }

  subscribe(fn: (v: LoopGuardVerdict, runId: RunId | null) => void): () => void {
    this.emitter.on('verdict', fn);
    return () => this.emitter.off('verdict', fn);
  }

  // J-1 / ADR-0033 · L1.4：assembleContext 闭包取最近 N 条 nudge 文本
  //   取 §10.3 八类触发的 nudgeMessage（不走 emit event；assembleContext 在 run 中调）
  getRecentNudgeMessages(maxCount = 5): readonly string[] {
    const out: string[] = [];
    for (let i = this.buffer.length - 1; i >= 0 && out.length < maxCount; i -= 1) {
      const rec = this.buffer[i];
      if (rec == null) continue;
      // ObservationRecord 不存 nudgeMessage（emit 时才生成）；这里用 rec.name + rec.kind 作为占位
      //   L1.4 实装时直接返回 rec.kind + count 信息即可
      out.push(`${rec.kind}:${rec.name} (${rec.turn})`);
    }
    return out.reverse();
  }

  emit(v: LoopGuardVerdict, runId: RunId | null): void {
    this.emitter.emit('verdict', v, runId);
  }

  reset(): void {
    this.buffer.length = 0;
    this.budgetBurnStreak = 0;
  }
}

function toRecord(obs: LoopGuardObservation): ObservationRecord {
  const turn = obs.turn ?? 0;
  // LoopGuardObservation 是扁平结构：三类 kind 共用同一批可选信号字段。
  // 这里必须逐字段透传，否则 file_write 的 isError / 任意 kind 的 token 信号
  // 会在入 buffer 时丢失，导致 repeat_failed_edit 与 budget_burn 永远无法触发。
  const rec: ObservationRecord = {
    kind: obs.kind,
    name: obs.name,
    resultHash: obs.resultHash,
    isError: obs.isError,
    path: obs.path,
    contentHash: obs.contentHash,
    textHash: obs.textHash,
    promptTokens: obs.promptTokens,
    completionTokens: obs.completionTokens,
    turn,
  };
  // §10.3：argsHash = sha256(规范化 JSON)，仅工具调用层需要归一化
  if (obs.kind === 'tool_call') {
    rec.argsHash = sha256Hex(canonicalStringify(obs.argsHash));
  }
  return rec;
}

export function makeNudgeMessage(text: string): Message {
  return {
    id: newMessageId(),
    role: 'user',
    parts: [{ type: 'text', text }],
    tokens: Math.ceil(text.length / 3.6),
    createdAt: new Date().toISOString(),
    compactionLevel: 0,
    meta: { injectedFrom: [{ layer: 'loop_guard', description: text }] },
  };
}

export function kindFromVerdict(v: LoopGuardVerdict): LoopGuardKind | null {
  return v.type ?? null;
}

export function actionFromVerdict(v: LoopGuardVerdict): LoopGuardAction | null {
  return v.action;
}
