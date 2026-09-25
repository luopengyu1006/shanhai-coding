import type { CompactInput, CompactorOutput, Message } from '@shanhai/contracts';

export interface L1CompactorDeps {
  summarize(
    messages: Array<{ role: string; content: string }>,
    sessionGoal: string,
  ): Promise<{
    summary: string;
    preservedFacts: CompactorOutput['preservedFacts'];
    confidence: number;
  }>;
}

export interface L1TriggerInput {
  usageRatio: number;
  historyTokens: number;
  protectRecentTurns: number;
  historyBudget: number;
  watermarkWarn: number;
  watermarkForce: number;
}

export type L1Trigger = 'none' | 'plan' | 'execute';

export function planL1Trigger(input: L1TriggerInput): L1Trigger {
  if (input.usageRatio >= input.watermarkForce) return 'execute';
  if (input.usageRatio >= input.watermarkWarn) return 'plan';
  if (input.historyTokens > input.historyBudget) return 'execute';
  return 'none';
}

export class L1Compactor {
  constructor(private readonly deps: L1CompactorDeps) {}

  async compact(input: CompactInput): Promise<CompactorOutput> {
    if (input.messages.length === 0) {
      return { summary: '', tokens: 0, preservedFacts: [], droppedMessageIds: [], confidence: 1 };
    }
    const safeMessages = input.messages.slice(-Math.max(1, 6 - 0));
    const safeIdx = input.messages.length - safeMessages.length;
    const compactable = input.messages.slice(0, safeIdx);
    const flat = compactable.map((m) => ({ role: m.role, content: serializeParts(m.parts) }));
    const out = await this.deps.summarize(flat, input.sessionGoal);
    const dropped = compactable.map((m) => m.id);
    // SPEC §6.2：压缩产出的摘要必须带前缀标记；tokens 按最终注入文本（含前缀）计算
    const summary = `[L1 轮次摘要] ${out.summary}`;
    const tokens = Math.ceil(summary.length / 3.6);
    return {
      summary,
      tokens,
      preservedFacts: out.preservedFacts,
      droppedMessageIds: dropped,
      confidence: out.confidence,
    };
  }
}

type LoosePart = {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  content?: unknown;
};

function serializeParts(parts: unknown[]): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((p) => {
      const part = p as LoosePart;
      const partType = part.type;
      if (partType === 'text' && typeof part.text === 'string') return part.text as string;
      if (partType === 'tool_use') return `[tool_use ${String(part.name ?? '')}]`;
      if (partType === 'tool_result') {
        const c = part.content as { kind?: string; text?: string } | undefined;
        return c?.text ?? '';
      }
      if (partType === 'reasoning' && typeof part.text === 'string')
        return `[reasoning] ${part.text as string}`;
      return '';
    })
    .filter((s) => s.length > 0)
    .join('\n');
}

export function buildInputFromMessages(
  messages: Message[],
  sessionGoal: string,
  _protectRecentTurns: number,
  focusHints: string[] = [],
): CompactInput {
  return {
    level: 1,
    messages: messages.map((m) => ({
      id: m.id,
      role: m.role,
      parts: m.parts,
      createdAt: m.createdAt,
    })),
    sessionGoal,
    focusHints,
  };
}

export const MIN_L1_TURNS_TO_COMPACT = 4;

export function shouldRunL1(messages: Message[], protectRecentTurns: number): boolean {
  return messages.length >= Math.max(protectRecentTurns + 2, MIN_L1_TURNS_TO_COMPACT);
}
