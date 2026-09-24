// SPEC §6.8 BudgetGovernor：
//   ≥ 60%   warn: UI 黄色提示；telemetry 打点
//   ≥ 80%   downgrade_model: executor 沿 downgradeChain 降一档；停止非必要探索性子 Agent
//   ≥ 90%   compact: 强制 L1→L2→L3 全量压缩；工具集裁剪到最小集
//   ≥ 100%  按 budget.onExceed 执行 pause（默认，写入事件并等待用户批准追加预算）或 abort
// observe(usage) 累积本 run 统计；evaluate(session, run) 给决策；subscribe 接收事件

import { EventEmitter } from 'node:events';
import type {
  BudgetAction,
  BudgetEvent,
  BudgetReport,
  RunId,
  RunUsage,
  SessionId,
} from '@shanhai/contracts';

export interface BudgetGovernorOptions {
  onExceed: BudgetAction;
  warnThreshold?: number;
  downgradeThreshold?: number;
  compactThreshold?: number;
  emergencyThreshold?: number;
}

export interface ObserveInput {
  sessionId: SessionId;
  runId: RunId;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  windowTokens: number;
}

export class BudgetGovernor {
  private readonly opts: Required<Omit<BudgetGovernorOptions, 'onExceed'>> & {
    onExceed: BudgetAction;
  };
  private readonly emitter = new EventEmitter();
  private readonly usageByRun = new Map<
    string,
    { promptTokens: number; completionTokens: number; costUsd: number }
  >();
  private readonly actions: BudgetEvent[] = [];

  constructor(opts: BudgetGovernorOptions) {
    this.opts = {
      warnThreshold: opts.warnThreshold ?? 0.6,
      downgradeThreshold: opts.downgradeThreshold ?? 0.8,
      compactThreshold: opts.compactThreshold ?? 0.9,
      emergencyThreshold: opts.emergencyThreshold ?? 1.0,
      onExceed: opts.onExceed,
    };
  }

  observe(input: ObserveInput): void {
    const key = `${input.sessionId}::${input.runId}`;
    const cur = this.usageByRun.get(key) ?? { promptTokens: 0, completionTokens: 0, costUsd: 0 };
    cur.promptTokens += input.promptTokens;
    cur.completionTokens += input.completionTokens;
    cur.costUsd += input.costUsd;
    this.usageByRun.set(key, cur);

    const ratio = (cur.promptTokens + cur.completionTokens) / Math.max(1, input.windowTokens);
    let action: BudgetAction = 'warn';
    if (ratio >= this.opts.emergencyThreshold) action = this.opts.onExceed;
    else if (ratio >= this.opts.compactThreshold) action = 'compact';
    else if (ratio >= this.opts.downgradeThreshold) action = 'downgrade_model';
    else if (ratio >= this.opts.warnThreshold) action = 'warn';

    if (action === 'warn' && ratio < this.opts.warnThreshold) return;

    const ev: BudgetEvent = {
      type: 'budget.alert',
      sessionId: input.sessionId,
      runId: input.runId,
      action,
      message: `usage=${(ratio * 100).toFixed(1)}%`,
    };
    this.actions.push(ev);
    this.emitter.emit('event', ev);
  }

  evaluate(input: { sessionId: SessionId; runId: RunId; windowTokens: number }): BudgetReport {
    const cur = this.usageByRun.get(`${input.sessionId}::${input.runId}`) ?? {
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
    };
    const used = cur.promptTokens + cur.completionTokens;
    const usageRatio = used / Math.max(1, input.windowTokens);
    const decisions: BudgetReport['actions'] = [];
    if (usageRatio >= this.opts.emergencyThreshold)
      decisions.push({ action: 'abort', reason: 'emergency' });
    else if (usageRatio >= this.opts.compactThreshold)
      decisions.push({
        action: 'compact',
        targetLevel: 3,
        tokenTarget: Math.floor(input.windowTokens * 0.6),
      });
    else if (usageRatio >= this.opts.downgradeThreshold)
      decisions.push({
        action: 'compact',
        targetLevel: 2,
        tokenTarget: Math.floor(input.windowTokens * 0.7),
      });
    else if (usageRatio >= this.opts.warnThreshold)
      decisions.push({
        action: 'compact',
        targetLevel: 1,
        tokenTarget: Math.floor(input.windowTokens * 0.85),
      });
    if (decisions.length === 0) decisions.push({ action: 'none' });
    return {
      window: input.windowTokens,
      used,
      usageRatio,
      bySection: {
        systemCore: 0,
        systemProject: 0,
        systemMemory: 0,
        tools: 0,
        history: used,
        currentTurn: 0,
        outputReserve: 0,
        safetyMargin: 0,
      },
      cachePrefixHash: '',
      cacheHitRatio: 0,
      actions: decisions,
    };
  }

  snapshotRun(sessionId: SessionId, runId: RunId): RunUsage {
    const cur = this.usageByRun.get(`${sessionId}::${runId}`) ?? {
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
    };
    return {
      promptTokens: cur.promptTokens,
      completionTokens: cur.completionTokens,
      cachedTokens: 0,
      totalTokens: cur.promptTokens + cur.completionTokens,
      costUsd: cur.costUsd,
      llmCalls: 0,
      toolCalls: 0,
      durationMs: 0,
      byRole: {
        planner: { tokens: 0, costUsd: 0, calls: 0 },
        executor: { tokens: 0, costUsd: 0, calls: 0 },
        compactor: { tokens: 0, costUsd: 0, calls: 0 },
        classifier: { tokens: 0, costUsd: 0, calls: 0 },
        embedder: { tokens: 0, costUsd: 0, calls: 0 },
        vision: { tokens: 0, costUsd: 0, calls: 0 },
        fallback: { tokens: 0, costUsd: 0, calls: 0 },
      },
    };
  }

  resetRun(sessionId: SessionId, runId: RunId): void {
    this.usageByRun.delete(`${sessionId}::${runId}`);
  }

  subscribe(fn: (e: BudgetEvent) => void): () => void {
    this.emitter.on('event', fn);
    return () => this.emitter.off('event', fn);
  }

  getActions(): readonly BudgetEvent[] {
    return this.actions;
  }
}
