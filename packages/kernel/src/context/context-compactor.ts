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
    /**
     * §2A：区间内已有的摘要正文（不含前缀）。hook 应把它当作「已知背景」与新对话合并，
     *   而不是对摘要再摘要 —— 否则每轮压缩都会丢掉一部分旧结论。
     */
    previousSummary?: string;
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
  /** §2A 迟滞：本 run 内已发生的压缩次数（>0 表示这次是连续压缩）。 */
  compactionStreak?: number;
  /** §2A 迟滞：距上次压缩间隔的轮次数；未压缩过时不传。 */
  turnsSinceCompaction?: number;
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
// §文件账本：read_file 结果优先外置（阈值比通用工具结果低），
//   压缩后模型可凭账本里的 artifact 引用直接取回，不必重新扫盘。
const READ_FILE_EXTERNALIZE_THRESHOLD = 1200;
const FILE_LEDGER_MAX_ENTRIES = 30;
const FILE_READ_TOOLS = new Set(['read_file']);
const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file']);
const MIN_HISTORY_TOKENS = 4000;
const SUMMARY_PREFIX = '[L1 上下文摘要]';

// §2A 迟滞：避免「压到 60% → 工具结果立刻回涨 → 再压」的反复压缩。
//   - 同一 run 内两次压缩至少间隔 MIN_COMPACT_INTERVAL_TURNS 轮；
//   - 只有超过预算 CRITICAL_OVERFLOW_RATIO 倍时才无视间隔（防止真的溢出）；
//   - 连续压缩时把目标压到 TARGET_RATIO_REPEAT，一次压到位。
const MIN_COMPACT_INTERVAL_TURNS = 3;
const CRITICAL_OVERFLOW_RATIO = 1.15;
const TARGET_RATIO_FIRST = 0.5;
// §2A：重复压缩的目标从 0.35 提到 0.45 —— 0.35 一次丢掉 65% 历史，
//   在长 agentic 会话里会把还在用的工具证据成片删掉。0.45 仍能制造
//   足够的 headroom（避免下一轮立刻回涨），但不会「压一次就失忆」。
const TARGET_RATIO_REPEAT = 0.45;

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

  // §2A 迟滞 1：同一 run 内刚压过就跳过一次（除非已经严重超出预算）。
  //   工具密集会话里单条工具结果可达 30–50K token，压到 60% 后立刻又超，
  //   不加冷却就会形成「压缩 → 回涨 → 再压缩」的抖动。
  const streak = input.compactionStreak ?? 0;
  if (
    !input.force &&
    streak > 0 &&
    (input.turnsSinceCompaction ?? Number.POSITIVE_INFINITY) < MIN_COMPACT_INTERVAL_TURNS &&
    fromTokens <= Math.floor(budget * CRITICAL_OVERFLOW_RATIO)
  ) {
    return null;
  }

  // §2A 迟滞 2：连续压缩时目标压得更狠，避免下一轮立刻再次触发。
  const targetRatio = streak > 0 ? TARGET_RATIO_REPEAT : TARGET_RATIO_FIRST;
  const target = Math.max(MIN_HISTORY_TOKENS / 2, Math.floor(budget * targetRatio));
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
  // §2A 增量摘要：区间内已有摘要时，把它作为「已知背景」传给 hook 合并，
  //   并从待摘要消息里剔除 —— 否则等于对摘要再做一次摘要，每压一次丢一部分旧结论。
  const prevSummaryIdx = messages.findIndex(
    (m, i) =>
      i >= range.start &&
      i < summaryEnd &&
      m.role === 'system' &&
      typeof m.content === 'string' &&
      m.content.startsWith(SUMMARY_PREFIX),
  );
  const rawPrevSummary = prevSummaryIdx >= 0 ? String(messages[prevSummaryIdx]?.content ?? '') : '';
  // 去掉前缀再交给 hook —— 否则 hook 返回后本函数会再包一次 SUMMARY_PREFIX，出现双重前缀。
  const previousSummary =
    rawPrevSummary.length > 0
      ? rawPrevSummary.slice(SUMMARY_PREFIX.length).replace(/^\n+/, '')
      : undefined;
  const toSummarize = messages
    .slice(range.start, summaryEnd)
    .filter((_, i) => range.start + i !== prevSummaryIdx);
  if (toSummarize.length > 0) {
    const goal = findGoal(messages);
    const fromHook = await input.hooks?.summarize?.({
      messages: toSummarize,
      goal,
      ...(previousSummary ? { previousSummary } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    });
    const baseText =
      fromHook?.summary ??
      deterministicSummary(toSummarize, goal, Math.max(400, Math.min(4000, target * 2)));
    preservedFacts = fromHook?.preservedFacts ?? [];
    // §文件账本：确定性生成（不经模型改写），避免压缩后「忘了读过什么」而重新探索。
    //   同时把 write/edit 之后的旧快照标为过期，防止模型把过期内容当真。
    const ledger = buildFileLedger(messages);
    summary =
      ledger.length > 0
        ? `${SUMMARY_PREFIX}\n${baseText}\n\n${ledger}`
        : `${SUMMARY_PREFIX}\n${baseText}`;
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
    if (m?.role !== 'tool') continue;
    const text = typeof m.content === 'string' ? m.content : '';
    // §文件账本：read_file 结果用更低的阈值外置 —— 文件内容是压缩后最常被重新读取的
    //   东西，留成 artifact 比让它被摘要吞掉更有价值。
    const minChars =
      m.name === 'read_file' ? Math.min(threshold, READ_FILE_EXTERNALIZE_THRESHOLD) : threshold;
    if (text.length <= minChars || text.startsWith('[artifact ')) continue;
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

/**
 * §文件账本：从消息序列里确定性提取「读过/改过哪些文件」。
 *   - 只输出元信息（路径 + artifact 引用），不复制内容，也不经模型改写；
 *   - 读之后又被 write/edit 的条目标为「快照过期」，避免模型把旧内容当真；
 *   - 没有 artifact 的读条目明确写「内容已压缩，需重新读取」——绝不谎称仍可获取。
 */
export function buildFileLedger(messages: readonly LlmMessage[]): string {
  const callById = new Map<string, { name: string; path: string }>();
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.toolCalls) continue;
    for (const c of m.toolCalls) {
      if (!FILE_READ_TOOLS.has(c.name) && !FILE_WRITE_TOOLS.has(c.name)) continue;
      const args = (c.args ?? {}) as Record<string, unknown>;
      const rawPath = args['path'];
      const p = typeof rawPath === 'string' ? rawPath : '';
      if (p.length > 0) callById.set(String(c.id), { name: c.name, path: p });
    }
  }
  if (callById.size === 0) return '';

  type Entry = {
    path: string;
    order: number;
    artifactId: string | null;
    lastKind: 'read' | 'write';
  };
  const entries = new Map<string, Entry>();
  let order = 0;
  for (const m of messages) {
    if (m.role !== 'tool' || !m.toolCallId) continue;
    const call = callById.get(String(m.toolCallId));
    if (!call) continue;
    order += 1;
    const content = typeof m.content === 'string' ? m.content : '';
    const artifact = /^\[artifact ([^\]\s]+)\]/.exec(content);
    const isRead = FILE_READ_TOOLS.has(call.name);
    entries.set(call.path, {
      path: call.path,
      order,
      lastKind: isRead ? 'read' : 'write',
      // 写之后旧快照立即失效；再次读取会刷新 artifact 引用
      artifactId: isRead ? (artifact?.[1] ?? null) : null,
    });
  }
  if (entries.size === 0) return '';

  const sorted = [...entries.values()]
    .sort((a, b) => b.order - a.order)
    .slice(0, FILE_LEDGER_MAX_ENTRIES);
  const lines = ['[文件账本] 仅元信息，不代表已记得内容；需要细节请重新读取或 artifact_read。'];
  for (const e of sorted) {
    if (e.lastKind === 'write') {
      lines.push(`- 改 ${e.path}（此前的读取快照已过期）`);
    } else if (e.artifactId) {
      lines.push(`- 读 ${e.path} [artifact ${e.artifactId}]`);
    } else {
      lines.push(`- 读 ${e.path}（内容已压缩，需重新读取）`);
    }
  }
  return lines.join('\n');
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
  // §2A：中段仍然保留**所有 user 消息**。
  //   用户意图是最贵的信号（原始要求、纠正、约束），硬删会让模型丢失任务前提；
  //   且 user 消息不参与 assistant/tool 配对，单独保留不破坏协议序列。
  const keptUser: LlmMessage[] = [];
  for (let i = headEnd; i < tailStart; i += 1) {
    const m = messages[i];
    if (m?.role === 'user') keptUser.push(m);
  }
  const head = messages.slice(0, headEnd);
  const tail = messages.slice(tailStart);
  if (head.length + keptUser.length + tail.length >= messages.length) return [...messages];
  return [...head, ...keptUser, ...tail];
}
