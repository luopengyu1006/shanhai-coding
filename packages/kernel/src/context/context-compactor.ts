import type { LlmMessage, PreservedFact, RunId, SessionId, TokenCount } from '@shanhai/contracts';
import {
  estimateCharsToTokens,
  estimateTextTokens,
  IMAGE_TOKEN_ESTIMATE,
} from '@shanhai/contracts';
import { allocateContextBudget } from './context-budget.ts';

export interface ExternalizeResult {
  artifactId: string;
  summary: string;
  bytes: number;
}

export interface CompactionHooks {
  externalize?: (input: {
    content: string;
    toolName: string;
    toolCallId?: string;
    sessionId?: SessionId;
    runId?: RunId;
  }) => Promise<ExternalizeResult | null>;
  summarize?: (input: {
    messages: LlmMessage[];
    goal: string;
    sessionId?: SessionId;
    runId?: RunId;
  }) => Promise<{ summary: string; preservedFacts?: PreservedFact[] } | null>;
}

export interface CompactContextInput {
  messages: readonly LlmMessage[];
  windowTokens: number;
  fixedTokens: number;
  keepRecentTurns: number;
  sessionId?: SessionId;
  runId?: RunId;
  force?: boolean;
  hooks?: CompactionHooks;
  externalizeThreshold?: number;
}

export interface CompactContextResult {
  messages: LlmMessage[];
  level: 1 | 2 | 3;
  fromTokens: TokenCount;
  toTokens: TokenCount;
  externalized: number;
  summarized: number;
  dropped: number;
  summary: string | null;
  /**
   * §7.3：摘要 hook 返回的「不可遗忘事实」。
   *   orchestrator 据此回填工作记忆（backfillPreservedFacts），避免压缩把关键决策丢出上下文。
   */
  preservedFacts: PreservedFact[];
}

const DEFAULT_EXTERNALIZE_THRESHOLD = 4096;
const MIN_HISTORY_TOKENS = 4000;
const SUMMARY_PREFIX = '[L1 上下文摘要]';

export function countLlmMessageTokens(m: LlmMessage): TokenCount {
  // §M4-18-a：多模态消息按 parts 估算（图片固定 token，文本按字符）。
  if (m.parts && m.parts.length > 0) {
    let total = 0;
    for (const part of m.parts) {
      if (part.type === 'image') total += IMAGE_TOKEN_ESTIMATE;
      else if (part.type === 'text') total += estimateTextTokens(part.text);
    }
    return total;
  }
  // §M5-13.3：文本走「CJK/ASCII 分算」的估算器。
  //   这里只用于**预算判定**（何时压缩、固定开销多大）—— 混算的 chars/3.5
  //   会系统性低估约 20%，让压缩触发过晚，真实 token 冲过模型硬上限。
  //   持久化裁剪那套（estimateMessagesTokens）保持原样，不受影响。
  const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
  let toolChars = 0;
  if (m.toolCalls) {
    for (const c of m.toolCalls) {
      toolChars += c.name.length + JSON.stringify(c.args ?? {}).length + 24;
    }
  }
  return estimateTextTokens(content) + estimateCharsToTokens(toolChars);
}

export function countLlmMessagesTokens(messages: readonly LlmMessage[]): TokenCount {
  let total = 0;
  for (const m of messages) total += countLlmMessageTokens(m);
  return total;
}

export function historyBudgetFor(input: { windowTokens: number; fixedTokens: number }): TokenCount {
  const budget = allocateContextBudget({
    contextWindow: input.windowTokens,
    minHistoryTokens: MIN_HISTORY_TOKENS,
    safetyMarginRatio: 0.02,
    minOutputReserve: 4000,
    maxOutputReserve: 32000,
    systemCoreTokens: Math.max(0, input.fixedTokens),
    systemProjectTokens: 0,
    systemMemoryTokens: 0,
    toolsTokens: 0,
    currentTurnTokens: 0,
  });
  if (budget.allocations.history < MIN_HISTORY_TOKENS) {
    return Math.max(100, Math.floor(input.windowTokens * 0.5));
  }
  return budget.allocations.history;
}

export async function compactContext(
  input: CompactContextInput,
): Promise<CompactContextResult | null> {
  const fromTokens = countLlmMessagesTokens(input.messages);
  const budget = historyBudgetFor({
    windowTokens: input.windowTokens,
    fixedTokens: input.fixedTokens,
  });
  const trigger = input.force ? Math.floor(budget * 0.75) : budget;
  if (fromTokens <= trigger || budget <= 0) return null;

  const target = Math.max(MIN_HISTORY_TOKENS / 2, Math.floor(budget * 0.6));
  let messages = input.messages.map((m) => ({ ...m }));
  let externalized = 0;
  let summarized = 0;
  let dropped = 0;
  let summary: string | null = null;
  let preservedFacts: PreservedFact[] = [];

  const range = findCompactionRange(messages, input.keepRecentTurns);
  if (range === null) return null;

  if (input.hooks?.externalize) {
    const externalizedResult = await externalizeToolResults(
      messages,
      range,
      input.externalizeThreshold ?? DEFAULT_EXTERNALIZE_THRESHOLD,
      input.hooks.externalize,
      input.sessionId,
      input.runId,
    );
    messages = externalizedResult.messages;
    externalized = externalizedResult.count;
  }
  let level: 1 | 2 | 3 = 1;
  if (countLlmMessagesTokens(messages) <= target) {
    return finish(
      level,
      messages,
      fromTokens,
      externalized,
      summarized,
      dropped,
      summary,
      preservedFacts,
    );
  }

  level = 2;
  const summaryEnd = safeBoundaryAtOrBefore(
    messages,
    range.start + Math.max(1, Math.floor((range.end - range.start) * 0.6)),
    range.start,
  );
  const toSummarize = messages.slice(range.start, summaryEnd);
  if (toSummarize.length > 0) {
    const goal = findGoal(messages);
    const fromHook = await input.hooks?.summarize?.({
      messages: toSummarize,
      goal,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    });
    const text =
      fromHook?.summary ??
      deterministicSummary(toSummarize, goal, Math.max(400, Math.min(4000, target * 2)));
    preservedFacts = fromHook?.preservedFacts ?? [];
    summary = `${SUMMARY_PREFIX}\n${text}`;
    messages = [
      ...messages.slice(0, range.start),
      { role: 'system', content: summary },
      ...messages.slice(summaryEnd),
    ];
    summarized = toSummarize.length;
  }
  if (countLlmMessagesTokens(messages) <= target) {
    return finish(
      level,
      messages,
      fromTokens,
      externalized,
      summarized,
      dropped,
      summary,
      preservedFacts,
    );
  }

  level = 3;
  const before = messages.length;
  messages = hardDrop(messages, input.keepRecentTurns);
  dropped = Math.max(0, before - messages.length);
  return finish(
    level,
    messages,
    fromTokens,
    externalized,
    summarized,
    dropped,
    summary,
    preservedFacts,
  );
}

