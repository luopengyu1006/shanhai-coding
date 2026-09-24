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
    if (rec.kind !== 'file_write' || rec.isError !== true) return null;
    const recent = this.buffer.filter(
      (r) => r.kind === 'file_write' && r.path === rec.path && r.isError === true,
    );
    if (recent.length >= 3) {
      return {
        triggered: true,
        observation: null,
        type: 'repeat_failed_edit',
        evidence: `path=${rec.path} failedEdits=${recent.length}`,
        action: 'nudge',
        nudgeMessage: `对 ${rec.path} 的连续编辑失败，请先 read_file 该文件`,
      };
    }
    return null;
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
    if (cur > avg * this.opts.budgetBurnMultiplier) {
      const repeat = recent.filter((r) => r.kind === 'tool_call' && !r.isError).length;
      if (repeat === 0) {
        return {
          triggered: true,
          observation: null,
          type: 'budget_burn',
          evidence: `cur=${cur} avg=${avg}`,
          action: 'warn',
          nudgeMessage: '本轮 token 消耗异常且无有效产出',
        };
      }
      if (repeat >= 2) {
        return {
          triggered: true,
          observation: null,
          type: 'budget_burn',
          evidence: `cur=${cur} repeats=${repeat}`,
          action: 'strategy_switch',
          nudgeMessage: '连续消耗过高，触发 compact',
        };
      }
    }
    return null;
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

  emit(v: LoopGuardVerdict, runId: RunId | null): void {
    this.emitter.emit('verdict', v, runId);
  }

  reset(): void {
    this.buffer.length = 0;
  }
}

function toRecord(obs: LoopGuardObservation): ObservationRecord {
  const turn = obs.turn ?? 0;
  if (obs.kind === 'tool_call') {
    return {
      kind: 'tool_call',
      name: obs.name,
      argsHash: sha256Hex(canonicalStringify(obs.argsHash)),
      resultHash: obs.resultHash,
      isError: obs.isError,
      turn,
    };
  }
  if (obs.kind === 'file_write') {
    return {
      kind: 'file_write',
      path: obs.path,
      contentHash: obs.contentHash,
      turn,
    };
  }
  return {
    kind: 'assistant_text',
    textHash: obs.textHash,
    turn,
  };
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
