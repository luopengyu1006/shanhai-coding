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
 * §M5-13.3：文本感知的 token 粗估（比单一「chars/3.5」更贴近真实 BPE）。
 *
 *   为什么要分算：`estimateCharsToTokens(chars/3.5)` 是按英文密度算的，
 *   而真实 tokenizer 里
 *     - CJK 汉字 ≈ 1 token/字
 *     - ASCII 文本 ≈ 2.5~3.5 chars/token（代码 / JSON / 路径密度更高）
 *   混算会系统性低估。实测 12 个托管运行会话：chars/3.5 平均低估 22%，
 *   最严重的低估 48% —— 压缩判定过晚，真实 token 一路冲过模型硬上限
 *   （实测 191k）。
 *
 *   比例是按真实 usage_record.prompt_tokens 标定的：
 *     - CJK：1.0 token/字（贴近真实）
 *     - ASCII：2.5 chars/token（**保守偏高**）—— 12 个真实样本全部高估，
 *       宁可早压缩也不漏判（漏判 = 上下文溢出）。
 *
 *   用途边界：**只用于「预算判定」**（何时压缩 / 固定开销多大）。
 *   持久化裁剪（estimateMessagesTokens / trimTranscriptForPersistence）刻意
 *   保持原来的保守算法 —— 改了会让历史 transcript 大面积重裁剪。
 */
export function estimateTextTokens(text: string): TokenCount {
  if (text.length === 0) return 0;
  let wide = 0;
  for (const ch of text) {
    if (isWideChar(ch)) wide += 1;
  }
  const narrow = text.length - wide;
  return wide + Math.ceil(narrow / 2.5);
}

/** CJK / 全角 / 假名 / 谚文 —— 这些字符在主流 BPE 里接近 1 token/字。 */
function isWideChar(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (
    (c >= 0x3000 && c <= 0x303f) || // CJK 标点
    (c >= 0x3040 && c <= 0x30ff) || // 假名
    (c >= 0x3400 && c <= 0x4dbf) || // CJK 扩展 A
    (c >= 0x4e00 && c <= 0x9fff) || // CJK 基本区
    (c >= 0xac00 && c <= 0xd7af) || // 谚文
    (c >= 0xf900 && c <= 0xfaff) || // CJK 兼容表意
    (c >= 0xff00 && c <= 0xffef) // 全角形式
  );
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
