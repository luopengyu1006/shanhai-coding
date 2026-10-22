// 方案 A：跨轮 prompt transcript 的纯函数工具。
//
//   * sanitize：修掉崩溃 / ask_user 挂起留下的「悬空 assistant(tool_calls)」或
//     「孤儿 tool 消息」，保证下一次请求的 OpenAI 序列合法；
//   * appendHistoryUserMessage：把当前用户轮的新 user 消息接到 transcript 尾部，
//     避免把上一轮已经持久化的 user 消息重复追加；
//   * trim：超过上限时按 user 轮边界裁掉最老的一段，并留 25% headroom，
//     避免每轮都从头部裁剪导致 prefix cache 反复冷启动。
import { estimateMessagesTokens, type LlmMessage, type SessionId } from '@shanhai/contracts';

/** Orchestrator 只依赖这个窄接口；storage 的 PromptTranscriptRepository 结构兼容。 */
export interface PromptTranscriptPort {
  load(sessionId: SessionId): LlmMessage[] | null;
  save(sessionId: SessionId, messages: readonly LlmMessage[]): { ok: boolean };
  clear(sessionId: SessionId): { ok: boolean };
}

const VALID_ROLES: ReadonlySet<LlmMessage['role']> = new Set([
  'system',
  'user',
  'assistant',
  'tool',
]);

export const TRANSCRIPT_MAX_MESSAGES = 200;
export const TRANSCRIPT_MAX_TOKENS = 60_000;
const TRIM_LOW_WATERMARK = 0.75;

function isValidMessage(value: unknown): value is LlmMessage {
  if (!value || typeof value !== 'object') return false;
  const role = (value as { role?: unknown }).role;
  return typeof role === 'string' && VALID_ROLES.has(role as LlmMessage['role']);
}

/**
 * 清洗 transcript：只保留合法 role，并删掉尾部的悬空工具调用。
 *   - 最后一条是 assistant(tool_calls) 且没有对应 tool 结果 → 删掉该 assistant；
 *   - 最后一条是 tool，但找不到匹配的 assistant(tool_calls) → 逐条删掉；
 *   - 最后一段 tool 结果不完整（assistant 的某些 toolCallId 没有结果）→ 删掉整段。
 */
export function sanitizeTranscriptMessages(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of messages) {
    if (isValidMessage(m)) out.push({ ...m });
  }

  // 1) 尾部孤儿 tool（找不到前面的 assistant(tool_calls)）
  while (true) {
    const lastTool = out[out.length - 1];
    if (lastTool?.role !== 'tool') break;
    const toolCallId = lastTool.toolCallId;
    let matched = false;
    for (let i = out.length - 2; i >= 0; i--) {
      const m = out[i];
      if (!m) continue;
      if (m.role === 'assistant' && m.toolCalls?.some((c) => c.id === toolCallId)) {
        matched = true;
        break;
      }
      if (m.role !== 'tool') break;
    }
    if (matched) break;
    out.pop();
  }

  if (out.length === 0) return out;

  // 2) 尾部悬空 assistant(tool_calls)
  const last = out[out.length - 1];
  if (!last) return out;
  if (last.role === 'assistant' && last.toolCalls && last.toolCalls.length > 0) {
    out.pop();
    return out;
  }

  // 3) 最后一段 tool 结果不完整
  if (last.role === 'tool') {
    let assistantIndex = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i]?.role === 'assistant') {
        assistantIndex = i;
        break;
      }
    }
    const calls = assistantIndex >= 0 ? out[assistantIndex]?.toolCalls : undefined;
    if (calls && calls.length > 0) {
      const present = new Set(
        out
          .slice(assistantIndex + 1)
          .filter((m) => m.role === 'tool')
          .map((m) => m.toolCallId),
      );
      if (!calls.every((c) => present.has(c.id))) {
        out.splice(assistantIndex);
      }
    }
  }

  return out;
}

/**
 * 把 input.history 中「transcript 最后一条 user 之后」的新 user 消息接到尾部。
 *   - 正常一轮：只追加当前新 user；
 *   - abort / 崩溃后 history 里可能积压多条 user：按顺序全部补上；
 *   - transcript 末尾已经是同内容 user（崩溃前刚写入）→ 不重复追加；
 *   - transcript 的 user 在 history 里找不到（历史被编辑过）→ 只补最后一条 user。
 */
