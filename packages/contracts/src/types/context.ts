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

/**
 * §M4-18-a：单张图片的 prompt token 粗估。
 *   OpenAI 低细节模式 85 tokens、高细节按 170×格数，各模型差异大；
 *   这里取 258 作为保守中位值 —— 只用于 transcript 裁剪 / 预算提示，不参与计费。
 */
export const IMAGE_TOKEN_ESTIMATE = 258;

export function estimateMessagesTokens(
  messages: ReadonlyArray<{ content?: unknown; parts?: unknown }>,
): TokenCount {
  let total = 0;
  for (const m of messages) {
    // 多模态消息（图片输入）：parts 优先，base64 量级不能按字符折算。
    if (Array.isArray(m.parts) && m.parts.length > 0) {
      for (const raw of m.parts) {
        if (!raw || typeof raw !== 'object') continue;
        const part = raw as { type?: unknown; text?: unknown };
        if (part.type === 'image') total += IMAGE_TOKEN_ESTIMATE;
        else if (part.type === 'text' && typeof part.text === 'string') {
          total += estimateCharsToTokens(part.text.length);
        }
      }
      continue;
    }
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
