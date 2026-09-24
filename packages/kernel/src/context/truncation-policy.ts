// SPEC §6.5 TruncationPolicy 四种策略：
//   none
//   sliding_window { keepRecentTurns, keepFirstTurn }
//   token_window  { maxHistoryTokens, keepFirstTurn }
//   hybrid       { softTurns, hardTokens, compactBeforeDrop }
//
// 关键约束：
//   - 截断必须在消息边界（轮次边界）进行，不得切断 tool_use/tool_result 配对
//   - compactBeforeDrop=true 时，丢弃前先生成 L1 摘要并保留
//   - keepFirstTurn=true 时，永远保留首条用户消息（通常是任务总目标），并置于 history 头部
//     且标记 `[任务目标·未压缩]`

import type { Message, TokenCount, TruncationPolicy } from '@shanhai/contracts';
import { estimateCharsToTokens } from '@shanhai/contracts';
import {
  checkInvariants,
  findRecentTurnBoundary,
  isValidOpenAiSequence,
} from '../compactor/invariants.ts';

export interface ApplyTruncationInput {
  messages: Message[];
  policy: TruncationPolicy;
  protectRecentTurns?: number;
  estimateTokens?: (text: string) => number;
  compactBeforeDrop?: (messages: Message[]) => Promise<Array<{ id: string; summary: string }>>;
}

export interface TruncationResult {
  messages: Message[];
  droppedMessageIds: string[];
  synthesizedSummaries: Array<{ id: string; summary: string }>;
  boundedByPolicy: boolean;
}

export const DEFAULT_PROTECT_TURNS = 3;

export async function applyTruncation(input: ApplyTruncationInput): Promise<TruncationResult> {
  const estimate: (text: string) => number =
    input.estimateTokens ?? ((text) => estimateCharsToTokens(text.length));
  const protect = input.protectRecentTurns ?? DEFAULT_PROTECT_TURNS;

  switch (input.policy.kind) {
    case 'none':
      return {
        messages: input.messages,
        droppedMessageIds: [],
        synthesizedSummaries: [],
        boundedByPolicy: true,
      };

    case 'sliding_window':
      return slidingWindow(
        input.messages,
        input.policy.keepRecentTurns,
        input.policy.keepFirstTurn,
        protect,
        estimate,
        input.compactBeforeDrop,
      );

    case 'token_window':
      return tokenWindow(
        input.messages,
        input.policy.maxHistoryTokens,
        input.policy.keepFirstTurn,
        protect,
        estimate,
        input.compactBeforeDrop,
      );

    case 'hybrid':
      return hybrid(
        input.messages,
        input.policy.softTurns,
        input.policy.hardTokens,
        input.policy.compactBeforeDrop,
        protect,
        estimate,
        input.compactBeforeDrop,
      );
  }
}

async function slidingWindow(
  messages: Message[],
  keepRecentTurns: number,
  keepFirstTurn: boolean,
  protect: number,
  estimate: (s: string) => number,
  compactBeforeDrop?: (m: Message[]) => Promise<Array<{ id: string; summary: string }>>,
): Promise<TruncationResult> {
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  const firstTurnEnd = firstUserIdx >= 0 ? firstUserIdx + 1 : 0;
  const head = keepFirstTurn ? messages.slice(0, firstTurnEnd) : [];
  const tailStartIdx = Math.max(firstTurnEnd, messages.length - keepRecentTurns * 2);
  const safeStart = Math.min(tailStartIdx, findRecentTurnBoundary(messages));
  const tail = messages.slice(Math.max(0, messages.length - keepRecentTurns * 2));

  const candidates = messages.slice(
    safeStart,
    Math.max(safeStart, messages.length - keepRecentTurns * 2),
  );
  return assembleResult(messages, head, candidates, tail, protect, estimate, compactBeforeDrop);
}

