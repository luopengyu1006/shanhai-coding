// §5.5 TokenCounter: chars/3.6 英文 / chars/1.6 CJK 启发式估算；偏保守（宁高不低）；上限 ±8%。
// 校正系数：与 Provider 真实 usage 偏差 > 15% 时记 token_estimate_drift 并用真实值回填。

import type { LlmMessage, LlmToolSchema, ModelPricing, TokenCount } from '@shanhai/contracts';
import { IMAGE_TOKEN_ESTIMATE } from '@shanhai/contracts';

export const CJK_RE =
  /[\u3000-\u303f\u4e00-\u9fff\u3400-\u4dbf\uF900-\uFAFF\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g;

export interface TokenEstimatorState {
  correctionFactor: number;
  driftSamples: Array<{ estimated: number; actual: number }>;
}

export function createTokenEstimator(initialFactor = 1.0): TokenEstimatorState {
  return { correctionFactor: initialFactor, driftSamples: [] };
}

export function estimateCharsToTokens(text: string, factor = 1.0): TokenCount {
  if (text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  const re = new RegExp(CJK_RE.source, 'g');
  for (const _ of text.matchAll(re)) cjk += 1;
  other = text.length - cjk;
  const est = Math.ceil(cjk / 1.6) + Math.ceil(other / 3.6);
  return Math.max(1, Math.floor(est * factor));
}

export function estimateMessageTokens(msg: LlmMessage, factor = 1.0): TokenCount {
  const parts: string[] = [];
  let imageCount = 0;
  if (typeof msg.content === 'string') parts.push(msg.content);
  if (msg.parts) {
    for (const p of msg.parts) {
      if (p.type === 'text') parts.push(p.text);
      // ADR-0091：图片不能把 base64 当文本折算（此前计 0 → 预算低估）。
      else if (p.type === 'image') imageCount += 1;
    }
  }
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) parts.push(JSON.stringify(tc.args ?? ''));
  }
  const roleOverhead = 4;
  return (
    estimateCharsToTokens(parts.join('\n'), factor) +
    roleOverhead +
    imageCount * IMAGE_TOKEN_ESTIMATE
  );
}

export function estimateToolsTokens(tools: LlmToolSchema[], factor = 1.0): TokenCount {
  if (tools.length === 0) return 0;
  const ser = tools
    .map((t) => `${t.name}|${t.description}|${JSON.stringify(t.parameters ?? {})}`)
    .join('\n');
  return estimateCharsToTokens(ser, factor);
}

export function estimateMessagesTokens(msgs: LlmMessage[], factor = 1.0): TokenCount {
  return msgs.reduce((sum, m) => sum + estimateMessageTokens(m, factor), 0);
}

export function recordDrift(state: TokenEstimatorState, estimated: number, actual: number): void {
  if (estimated <= 0 || actual <= 0) return;
  state.driftSamples.push({ estimated, actual });
  if (state.driftSamples.length > 50) state.driftSamples.shift();
  const ratio = actual / estimated;
  const driftPct = Math.abs(ratio - 1);
  if (driftPct > 0.15) {
    const alpha = 0.3;
    state.correctionFactor = state.correctionFactor * (1 - alpha) + ratio * alpha;
  }
}

export interface CostBreakdown {
  promptCost: number;
  cachedCost: number;
  completionCost: number;
  total: number;
}

export function computeCostUsd(
  promptTokens: TokenCount,
  cachedTokens: TokenCount,
  completionTokens: TokenCount,
  pricing: ModelPricing,
): CostBreakdown {
  const billablePrompt = Math.max(0, promptTokens - cachedTokens);
  const promptCost = (billablePrompt / 1000) * pricing.promptUsdPer1k;
  const cachedCost = (cachedTokens / 1000) * pricing.cachedPromptUsdPer1k;
  const completionCost = (completionTokens / 1000) * pricing.completionUsdPer1k;
  return {
    promptCost,
    cachedCost,
    completionCost,
    total: promptCost + cachedCost + completionCost,
  };
}
