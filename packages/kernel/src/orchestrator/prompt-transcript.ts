// 方案 A：跨轮 prompt transcript 的纯函数工具。
//
//   * sanitize：修掉崩溃 / ask_user 挂起留下的「悬空 assistant(tool_calls)」或
//     「孤儿 tool 消息」，保证下一次请求的 OpenAI 序列合法；
//   * appendHistoryUserMessage：把当前用户轮的新 user 消息接到 transcript 尾部，
//     避免把上一轮已经持久化的 user 消息重复追加；
//   * trim：超过上限时按 user 轮边界裁掉最老的一段，并留 25% headroom，
//     避免每轮都从头部裁剪导致 prefix cache 反复冷启动。
import {
  estimateMessagesTokens,
  type LlmMessage,
  type SessionId,
  stripInlineThinking,
} from '@shanhai/contracts';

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
 * §think-strip：剥掉 assistant 消息里的内联思维链（`<think>` / `<thinking>` 等）。
 *
 *   为什么在 transcript 层做：历史 transcript 会被 seed 回 messageLog 并再次发送。
 *   如果模型把推理写在正文里，原样保留会让上下文每轮膨胀，模型也会把旧推理当成
 *   已说过的话。这里做一次确定性清洗；只有真的包含思维链时才改写正文，
 *   普通内容保持原样，避免破坏 prefix cache 的字节稳定性。
 *
 *   - 剥完只剩空正文、且没有 toolCalls 的消息直接丢弃（它没有任何可复用信息）；
 *   - 有 toolCalls 的消息保留（content 可以为空，OpenAI 允许 tool_calls + 空 content）。
 */
export function stripInlineThinkingFromMessages(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant') {
      out.push({ ...m });
      continue;
    }
    const next = stripAssistantThinking(m);
    if (next !== null) out.push(next);
  }
  return out;
}

function stripAssistantThinking(m: LlmMessage): LlmMessage | null {
  let content = m.content;
  let changed = false;
  if (typeof content === 'string' && content.length > 0) {
    const stripped = stripInlineThinking(content);
    if (stripped !== content) {
      content = stripped;
      changed = true;
    }
  }

  let parts = m.parts;
  if (parts !== undefined && parts.length > 0) {
    parts = parts.map((p) => {
      if (p.type !== 'text') return p;
      const stripped = stripInlineThinking(p.text);
      if (stripped === p.text) return p;
      changed = true;
      return { ...p, text: stripped };
    });
  }

  const hasContent = typeof content === 'string' && content.length > 0;
  const hasParts = parts !== undefined && parts.length > 0;
  if (!hasContent && !hasParts && (!m.toolCalls || m.toolCalls.length === 0)) return null;
  if (!changed) return { ...m };
  return {
    ...m,
    ...(content !== undefined ? { content } : {}),
    ...(parts !== undefined ? { parts } : {}),
  };
}

/**
 * 清洗 transcript：只保留合法 role，并删掉尾部的悬空工具调用。
 *   - 最后一条是 assistant(tool_calls) 且没有对应 tool 结果 → 删掉该 assistant；
 *   - 最后一条是 tool，但找不到匹配的 assistant(tool_calls) → 逐条删掉；
 *   - 最后一段 tool 结果不完整（assistant 的某些 toolCallId 没有结果）→ 删掉整段。
 */
export function sanitizeTranscriptMessages(messages: readonly LlmMessage[]): LlmMessage[] {
  // §think-strip：先剥内联思维链，再做序列合法性检查 —— 丢弃「只有推理」的
  //   assistant 消息不会破坏 tool 配对（它本身没有 toolCalls）。
  const cleaned = stripInlineThinkingFromMessages(messages.filter(isValidMessage));

  // 0) 头部孤儿 tool：合法序列不能以 role:'tool' 开头（它没有可归属的
  //   assistant(tool_calls)）。历史裁剪切错位置时会产出这种片段 —— 只清理尾部
  //   是不够的，必须把头部的孤立 tool 一并丢掉。
  let head = 0;
  while (head < cleaned.length && cleaned[head]?.role === 'tool') head += 1;
  const out: LlmMessage[] = head > 0 ? cleaned.slice(head) : cleaned;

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

/** 从 from 向「前」找最近一条 user；找不到返回 -1。 */
function prevUserIndex(messages: readonly LlmMessage[], from: number): number {
  for (let i = Math.min(from, messages.length - 1); i >= 0; i -= 1) {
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

  // 先把起点推到目标区间内的第一个 user 边界。
  //   §transcript-sequence-guard：若 start 之后根本没有 user（典型场景：单条 user
  //   触发的长 agentic run —— 唯一的 user 在 index 0，后面全是 tool/assistant），
  //   必须向「前」找最近的 user；旧实现找不到就原地不动，会把切点留在工具循环
  //   中间，切出「以 tool 开头、完全不含 user」的非法序列。
  let start = Math.max(0, messages.length - targetMessages);
  const forwardUser = nextUserIndex(messages, start);
  if (forwardUser >= 0) {
    start = forwardUser;
  } else {
    const backwardUser = prevUserIndex(messages, start);
    start = backwardUser >= 0 ? backwardUser : 0;
  }

  // 再按 token 继续向前推到目标 token 以下的 user 边界
  while (start < messages.length) {
    const slice = messages.slice(start);
    if (estimateMessagesTokens(slice) <= targetTokens) break;
    const next = nextUserIndex(messages, start + 1);
    if (next < 0) break;
    start = next;
  }

  const out = sanitizeTranscriptMessages(messages.slice(start));
  // §transcript-sequence-guard 硬不变量：结果必须以 user / system 开头。
  //   裁剪的目的是「省体积」，而非法序列会让整个会话不可用（且会被失败分支反复
  //   落盘、自我复制）。两者冲突时体积让步：宁可多保留历史，也不产出以 tool 或
  //   孤立 assistant 开头的片段。
  if (out.length > 0 && out[0]?.role !== 'user' && out[0]?.role !== 'system') {
    const firstUser = messages.findIndex((m) => m.role === 'user');
    if (firstUser >= 0) return sanitizeTranscriptMessages(messages.slice(firstUser));
    return sanitizeTranscriptMessages(messages);
  }
  return out;
}
