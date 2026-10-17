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
import { newMessageId } from '@shanhai/contracts';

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
  // §19 M5-?：实际触发的 nudgeMessage 文本环形 buffer，给 assembleContext 注入
  //   system prompt 使用；之前 ObservationRecord 不存 nudgeMessage，verdict.nudgeMessage
  //   在 checkXxx 返回时即时生成没被收集，导致 PromptBuilder 一直拿空列表。
  private readonly recentNudges: string[] = [];
  private readonly maxRecentNudges = 20;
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

    const verdicts: LoopGuardVerdict[] = [];
    const repeat = this.checkRepeat(rec);
    if (repeat) verdicts.push(repeat);
    const failedEdit = this.checkFailedEdit(rec);
    if (failedEdit) verdicts.push(failedEdit);
    const oscillation = this.checkOscillation(rec);
    if (oscillation) verdicts.push(oscillation);
    const noProgress = this.checkNoProgress();
    if (noProgress) verdicts.push(noProgress);
    const budgetBurn = this.checkBudgetBurn(rec);
    if (budgetBurn) verdicts.push(budgetBurn);
    const turnSoft = this.checkTurnSoftLimit(rec);
    if (turnSoft) verdicts.push(turnSoft);

    // §19 M5-?：把触发的 nudge 文本收集进 recentNudges（环形 buffer），让
    //   assembleContext → PromptBuilder 能拼进 system prompt 让模型看见。
    for (const v of verdicts) {
      if (v.nudgeMessage) this.recordNudge(v.nudgeMessage);
    }

    // 优先返回最高优先级 verdict（ask_user > strategy_switch > rollback > nudge > warn）
    return verdicts.sort((a, b) => priority(b.action) - priority(a.action))[0] ?? null;
  }

  private recordNudge(text: string): void {
    this.recentNudges.push(text);
    while (this.recentNudges.length > this.maxRecentNudges) this.recentNudges.shift();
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
  //
  // §19 M5-?：改为「按触发时间顺序」返回最近 N 条实际触发的 nudgeMessage。
  //   PromptBuilder 看到非空列表就会拼进 system prompt，模型下一轮立即获得
  //   「请换策略 / 请 ask_user」的明确指令，runtime 主动打断循环。
  getRecentNudgeMessages(maxCount = 5): readonly string[] {
    if (this.recentNudges.length === 0) return [];
    const start = Math.max(0, this.recentNudges.length - maxCount);
    return this.recentNudges.slice(start);
  }

  /**
   * ADR-0085 / P1-4：暴露本 run 已记录的工具失败（含 argsHash + toolErrorCode）。
   *   给 precondition-gate 用——同 (name, argsHash) 失败一次后再次调用直接阻断。
   *   返回 shallow copy：调用方不能改 buffer 内部状态。
   */
  getRecentFailures(maxCount = 20): ReadonlyArray<{
    name: string;
    argsHash: string;
    toolErrorCode?: string;
  }> {
    const failed = this.buffer
      .filter((r) => r.isError === true && r.argsHash !== undefined && r.name !== undefined)
      .map((r) => ({
        name: r.name as string,
        argsHash: r.argsHash as string,
        ...(r.kind === 'tool_call' && (r as ObservationRecord).isError
          ? {}
          : {}),
        toolErrorCode: 'unknown',
      }));
    if (failed.length <= maxCount) return failed;
    return failed.slice(failed.length - maxCount);
  }

  emit(v: LoopGuardVerdict, runId: RunId | null): void {
    this.emitter.emit('verdict', v, runId);
  }

  reset(): void {
    this.buffer.length = 0;
    this.recentNudges.length = 0;
    this.budgetBurnStreak = 0;
  }
}

// action 优先级：数字越大越靠前（用于在多个 verdict 同时触发时挑出最严重的）。
function priority(action: LoopGuardVerdict['action']): number {
  switch (action) {
    case 'ask_user':
      return 5;
    case 'rollback':
      return 4;
    case 'strategy_switch':
      return 3;
    case 'nudge':
      return 1;
    case 'warn':
      return 0;
    default:
      return -1;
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
  // §10.3：argsHash = sha256(规范化 JSON)。orchestrator 已经把 args 哈希成 argsHash 传入；
  //   这里直接透传，不再二次 hash（否则就是 sha256(sha256(args))，语义错乱）。
  if (obs.kind === 'tool_call' || obs.kind === 'file_write') {
    rec.argsHash = obs.argsHash ?? '';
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
