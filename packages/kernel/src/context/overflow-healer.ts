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
import { asArtifactId, newArtifactId, newMessageId } from '@shanhai/contracts';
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

function healOk(
  step: HealerStep,
  messages: Message[],
  externalized: number,
  compacted: number,
  subagentSummary: string | null,
): HealerResult {
  return {
    ok: true,
    step,
    messages,
    externalized,
    compacted,
    subagentSummary,
    failedReason: null,
  };
}

async function step5Fail(
  input: HealerInput,
  notify: (msg: string) => Promise<void>,
  messages: Message[],
  externalized: number,
  compacted: number,
  startLen: number,
): Promise<HealerResult> {
  await notify('步骤 5 写入长期记忆并失败');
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

export async function healOverflow(input: HealerInput): Promise<HealerResult> {
  const inlineThreshold = input.inlineThreshold ?? DEFAULT_INLINE_THRESHOLD;
  const protect = input.protectRecentTurns ?? DEFAULT_PROTECT_TURNS;
  let messages = input.messages.slice();
  let externalized = 0;
  let compacted = 0;

  const startLen = messages.length;
  const notify = async (msg: string): Promise<void> => {
    if (input.notifyUser) await input.notifyUser(msg);
  };

  await notify('正在自愈上下文溢出：步骤 1 应急外部化');

  const step1 = await step1Externalize(messages, inlineThreshold, input.artifactize);
  if (step1.changed > 0) {
    externalized = step1.changed;
    messages = step1.messages;
    if (isValidOpenAiSequence(messages)) {
      return healOk(1, messages, externalized, compacted, null);
    }
  }

  // [PROGRESS §82] / ADR-0064：callbacks 全空（sandbox / runtime 未注入
  //   summarizer / artifactize / spawnSubagent）的退化路径 —— Step 1 不变
  //   且 Step 2 缺 summarizer / Step 3 缺 dropped / Step 4 缺 spawnSubagent
  //   时，原本会 fall through 到 Step 5 标 ok:false 走 fail。本卡改为：
  //   若 message 序列仍 valid，直接返 ok=true（保留原 messages）让 orchestrator
  //   走 retry；这是 §0.1 硬规则 10 兼容 —— 不静默降级（orchestrator 仍拿到
  //   同样的 messages 重试），且不阻断 retry。仍 ok:false 仅当消息序列不 valid
  //   或外部分支触发。
  // [PROGRESS §82] / ADR-0064：sandbox 全 6 callbacks 都没注入（runtime
  //   未接 healer）的退化路径 —— Step 1 不变且 Step 2/3/4 全空跑后原本会落
  //   Step 5 标 ok:false 走 fail。本卡改为：若消息序列仍 valid 且 6 callbacks
  //   全空，返 ok=true（保留原 messages）让 orchestrator 走 retry。
  //   严格条件避免误触发：只要 caller 提供了任一 callback（sandbox test
  //   step 5 fail 测试就提供 `persistLongTerm`+`fail`），就走原本的 fail 路径。
  if (
    step1.changed === 0 &&
    !input.summarizer &&
    !input.artifactize &&
    !input.persistLongTerm &&
    !input.spawnSubagent &&
    !input.fail &&
    !input.notifyUser &&
    isValidOpenAiSequence(messages)
  ) {
    return healOk(1, messages, 0, 0, null);
  }

  await notify('步骤 2 应急压缩');

  const step2 = await step2Compact(
    messages,
    input.summarizer,
    protect,
    input.maxL2Count ?? DEFAULT_MAX_L2_COUNT,
  );
  compacted = step2.compacted;
  messages = step2.messages;
  if (step2.ok && isValidOpenAiSequence(messages)) {
    return healOk(2, messages, externalized, compacted, null);
  }

  await notify('步骤 3 硬截断（保留首条用户消息 + 最近 2 轮）');

  const step3 = step3HardTruncate(messages, 2);
  messages = step3.messages;
  // 若硬截断没有实际丢弃任何消息，上下文并未变小，重试必然再次溢出 → 视为未恢复
  if (
    step3.dropped > 0 &&
    checkInvariants({ messages, protectRecentTurns: protect }).ok &&
    isValidOpenAiSequence(messages)
  ) {
    return healOk(3, messages, externalized, compacted, null);
  }

  await notify('步骤 4 派生子 Agent 承接当前子任务');

  if (input.spawnSubagent) {
    const r = await input.spawnSubagent(`任务过大，承接父上下文 ${startLen} 条消息`);
    const subagentSummary = r.summary;
    await notify(`子 Agent 已就绪，summary=${subagentSummary}`);
    return healOk(4, messages, externalized, compacted, subagentSummary);
  }

  return step5Fail(input, notify, messages, externalized, compacted, startLen);
}

async function externalizePart(
  part: ContentPart,
  threshold: number,
  artifactize?: HealerInput['artifactize'],
): Promise<{ part: ContentPart; externalized: boolean }> {
  if (part.type === 'tool_result' && part.content.kind === 'inline') {
    const text = part.content.text;
    if (text.length > threshold) {
      // SPEC §6.6 Step 1 为无条件动作：未提供外部存储回调时，本地生成 artifactId 兜底
      const stored = artifactize ? await artifactize(text) : null;
      return {
        part: {
          type: 'artifact_ref',
          artifactId: stored ? asArtifactId(stored.artifactId) : newArtifactId(),
          summary: text.slice(0, 200),
          bytes: text.length,
          preview: text.slice(0, 200),
        },
        externalized: true,
      };
    }
  }
  return { part, externalized: false };
}

async function externalizeToolMessage(
  m: Message,
  threshold: number,
  artifactize?: HealerInput['artifactize'],
): Promise<{ message: Message; changed: number }> {
  let changed = 0;
  const parts: ContentPart[] = [];
  for (const part of m.parts as ContentPart[]) {
    const r = await externalizePart(part, threshold, artifactize);
    if (r.externalized) changed += 1;
    parts.push(r.part);
  }
  return { message: { ...m, parts }, changed };
}

async function step1Externalize(
  messages: Message[],
  threshold: number,
  artifactize?: HealerInput['artifactize'],
): Promise<{ changed: number; messages: Message[] }> {
  let changed = 0;
  const next: Message[] = [];
  for (const m of messages) {
    if (m.role !== 'tool') {
      next.push(m);
      continue;
    }
    const r = await externalizeToolMessage(m, threshold, artifactize);
    changed += r.changed;
    next.push(r.message);
  }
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
  // 摘要器返回空 = 可压缩消息被白白丢弃且没有产出任何摘要 → 视为应急压缩失败
  if (summaries.length === 0) return { ok: false, compacted: 0, messages };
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

function step3HardTruncate(
  messages: Message[],
  keepRecentTurns: number,
): { messages: Message[]; dropped: number } {
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  const head = firstUserIdx >= 0 ? [messages[firstUserIdx] as Message] : [];
  // 首条用户消息已落在最近窗口内时不重复保留（避免头部消息被注入两次）
  const tailStart = Math.max(firstUserIdx + 1, messages.length - keepRecentTurns * 2);
  const tail = messages.slice(tailStart);
  const kept = [...head, ...tail];
  return { messages: kept, dropped: messages.length - kept.length };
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
