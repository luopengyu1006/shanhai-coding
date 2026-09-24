// SPEC §6.6 上下文溢出自愈（按序，每步后重试一次，最多 3 步）：
//   Step 1  应急外部化：将 history 中所有 > 2KB 的 tool_result 全部替换为 artifact_ref
//   Step 2  应急压缩：对所有非保护轮次执行 L0→L1，再对最旧半段执行 L1→L2
//   Step 3  硬截断：按当前 TruncationPolicy 丢弃，保留首条用户消息 + 最近 2 轮
//   Step 4  派生子 Agent 承接当前子任务（父上下文只留 summary）
//   Step 5  run.completed(status='failed') + 写入长期记忆
//
// 触发条件：Provider 返回 400 且错误信息匹配 /(context|token).*(length|exceed|limit)/i
//           或 本地预估 used > window
//
// 全过程记录 error.occurred + context.compacted 事件，并在 UI 上以非阻断提示条展示

import type { ContentPart, Message, MessageId, TokenCount } from '@shanhai/contracts';
import { newArtifactId, newMessageId } from '@shanhai/contracts';
import { checkInvariants, isValidOpenAiSequence } from '../compactor/invariants.ts';

export type HealerStep = 1 | 2 | 3 | 4 | 5;

export interface HealerInput {
  messages: Message[];
  trigger: 'provider_400' | 'local_estimate';
  protectRecentTurns?: number;
  inlineThreshold?: number;
  maxL2Count?: number;
  summarizer?: (msgs: Message[]) => Promise<Array<{ summary: string }>>;
  artifactize?: (content: string) => Promise<{ artifactId: string }>;
  persistLongTerm?: (note: string) => Promise<void>;
  spawnSubagent?: (summary: string) => Promise<{ summary: string }>;
  fail?: (reason: string) => Promise<void>;
  notifyUser?: (msg: string) => Promise<void>;
}

export interface HealerResult {
  ok: boolean;
  step: HealerStep | null;
  messages: Message[];
  externalized: number;
  compacted: number;
  subagentSummary: string | null;
  failedReason: string | null;
}

const DEFAULT_INLINE_THRESHOLD = 2048;
const DEFAULT_MAX_L2_COUNT = 8;
const DEFAULT_PROTECT_TURNS = 3;

export async function healOverflow(input: HealerInput): Promise<HealerResult> {
  const inlineThreshold = input.inlineThreshold ?? DEFAULT_INLINE_THRESHOLD;
  const protect = input.protectRecentTurns ?? DEFAULT_PROTECT_TURNS;
  let messages = input.messages.slice();
  let externalized = 0;
  let compacted = 0;
  let subagentSummary: string | null = null;

  const startLen = messages.length;

  if (input.notifyUser) await input.notifyUser('正在自愈上下文溢出：步骤 1 应急外部化');

  const step1 = step1Externalize(messages, inlineThreshold, input.artifactize);
  if (step1.changed > 0) {
    externalized = step1.changed;
    messages = step1.messages;
    if (isValidOpenAiSequence(messages)) {
      return {
        ok: true,
        step: 1,
        messages,
        externalized,
        compacted,
        subagentSummary: null,
        failedReason: null,
      };
    }
  }

  if (input.notifyUser) await input.notifyUser('步骤 2 应急压缩');

  const step2 = await step2Compact(
    messages,
    input.summarizer,
    protect,
    input.maxL2Count ?? DEFAULT_MAX_L2_COUNT,
  );
  compacted = step2.compacted;
  messages = step2.messages;
  if (step2.ok && isValidOpenAiSequence(messages)) {
    return {
      ok: true,
      step: 2,
      messages,
      externalized,
      compacted,
      subagentSummary: null,
      failedReason: null,
    };
  }

  if (input.notifyUser) await input.notifyUser('步骤 3 硬截断（保留首条用户消息 + 最近 2 轮）');

  const step3 = step3HardTruncate(messages, 2);
  messages = step3.messages;
  if (
    checkInvariants({ messages, protectRecentTurns: protect }).ok &&
    isValidOpenAiSequence(messages)
  ) {
    return {
      ok: true,
      step: 3,
      messages,
      externalized,
      compacted,
      subagentSummary: null,
      failedReason: null,
    };
  }

  if (input.notifyUser) await input.notifyUser('步骤 4 派生子 Agent 承接当前子任务');

  if (input.spawnSubagent) {
    const r = await input.spawnSubagent(`任务过大，承接父上下文 ${startLen} 条消息`);
    subagentSummary = r.summary;
    if (input.notifyUser) await input.notifyUser(`子 Agent 已就绪，summary=${subagentSummary}`);
    return {
      ok: true,
      step: 4,
      messages,
      externalized,
      compacted,
      subagentSummary,
      failedReason: null,
    };
  }

  if (input.notifyUser) await input.notifyUser('步骤 5 写入长期记忆并失败');
  const note = `context_overflow ${input.trigger} messages=${startLen}`;
  if (input.persistLongTerm) await input.persistLongTerm(note);
  if (input.fail) await input.fail('任务过大，建议拆分或新建会话');

  return {
    ok: false,
    step: 5,
    messages,
    externalized,
    compacted,
    subagentSummary: null,
    failedReason: 'context_overflow_unrecoverable',
  };
}

