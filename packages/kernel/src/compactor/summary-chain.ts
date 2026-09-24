// SPEC §6.2 金字塔摘要链：
//   L3 全局会话摘要（~500-1500 tokens，每会话 1 条，随进展增量更新）
//   L2 阶段摘要（每条 ~300-600 tokens，"阶段" = 一个语义目标）
//   L1 轮次摘要（每条 ~80-200 tokens，1 个 assistant + 其 tool 循环）
//   L0 原始消息
//   rebuild 顺序：L3 → L2 → L1 → L0
// PreservedFact.kind ∈ {decision | file_changed | constraint | todo | error_resolved | api_contract | user_preference}
// 关键约束（M2-02 守护）：
//   - 不压缩未闭合的工具调用链（存在 tool_use 但无 tool_result）
//   - 不压缩最近 protectRecentTurns 轮次
//   - 压缩后消息序列仍合法 OpenAI 序列（tool 消息紧跟其 assistant tool_calls）

import type {
  CompactInput,
  CompactorOutput,
  Message,
  PreservedFact,
  TokenCount,
} from '@shanhai/contracts';
import { newMessageId } from '@shanhai/contracts';

export type CompactorLevel = 1 | 2 | 3;

export interface PyramidSummary {
  level: CompactorLevel;
  summary: string;
  tokens: TokenCount;
  preservedFacts: PreservedFact[];
  sourceMessageIds: string[];
  supersededMessageIds: string[];
  confidence: number;
}

export interface SummaryChainState {
  l3: PyramidSummary | null;
  l2: PyramidSummary[];
  l1: PyramidSummary[];
  updatedAt: string;
}

export function emptyChain(): SummaryChainState {
  return { l3: null, l2: [], l1: [], updatedAt: new Date().toISOString() };
}

export function totalChainTokens(chain: SummaryChainState): TokenCount {
  let n = 0;
  if (chain.l3) n += chain.l3.tokens;
  for (const l of chain.l2) n += l.tokens;
  for (const l of chain.l1) n += l.tokens;
  return n;
}

export interface IncrementalUpdateInput {
  previousL3: string | null;
  previousFacts: PreservedFact[];
  newTurnSummary: string;
  newFacts: PreservedFact[];
  newSessionGoal: string;
  compactorL3Update: L3UpdateFn;
}

export type L3UpdateFn = (params: {
  previousSummary: string | null;
  previousFacts: PreservedFact[];
  newTurnSummary: string;
  newFacts: PreservedFact[];
  sessionGoal: string;
}) => Promise<{ summary: string; preservedFacts: PreservedFact[]; confidence: number }>;

export async function updateL3Incremental(input: IncrementalUpdateInput): Promise<PyramidSummary> {
  const out = await input.compactorL3Update({
    previousSummary: input.previousL3,
    previousFacts: input.previousFacts,
    newTurnSummary: input.newTurnSummary,
    newFacts: input.newFacts,
    sessionGoal: input.newSessionGoal,
  });
  const text = `[L3 全局摘要] ${out.summary}`;
  const tokens = Math.ceil(text.length / 3.6);
  return {
    level: 3,
    summary: text,
    tokens,
    preservedFacts: out.preservedFacts,
    sourceMessageIds: [],
    supersededMessageIds: [],
    confidence: out.confidence,
  };
}

export function mergeL2(
  l2: PyramidSummary[],
  newSummary: PyramidSummary,
  maxL2Count = 8,
): PyramidSummary[] {
  const next = [...l2, newSummary];
  if (next.length <= maxL2Count) return next;
  return next.slice(next.length - maxL2Count);
}

export function mergeL1(
  l1: PyramidSummary[],
  newSummary: PyramidSummary,
  maxL1Count = 20,
): PyramidSummary[] {
  const next = [...l1, newSummary];
  if (next.length <= maxL1Count) return next;
  return next.slice(next.length - maxL1Count);
}

export interface CompactTurnInput {
  messages: Message[];
  sessionGoal: string;
  level: CompactorLevel;
  focusHints?: string[];
  summarizer: CompactorFn;
}

export type CompactorFn = (input: CompactInput) => Promise<CompactorOutput>;

export async function compactTurn(input: CompactTurnInput): Promise<PyramidSummary> {
  const compactInput: CompactInput = {
    level: input.level,
    messages: input.messages.map((m) => ({
      id: m.id,
      role: m.role,
      parts: m.parts,
      createdAt: m.createdAt,
    })),
    sessionGoal: input.sessionGoal,
    focusHints: input.focusHints ?? [],
  };
  const out = await input.summarizer(compactInput);
  const levelLabel = input.level === 1 ? '轮次' : input.level === 2 ? '阶段' : '全局';
  const header = `[L${input.level} ${levelLabel}摘要]`;
  const text = `${header} ${out.summary}`;
  const tokens = Math.ceil(text.length / 3.6);
  return {
    level: input.level,
    summary: text,
    tokens,
    preservedFacts: out.preservedFacts,
    sourceMessageIds: input.messages.map((m) => m.id),
    supersededMessageIds: out.droppedMessageIds,
    confidence: out.confidence,
  };
}

export function mergeStageSummariesIntoL2(
  l1s: PyramidSummary[],
  sessionGoal: string,
  summarizer: CompactorFn,
  _maxL2Count = 8,
): Promise<PyramidSummary> {
  if (l1s.length === 0)
    return Promise.resolve({
      level: 2,
      summary: '[L2 阶段摘要] (空)',
      tokens: 0,
      preservedFacts: [],
      sourceMessageIds: [],
      supersededMessageIds: [],
      confidence: 1,
    });
  const fakeMessages: Message[] = l1s.flatMap((l1) => [
    {
      id: newMessageId(),
      role: 'assistant',
      parts: [{ type: 'text', text: l1.summary }],
      tokens: l1.tokens,
      createdAt: new Date().toISOString(),
      compactionLevel: 1,
      meta: {},
    },
  ]);
  return compactTurn({
    messages: fakeMessages,
    sessionGoal,
    level: 2,
    summarizer,
  });
}