async function tokenWindow(
  messages: Message[],
  maxHistoryTokens: TokenCount,
  keepFirstTurn: boolean,
  protect: number,
  estimate: (s: string) => number,
  compactBeforeDrop?: (m: Message[]) => Promise<Array<{ id: string; summary: string }>>,
): Promise<TruncationResult> {
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  const firstTurnEnd = firstUserIdx >= 0 ? firstUserIdx + 1 : 0;
  const head = keepFirstTurn ? messages.slice(0, firstTurnEnd) : [];

  let used = head.reduce((s, m) => s + messageTokens(m, estimate), 0);
  const tail: Message[] = [];
  for (let i = messages.length - 1; i >= firstTurnEnd; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    const t = messageTokens(m, estimate);
    if (used + t > maxHistoryTokens) break;
    tail.unshift(m);
    used += t;
  }
  const safeStart = Math.max(firstTurnEnd, messages.length - tail.length);
  const candidates = messages.slice(safeStart, messages.length - tail.length);
  return assembleResult(messages, head, candidates, tail, protect, estimate, compactBeforeDrop);
}

async function hybrid(
  messages: Message[],
  softTurns: number,
  hardTokens: TokenCount,
  compactBeforeDropFlag: boolean,
  protect: number,
  estimate: (s: string) => number,
  compact?: (m: Message[]) => Promise<Array<{ id: string; summary: string }>>,
): Promise<TruncationResult> {
  if (messages.length <= softTurns * 2) {
    return { messages, droppedMessageIds: [], synthesizedSummaries: [], boundedByPolicy: true };
  }
  const total = messages.reduce((s, m) => s + messageTokens(m, estimate), 0);
  if (total <= hardTokens) {
    return { messages, droppedMessageIds: [], synthesizedSummaries: [], boundedByPolicy: true };
  }
  return slidingWindow(
    messages,
    softTurns,
    true,
    protect,
    estimate,
    compactBeforeDropFlag ? compact : undefined,
  );
}

async function assembleResult(
  messages: Message[],
  head: Message[],
  dropped: Message[],
  tail: Message[],
  protect: number,
  estimate: (s: string) => number,
  compact?: (m: Message[]) => Promise<Array<{ id: string; summary: string }>>,
): Promise<TruncationResult> {
  void estimate;
  const protectedIds = new Set(
    messages.slice(Math.max(0, messages.length - protect * 2)).map((m) => m.id),
  );
  for (const m of dropped) {
    if (protectedIds.has(m.id))
      return { messages, droppedMessageIds: [], synthesizedSummaries: [], boundedByPolicy: false };
  }
  if (!isValidOpenAiSequence([...head, ...tail])) {
    return { messages, droppedMessageIds: [], synthesizedSummaries: [], boundedByPolicy: false };
  }
  const invariants = checkInvariants({ messages: [...head, ...tail], protectRecentTurns: protect });
  if (!invariants.ok)
    return { messages, droppedMessageIds: [], synthesizedSummaries: [], boundedByPolicy: false };

  let summaries: Array<{ id: string; summary: string }> = [];
  if (compact) {
    summaries = await compact(dropped);
  }
  return {
    messages: [...head, ...tail],
    droppedMessageIds: dropped.map((m) => m.id),
    synthesizedSummaries: summaries,
    boundedByPolicy: true,
  };
}

function messageTokens(m: Message, estimate: (s: string) => number): TokenCount {
  // Message.tokens 是内核维护的权威计数；仅在其缺失/非法时退回字符估算（估算会漏掉非 text part，严重低估）
  if (typeof m.tokens === 'number' && Number.isFinite(m.tokens) && m.tokens > 0) return m.tokens;
  const text = (m.parts as Array<{ type?: string; text?: string }>)
    .map((p) => (p.type === 'text' ? (p.text ?? '') : ''))
    .join('\n');
  return estimate(text);
}

export function defaultHybridPolicy(): TruncationPolicy {
  return { kind: 'hybrid', softTurns: 40, hardTokens: 0, compactBeforeDrop: true };
}

export function effectiveProtectTurns(
  policy: TruncationPolicy,
  fallback = DEFAULT_PROTECT_TURNS,
): number {
  switch (policy.kind) {
    case 'sliding_window':
      return Math.min(policy.keepRecentTurns, 64);
    case 'token_window':
      return fallback;
    case 'hybrid':
      return Math.min(policy.softTurns, 64);
    default:
      return fallback;
  }
}