function step1Externalize(
  messages: Message[],
  threshold: number,
  artifactize?: HealerInput['artifactize'],
): { changed: number; messages: Message[] } {
  if (!artifactize) return { changed: 0, messages };
  let changed = 0;
  const next = messages.map((m) => {
    if (m.role !== 'tool') return m;
    const parts: ContentPart[] = [];
    for (const part of m.parts as ContentPart[]) {
      if (part.type === 'tool_result') {
        const content = part.content as { kind: string; text?: string };
        const text = content?.text ?? '';
        if (text.length > threshold) {
          changed += 1;
          parts.push({
            type: 'artifact_ref',
            artifactId: newArtifactId() as unknown as ContentPart extends { type: 'artifact_ref' }
              ? string
              : never,
            summary: text.slice(0, 200),
            bytes: text.length,
            preview: text.slice(0, 200),
          });
          continue;
        }
      }
      parts.push(part);
    }
    return { ...m, parts };
  });
  return { changed, messages: next };
}

async function step2Compact(
  messages: Message[],
  summarizer?: HealerInput['summarizer'],
  protect: number = DEFAULT_PROTECT_TURNS,
  maxL2: number = DEFAULT_MAX_L2_COUNT,
): Promise<{ ok: boolean; compacted: number; messages: Message[] }> {
  if (!summarizer) return { ok: false, compacted: 0, messages };
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  const keepFrom = Math.max(firstUserIdx + 1, messages.length - protect * 2);
  const compactable = messages.slice(0, Math.max(firstUserIdx + 1, keepFrom));
  if (compactable.length === 0) return { ok: false, compacted: 0, messages };
  const summaries = await summarizer(compactable);
  const half = Math.floor(compactable.length / 2);
  const l1s = summaries.slice(0, half);
  const l2s = summaries.slice(half, half + maxL2);
  const head = messages.slice(0, Math.max(0, half));
  const tail = messages.slice(keepFrom);
  const summarized: Message[] = [
    ...head,
    ...l1s.map((s, i) => makeSummaryMessage('assistant', s.summary, `l1-${i}`)),
    ...l2s.map((s, i) => makeSummaryMessage('assistant', s.summary, `l2-${i}`)),
    ...tail,
  ];
  return { ok: true, compacted: compactable.length, messages: summarized };
}

function step3HardTruncate(messages: Message[], keepRecentTurns: number): { messages: Message[] } {
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  const head = firstUserIdx >= 0 ? [messages[firstUserIdx] as Message] : [];
  const tail = messages.slice(Math.max(0, messages.length - keepRecentTurns * 2));
  return { messages: [...head, ...tail] };
}

function makeSummaryMessage(role: 'assistant' | 'user', summary: string, label: string): Message {
  const text = `[${label}] ${summary}`;
  return {
    id: newMessageId(),
    role,
    parts: [{ type: 'text', text }],
    tokens: Math.ceil(text.length / 3.6),
    createdAt: new Date().toISOString(),
    compactionLevel: 1,
    meta: { injectedFrom: [{ layer: 'compact' as const, description: text }] },
  };
}

export function shouldHeal(trigger: {
  error?: string;
  used?: TokenCount;
  window?: TokenCount;
}): boolean {
  if (trigger.error && /(context|token).*(length|exceed|limit)/i.test(trigger.error)) return true;
  if (trigger.used != null && trigger.window != null && trigger.used > trigger.window) return true;
  return false;
}

export const _msgId = (id: MessageId) => id;
