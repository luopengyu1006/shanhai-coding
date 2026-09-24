import type { RunId, SessionId, TokenCount, Usd } from './ids.ts';
import type { CompactionLevel } from './memory.ts';

export interface ContextBudget {
  contextWindow: TokenCount;
  allocations: {
    systemCore: TokenCount;
    systemProject: TokenCount;
    systemMemory: TokenCount;
    tools: TokenCount;
    history: TokenCount;
    currentTurn: TokenCount;
    outputReserve: TokenCount;
    safetyMargin: TokenCount;
  };
  watermarks: { compactWarn: number; compactForce: number; emergency: number };
}

export interface BudgetReport {
  window: TokenCount;
  used: TokenCount;
  usageRatio: number;
  bySection: Record<keyof ContextBudget['allocations'], TokenCount>;
  cachePrefixHash: string;
  cacheHitRatio: number;
  actions: BudgetDecision[];
}

export type BudgetDecision =
  | { action: 'none' }
  | { action: 'prune_tools'; drop: string[] }
  | { action: 'compact'; targetLevel: CompactionLevel; tokenTarget: TokenCount }
  | { action: 'externalize'; messageIds: string[] }
  | { action: 'sliding_window'; dropOldest: number }
  | { action: 'spawn_subagent'; reason: string }
  | { action: 'abort'; reason: string };

export type TruncationPolicy =
  | { kind: 'none' }
  | { kind: 'sliding_window'; keepRecentTurns: number; keepFirstTurn: boolean }
  | { kind: 'token_window'; maxHistoryTokens: TokenCount; keepFirstTurn: boolean }
  | { kind: 'hybrid'; softTurns: number; hardTokens: TokenCount; compactBeforeDrop: boolean };

export type BudgetAction = 'warn' | 'downgrade_model' | 'compact' | 'pause' | 'abort';

export type BudgetEvent =
  | { type: 'budget.update'; sessionId: SessionId; runId: RunId; report: BudgetReport }
  | {
      type: 'budget.alert';
      sessionId: SessionId;
      runId: RunId;
      action: BudgetAction;
      message: string;
    }
  | {
      type: 'budget.exceeded';
      sessionId: SessionId;
      runId: RunId;
      action: BudgetAction;
      usedCostUsd: Usd;
      at: string;
    };

export function estimateCharsToTokens(chars: number, charsPerToken = 3.5): TokenCount {
  if (chars <= 0) return 0;
  return Math.ceil(chars / charsPerToken);
}

export function estimateMessagesTokens(messages: ReadonlyArray<{ content?: unknown }>): TokenCount {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') total += estimateCharsToTokens(m.content.length);
    else total += estimateCharsToTokens(JSON.stringify(m.content ?? '').length);
  }
  return total;
}

export function estimateToolsTokens(tools: ReadonlyArray<unknown>): TokenCount {
  let total = 0;
  for (const t of tools) {
    total += estimateCharsToTokens(JSON.stringify(t ?? '').length);
  }
  return total;
}
