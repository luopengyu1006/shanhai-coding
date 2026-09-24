import type {
  BudgetDecision,
  ContextBudget,
  LlmToolSchema,
  Message,
  TokenCount,
} from '@shanhai/contracts';
import { estimateCharsToTokens } from '@shanhai/contracts';

export interface AllocateInput {
  contextWindow: TokenCount;
  minHistoryTokens: number;
  safetyMarginRatio: number;
  minOutputReserve: TokenCount;
  maxOutputReserve: TokenCount;
  systemCoreTokens: TokenCount;
  systemProjectTokens: TokenCount;
  systemMemoryTokens: TokenCount;
  toolsTokens: TokenCount;
  currentTurnTokens: TokenCount;
  watermarks?: { compactWarn?: number; compactForce?: number; emergency?: number };
}

export const DEFAULT_WATERMARKS = { compactWarn: 0.7, compactForce: 0.85, emergency: 0.95 };

export function allocateContextBudget(input: AllocateInput): ContextBudget {
  const window = Math.max(1024, input.contextWindow);
  const safetyMargin = Math.ceil(window * input.safetyMarginRatio);
  const outputReserve = clamp(window * 0.15, input.minOutputReserve, input.maxOutputReserve);
  const sumOfFixed =
    safetyMargin +
    outputReserve +
    input.systemCoreTokens +
    input.systemProjectTokens +
    input.systemMemoryTokens +
    input.toolsTokens +
    input.currentTurnTokens;
  const history = Math.max(0, window - sumOfFixed);

  return {
    contextWindow: window,
    allocations: {
      systemCore: input.systemCoreTokens,
      systemProject: input.systemProjectTokens,
      systemMemory: input.systemMemoryTokens,
      tools: input.toolsTokens,
      history,
      currentTurn: input.currentTurnTokens,
      outputReserve,
      safetyMargin,
    },
    watermarks: {
      compactWarn: input.watermarks?.compactWarn ?? DEFAULT_WATERMARKS.compactWarn,
      compactForce: input.watermarks?.compactForce ?? DEFAULT_WATERMARKS.compactForce,
      emergency: input.watermarks?.emergency ?? DEFAULT_WATERMARKS.emergency,
    },
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export interface RecoveryStep {
  step: 1 | 2 | 3 | 4 | 5;
  description: string;
}

export interface RecoveryPlan {
  steps: RecoveryStep[];
  abort: boolean;
  reason?: string;
}

export function planRecovery(input: {
  historyTokens: TokenCount;
  historyBudget: TokenCount;
  minHistoryTokens: number;
  toolsTokens: TokenCount;
  maxToolsTokens: number;
  maxExternalizeBytes: TokenCount;
  messages: Message[];
}): RecoveryPlan {
  const steps: RecoveryStep[] = [];
  const curHistory = input.historyTokens;
  let curTools = input.toolsTokens;

  if (curHistory > input.historyBudget) {
    steps.push({ step: 1, description: 'prune_tools' });
    const newToolsTokens = Math.max(0, curTools - Math.min(8192, input.maxToolsTokens - curTools));
    if (newToolsTokens > 0) {
      curTools = newToolsTokens;
    }
    if (curHistory > input.historyBudget) {
      steps.push({ step: 2, description: 'compact_project_knowledge' });
      steps.push({ step: 3, description: 'compact_memory_injection' });
      if (curHistory > input.historyBudget) {
        steps.push({ step: 4, description: 'externalize_tool_results' });
      }
      if (curHistory > input.historyBudget && input.historyBudget < input.minHistoryTokens) {
        steps.push({ step: 5, description: 'sliding_window' });
      }
      if (curHistory > input.historyBudget) {
        return { steps, abort: true, reason: 'history_budget_unrecoverable' };
      }
    }
  }
  return { steps, abort: false };
}

export function evaluateUsage(
  budget: ContextBudget,
  usedTokens: TokenCount,
  historyTokens: TokenCount,
): BudgetDecision[] {
  const decisions: BudgetDecision[] = [];
  const ratio = usedTokens / budget.contextWindow;
  if (ratio >= budget.watermarks.emergency) {
    decisions.push({ action: 'abort', reason: 'emergency_threshold' });
    return decisions;
  }
  if (ratio >= budget.watermarks.compactForce) {
    decisions.push({
      action: 'compact',
      targetLevel: 2,
      tokenTarget: Math.floor(budget.contextWindow * 0.6),
    });
    return decisions;
  }
  if (ratio >= budget.watermarks.compactWarn) {
    decisions.push({
      action: 'compact',
      targetLevel: 1,
      tokenTarget: Math.floor(budget.contextWindow * 0.6),
    });
  }
  if (historyTokens > budget.allocations.history) {
    decisions.push({ action: 'sliding_window', dropOldest: 2 });
  }
  if (decisions.length === 0) decisions.push({ action: 'none' });
  return decisions;
}

export function evaluateToolsToolsBudget(
  tools: LlmToolSchema[],
  budgetTokens: TokenCount,
): { within: boolean; tokens: TokenCount } {
  const tokens = estimateCharsToTokens(
    tools.map((t) => `${t.name}|${t.description}|${JSON.stringify(t.parameters ?? {})}`).join('\n')
      .length,
  );
  return { within: tokens <= budgetTokens, tokens };
}