function finish(
  level: 1 | 2 | 3,
  messages: LlmMessage[],
  fromTokens: TokenCount,
  externalized: number,
  summarized: number,
  dropped: number,
  summary: string | null,
  preservedFacts: PreservedFact[],
): CompactContextResult {
  return {
    messages,
    level,
    fromTokens,
    toTokens: countLlmMessagesTokens(messages),
    externalized,
    summarized,
    dropped,
    summary,
    preservedFacts,
  };
}

export function findCompactionRange(
  messages: readonly LlmMessage[],
  keepRecentTurns: number,
): { start: number; end: number } | null {
  const firstUser = messages.findIndex((m) => m.role === 'user');
  const start = firstUser >= 0 ? firstUser + 1 : 0;
  const protectedStart = Math.max(start, messages.length - Math.max(1, keepRecentTurns) * 2);
  let end = protectedStart;
  while (end > start && messages[end]?.role === 'tool') end -= 1;
  if (end <= start) return null;
  return { start, end };
}

function safeBoundaryAtOrBefore(
  messages: readonly LlmMessage[],
  desired: number,
  floor: number,
): number {
  let idx = Math.min(desired, messages.length);
  while (idx > floor && messages[idx]?.role === 'tool') idx -= 1;
  return Math.max(floor, idx);
}

async function externalizeToolResults(
  messages: readonly LlmMessage[],
  range: { start: number; end: number },
  threshold: number,
  externalize: NonNullable<CompactionHooks['externalize']>,
  sessionId?: SessionId,
  runId?: RunId,
): Promise<{ messages: LlmMessage[]; count: number }> {
  const next = messages.map((m) => ({ ...m }));
  let count = 0;
  for (let i = range.start; i < range.end; i += 1) {
    const m = next[i];
    if (!m || m.role !== 'tool') continue;
    const text = typeof m.content === 'string' ? m.content : '';
    if (text.length <= threshold || text.startsWith('[artifact ')) continue;
    try {
      const stored = await externalize({
        content: text,
        toolName: m.name ?? 'tool',
        ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(runId ? { runId } : {}),
      });
      if (!stored) continue;
      next[i] = {
        ...m,
        content: `[artifact ${stored.artifactId}] ${stored.summary}（原文 ${stored.bytes} 字节，可用 artifact_read 读取）`,
      };
      count += 1;
    } catch {
      // 外部化失败不阻断压缩；后续摘要/丢弃仍可继续
    }
  }
  return { messages: next, count };
}

function findGoal(messages: readonly LlmMessage[]): string {
  const first = messages.find((m) => m.role === 'user' && typeof m.content === 'string');
  return typeof first?.content === 'string' ? first.content.slice(0, 400) : '';
}

function deterministicSummary(
  messages: readonly LlmMessage[],
  goal: string,
  maxChars: number,
): string {
  const lines: string[] = [];
  if (goal.length > 0) lines.push(`任务目标: ${goal.slice(0, 200)}`);
  for (const m of messages) {
    const content = typeof m.content === 'string' ? m.content : '';
    if (m.role === 'user') {
      lines.push(`- 用户: ${truncate(content, 200)}`);
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      lines.push(`- 助手调用: ${m.toolCalls.map((c) => c.name).join(', ')}`);
    } else if (m.role === 'assistant') {
      lines.push(`- 助手: ${truncate(content, 160)}`);
    } else if (m.role === 'tool') {
      lines.push(`- 工具结果${m.name ? `(${m.name})` : ''}: ${truncate(content, 160)}`);
    }
    if (lines.join('\n').length >= maxChars) break;
  }
  return truncate(lines.join('\n'), maxChars);
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function hardDrop(messages: readonly LlmMessage[], keepRecentTurns: number): LlmMessage[] {
  const summaryIdx = messages.findIndex(
    (m) =>
      m.role === 'system' && typeof m.content === 'string' && m.content.startsWith(SUMMARY_PREFIX),
  );
  const firstUser = messages.findIndex((m) => m.role === 'user');
  const headEnd = Math.max(firstUser + 1, summaryIdx >= 0 ? summaryIdx + 1 : 0);
  let tailStart = Math.max(headEnd, messages.length - Math.max(1, keepRecentTurns) * 2);
  while (tailStart > headEnd && messages[tailStart]?.role === 'tool') tailStart -= 1;
  const head = messages.slice(0, headEnd);
  const tail = messages.slice(tailStart);
  if (head.length + tail.length >= messages.length) return [...messages];
  return [...head, ...tail];
}