export function appendHistoryUserMessage(
  transcript: readonly LlmMessage[],
  history:
    | ReadonlyArray<{
        role: LlmMessage['role'];
        content: string;
        /** §M4-18-a：图片 parts（content 可能为空） */
        parts?: LlmMessage['parts'];
      }>
    | undefined,
): LlmMessage[] {
  const out = [...transcript];
  if (!history || history.length === 0) return out;

  const lastHistoryUser = (() => {
    for (let i = history.length - 1; i >= 0; i--) {
      const item = history[i];
      if (
        item?.role === 'user' &&
        typeof item.content === 'string' &&
        (item.content.length > 0 || (item.parts?.length ?? 0) > 0)
      ) {
        return { index: i, content: item.content };
      }
    }
    return null;
  })();
  if (!lastHistoryUser) return out;

  // 找 transcript 最后一条 user，在 history 里定位它的最后一次出现，作为追加锚点。
  const lastTranscriptUser = (() => {
    for (let i = out.length - 1; i >= 0; i--) {
      const item = out[i];
      if (item?.role === 'user' && typeof item.content === 'string') return item.content;
    }
    return null;
  })();
  let anchor = -1;
  if (lastTranscriptUser !== null) {
    for (let i = history.length - 1; i >= 0; i--) {
      const item = history[i];
      if (!item) continue;
      if (item.role === 'user' && item.content === lastTranscriptUser) {
        anchor = i;
        break;
      }
    }
  }

  // 找不到锚点：退回「只补最后一条 user」，避免把整段历史重复追加。
  const start = anchor >= 0 ? anchor + 1 : lastHistoryUser.index;
  for (let i = start; i < history.length; i++) {
    const item = history[i];
    if (!item) continue;
    if (item.role !== 'user' || typeof item.content !== 'string') continue;
    const hasParts = (item.parts?.length ?? 0) > 0;
    if (item.content.length === 0 && !hasParts) continue;
    const tail = out[out.length - 1];
    // 纯文本重复才跳过；带 parts（图片）的消息必须逐条保留。
    if (!hasParts && tail?.role === 'user' && (tail.content ?? '') === item.content) continue;
    out.push({
      role: 'user',
      content: item.content,
      ...(hasParts && item.parts ? { parts: item.parts } : {}),
    });
  }
  return out;
}

function nextUserIndex(messages: readonly LlmMessage[], from: number): number {
  for (let i = from; i < messages.length; i++) {
    if (messages[i]?.role === 'user') return i;
  }
  return -1;
}

/**
 * 超过上限时，从最老的 user 轮边界裁到 75% 以下。
 *   返回新数组；未超限时原样返回（浅拷贝）。
 */
export function trimTranscriptForPersistence(
  messages: readonly LlmMessage[],
  opts: { maxMessages?: number; maxTokens?: number } = {},
): LlmMessage[] {
  const maxMessages = opts.maxMessages ?? TRANSCRIPT_MAX_MESSAGES;
  const maxTokens = opts.maxTokens ?? TRANSCRIPT_MAX_TOKENS;
  if (messages.length === 0) return [];

  const overMessages = messages.length > maxMessages;
  const overTokens = estimateMessagesTokens(messages) > maxTokens;
  if (!overMessages && !overTokens) return [...messages];

  const targetMessages = Math.max(1, Math.floor(maxMessages * TRIM_LOW_WATERMARK));
  const targetTokens = Math.max(1, Math.floor(maxTokens * TRIM_LOW_WATERMARK));

  // 先按条数把起点推到目标区间内的第一个 user 边界
  let start = Math.max(0, messages.length - targetMessages);
  const userBoundary = nextUserIndex(messages, start);
  if (userBoundary >= 0) start = userBoundary;

  // 再按 token 继续向前推到目标 token 以下的 user 边界
  while (start < messages.length) {
    const slice = messages.slice(start);
    if (estimateMessagesTokens(slice) <= targetTokens) break;
    const next = nextUserIndex(messages, start + 1);
    if (next < 0) break;
    start = next;
  }

  return sanitizeTranscriptMessages(messages.slice(start));
}
