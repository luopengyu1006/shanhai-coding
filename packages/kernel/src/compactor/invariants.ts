// SPEC §6.2 压缩不变量守卫：
//   1) 不压缩未闭合的工具调用链（存在 tool_use 但尚无对应 tool_result）
//   2) 不压缩最近 protectRecentTurns 轮次
//   3) 压缩后序列仍合法 OpenAI 序列（tool 消息紧跟其 assistant tool_calls）

import type { ContentPart, Message } from '@shanhai/contracts';

export type InvariantViolation =
  | 'open_tool_call_pair'
  | 'protected_recent_turn'
  | 'role_alternation'
  | 'orphan_tool_result'
  | 'mixed_tool_use_without_assistant'
  | 'empty_run';

export interface InvariantCheckResult {
  ok: boolean;
  violations: Array<{
    code: InvariantViolation;
    messageId: string;
    index: number;
    detail?: string;
  }>;
}

export interface InvariantCheckInput {
  messages: Message[];
  protectRecentTurns: number;
  boundary?: number;
}

export interface ToolUseCall {
  messageId: string;
  toolCallId: string;
}

export interface ToolResultCall {
  messageId: string;
  toolCallId: string;
}

function scanToolCallsInMessage(
  m: Message,
  open: Map<string, ToolUseCall>,
  orphans: ToolResultCall[],
): void {
  for (const part of m.parts) {
    const p = part as { type?: string; id?: string; toolCallId?: string };
    if (p.type === 'tool_use' && typeof p.id === 'string') {
      open.set(p.id, { messageId: m.id, toolCallId: p.id });
    } else if (p.type === 'tool_result' && typeof p.toolCallId === 'string') {
      if (open.has(p.toolCallId)) open.delete(p.toolCallId);
      else orphans.push({ messageId: m.id, toolCallId: p.toolCallId });
    }
  }
}

export function findOpenToolCalls(messages: Message[]): {
  open: ToolUseCall[];
  orphans: ToolResultCall[];
} {
  const open = new Map<string, ToolUseCall>();
  const orphans: ToolResultCall[] = [];
  for (const m of messages) {
    scanToolCallsInMessage(m, open, orphans);
  }
  return { open: Array.from(open.values()), orphans };
}

export function findRecentTurnBoundary(messages: Message[]): number {
  let turns = 0;
  let last = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'user' || m.role === 'assistant') {
      turns += 1;
      if (turns > 0) last = i;
    }
    if (turns >= 1) {
      // 至少保留当前正在进行的轮次
      last = i;
    }
  }
  return last;
}

function collectToolCallViolations(messages: Message[]): InvariantCheckResult['violations'] {
  const violations: InvariantCheckResult['violations'] = [];
  const { open, orphans } = findOpenToolCalls(messages);
  for (const u of open) {
    violations.push({
      code: 'open_tool_call_pair',
      messageId: u.messageId,
      index: -1,
      detail: u.toolCallId,
    });
  }
  for (const o of orphans) {
    violations.push({
      code: 'orphan_tool_result',
      messageId: o.messageId,
      index: -1,
      detail: o.toolCallId,
    });
  }
  return violations;
}

function collectProtectedTurnViolations(
  messages: Message[],
  boundary: number,
  protectRecentTurns: number,
): InvariantCheckResult['violations'] {
  const violations: InvariantCheckResult['violations'] = [];
  if (boundary >= messages.length) return violations;
  for (let i = boundary; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m) continue;
    const turnsFromEnd = messages.length - 1 - i;
    if (turnsFromEnd < protectRecentTurns * 2 && m.compactionLevel !== 0) {
      violations.push({
        code: 'protected_recent_turn',
        messageId: m.id,
        index: i,
        detail: `turn ${Math.floor(turnsFromEnd / 2)} within protectRecentTurns=${protectRecentTurns}`,
      });
    }
  }
  return violations;
}

function collectToolSequenceViolations(messages: Message[]): InvariantCheckResult['violations'] {
  const violations: InvariantCheckResult['violations'] = [];
  let lastAssistantHasToolUse = false;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m) continue;
    // 多轮 assistant 合法（不同 turn）；tool 消息必须紧跟带 tool_use 的 assistant
    const before = i > 0 ? messages[i - 1] : undefined;
    if (before && m.role === 'tool' && !lastAssistantHasToolUse) {
      violations.push({
        code: 'mixed_tool_use_without_assistant',
        messageId: m.id,
        index: i,
        detail: 'tool message not preceded by assistant with tool_use',
      });
    }
    lastAssistantHasToolUse =
      m.role === 'assistant' && m.parts.some((p) => (p as { type?: string }).type === 'tool_use');
  }
  return violations;
}

export function checkInvariants(input: InvariantCheckInput): InvariantCheckResult {
  if (input.messages.length === 0) {
    return { ok: true, violations: [] };
  }

  const violations: InvariantCheckResult['violations'] = collectToolCallViolations(input.messages);

  const boundary = input.boundary ?? findRecentTurnBoundary(input.messages);
  violations.push(
    ...collectProtectedTurnViolations(input.messages, boundary, input.protectRecentTurns),
  );

  violations.push(...collectToolSequenceViolations(input.messages));

  return { ok: violations.length === 0, violations };
}

export interface ProposedRange {
  startIndex: number;
  endIndex: number;
  targetMessageIds: string[];
}

export function chooseSafeCompactionRange(input: {
  messages: Message[];
  protectRecentTurns: number;
  desiredDropCount: number;
}): ProposedRange | null {
  const boundary = findRecentTurnBoundary(input.messages);
  const protectStart = Math.max(0, input.messages.length - input.protectRecentTurns * 2);
  const safeStart = Math.min(boundary, protectStart);

  const compactable = input.messages.slice(safeStart, Math.max(safeStart, protectStart));
  if (compactable.length === 0) return null;
  return {
    startIndex: safeStart,
    endIndex: Math.max(safeStart, protectStart),
    targetMessageIds: compactable.map((m) => m.id),
  };
}

export function isValidOpenAiSequence(messages: Message[]): boolean {
  const pending = new Set<string>();
  for (const m of messages) {
    for (const part of m.parts as ContentPart[]) {
      if (part.type === 'tool_use') {
        pending.add((part as { id: string }).id);
      } else if (part.type === 'tool_result') {
        const tcid = (part as { toolCallId: string }).toolCallId;
        if (pending.has(tcid)) pending.delete(tcid);
      }
    }
  }
  return pending.size === 0;
}
