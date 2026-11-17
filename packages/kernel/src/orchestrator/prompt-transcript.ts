// 方案 A：跨轮 prompt transcript 的纯函数工具。
//
//   * sanitize：修掉崩溃 / ask_user 挂起留下的「悬空 assistant(tool_calls)」或
//     「孤儿 tool 消息」，保证下一次请求的 OpenAI 序列合法；
//   * appendHistoryUserMessage：把当前用户轮的新 user 消息接到 transcript 尾部，
//     避免把上一轮已经持久化的 user 消息重复追加；
//   * trim：超过上限时按 user 轮边界裁掉最老的一段，并留 25% headroom，
//     避免每轮都从头部裁剪导致 prefix cache 反复冷启动。
import { type LlmMessage, type SessionId, stripInlineThinking } from '@shanhai/contracts';
import { buildFileLedger, countLlmMessagesTokens } from '../context/context-compactor.ts';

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

// §trim-budget：**不再按消息条数裁剪**。对 agentic 会话而言「条数」与信息量无关
//   （一次 92 次工具调用的 run 可能有 300+ 条消息，但只有几万 token），按条数硬切
//   会周期性把还在用的上下文切掉，表现为「每过一段时间就断链一次」。
//   保留常量名仅为兼容显式传参的调用方；生产路径走 token 水位。
export const TRANSCRIPT_MAX_MESSAGES = Number.POSITIVE_INFINITY;
export const TRANSCRIPT_MAX_TOKENS = 60_000;
const TRIM_LOW_WATERMARK = 0.75;
// 落盘裁剪时逐字保留的最近轮次（以 user 轮计）。正在做的任务证据都在里面，
// 避免压缩后立刻重新读文件。
const PERSIST_KEEP_RECENT_TURNS = 8;
// 锚点里单条文本的最大长度（字符）。确定性截断，保证多次裁剪字节一致。
const ANCHOR_USER_CHARS = 200;
const ANCHOR_CONCLUSION_CHARS = 300;
const ANCHOR_GOAL_CHARS = 400;
const ANCHOR_PAIR_CONCLUSION_CHARS = 400;
const SEARCH_LEDGER_MAX_LINES = 20;
const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  'grep',
  'list_dir',
  'glob',
  'search_files',
  'codebase_search',
]);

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

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 搜索类工具的调用记录（文件账本只覆盖 read/write，这里补「搜过了」）。 */
function buildSearchLedger(messages: readonly LlmMessage[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.toolCalls) continue;
    for (const c of m.toolCalls) {
      if (!SEARCH_TOOL_NAMES.has(c.name)) continue;
      const args = (c.args ?? {}) as Record<string, unknown>;
      const target = [args['pattern'], args['query'], args['path']].find(
        (v): v is string => typeof v === 'string' && v.length > 0,
      );
      const key = `${c.name}:${target ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(
        `- 搜索 ${c.name}${target ? ` "${clip(target, 120)}"` : ''}（结果已压缩，需要细节时重跑或读 artifact）`,
      );
      if (lines.length >= SEARCH_LEDGER_MAX_LINES) return lines.join('\n');
    }
  }
  return lines.join('\n');
}

/**
 * 把「更早的轮次」折叠成最小可用的文本对：
 *   - 每条 user 原样保留（用户意图最贵，永不丢弃）；
 *   - 每轮只保留最后一条纯文本 assistant（结论 / 交付物），丢掉中间工具流水。
 *   被丢掉的都是 assistant(tool_calls) + tool 成对出现的内容，不破坏序列配对。
 */
function compactOlderRounds(messages: readonly LlmMessage[]): {
  pairs: LlmMessage[];
  summaryLines: string[];
} {
  const pairs: LlmMessage[] = [];
  const summaryLines: string[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m?.role !== 'user') {
      i += 1;
      continue;
    }
    const userText = typeof m.content === 'string' ? m.content : '';
    let next = i + 1;
    while (next < messages.length && messages[next]?.role !== 'user') next += 1;
    let conclusion = '';
    for (let k = next - 1; k > i; k -= 1) {
      const c = messages[k];
      if (
        c?.role === 'assistant' &&
        (!c.toolCalls || c.toolCalls.length === 0) &&
        typeof c.content === 'string' &&
        c.content.trim().length > 0
      ) {
        conclusion = c.content;
        break;
      }
    }
    if (userText.trim().length > 0) {
      pairs.push({ role: 'user', content: userText });
      if (conclusion.length > 0) {
        pairs.push({ role: 'assistant', content: clip(conclusion, ANCHOR_PAIR_CONCLUSION_CHARS) });
      }
      summaryLines.push(
        `- 用户: ${clip(userText, ANCHOR_USER_CHARS)}` +
          (conclusion.length > 0 ? `\n  结论: ${clip(conclusion, ANCHOR_CONCLUSION_CHARS)}` : ''),
      );
    }
    i = next;
  }
  return { pairs, summaryLines };
}

/** 确定性的「不可裁锚点」：任务目标 + 更早轮次摘要 + 文件 / 搜索账本。 */
function buildAnchor(messages: readonly LlmMessage[], summaryLines: readonly string[]): LlmMessage {
  const parts: string[] = [
    '[上下文锚点] 更早轮次的确定性摘要（原始工具输出已压缩；需要细节请重新读取或 artifact_read）',
  ];
  const goal = messages.find(
    (m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim().length > 0,
  );
  if (goal !== undefined && typeof goal.content === 'string') {
    parts.push(`任务目标: ${clip(goal.content, ANCHOR_GOAL_CHARS)}`);
  }
  if (summaryLines.length > 0) parts.push(`更早的轮次:\n${summaryLines.join('\n')}`);
  const fileLedger = buildFileLedger(messages);
  if (fileLedger.length > 0) parts.push(fileLedger);
  const searchLedger = buildSearchLedger(messages);
  if (searchLedger.length > 0) parts.push(`[搜索记录]\n${searchLedger}`);
  return { role: 'system', content: parts.join('\n\n') };
}

function isPlainAssistant(m: LlmMessage): boolean {
  return m.role === 'assistant' && (!m.toolCalls || m.toolCalls.length === 0);
}

/**
 * ADR-0091：落盘前把 tool 消息 parts 里的 image 项替换为文本标记。
 *   - 执行期 messageLog 不动（下一轮修复必须看得到图）；
 *   - 落盘副本剥离：跨 run 的旧截图对本 run 无价值，且每张 jpeg base64 数百 KB
 *     会让 transcript 与 token 计数（serialize 计数按 JSON.stringify）膨胀；
 *   - user 消息的图片（用户上传）**保留** —— 那是用户意图的一部分，不由本层裁决。
 */
export function stripToolImagePartsForPersistence(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of messages) {
    if (m.role !== 'tool' || m.parts === undefined || m.parts.length === 0) {
      out.push({ ...m });
      continue;
    }
    let changed = false;
    const parts = m.parts.map((p) => {
      if (p.type !== 'image') return p;
      changed = true;
      return { type: 'text' as const, text: '[image omitted: stale screenshot]' };
    });
    out.push(changed ? { ...m, parts } : { ...m });
  }
  return out;
}

/**
 * 落盘裁剪：只按 token 水位触发（不再按条数）。
 *
 * 不变量（「不聪明的操作」不得进入这里）：
 *   1. 所有 user 消息原样保留 —— 用户意图不可丢；
 *   2. 最近 PERSIST_KEEP_RECENT_TURNS 轮逐字保留 —— 正在用的证据不丢，避免重读文件；
 *   3. 更早轮次只保留「user + 最终结论」，中间工具对成对丢弃；
 *   4. 折叠掉的信息写进确定性锚点（目标 / 轮次摘要 / 文件账本 / 搜索记录）；
 *   5. 预算仍超时只丢锚点里的旧结论，**绝不丢 user**；
 *   6. 结果必须能被 sanitize 成合法序列（user/system 开头、无孤儿 tool）。
 */
export function trimTranscriptForPersistence(
  messages: readonly LlmMessage[],
  opts: { maxMessages?: number; maxTokens?: number; keepRecentTurns?: number } = {},
): LlmMessage[] {
  const maxMessages = opts.maxMessages ?? TRANSCRIPT_MAX_MESSAGES;
  const maxTokens = opts.maxTokens ?? TRANSCRIPT_MAX_TOKENS;
  if (messages.length === 0) return [];

  const overMessages = messages.length > maxMessages;
  const overTokens = countLlmMessagesTokens(messages) > maxTokens;
  if (!overMessages && !overTokens) return [...messages];

  const keepRecentTurns = Math.max(1, opts.keepRecentTurns ?? PERSIST_KEEP_RECENT_TURNS);
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') userIndices.push(i);
  }
  const firstUser = userIndices[0];
  // 轮次不足以切分（或完全没有 user）：全部保留 —— 体积让步，绝不制造失忆历史
  if (userIndices.length <= keepRecentTurns || firstUser === undefined) {
    return sanitizeTranscriptMessages(messages);
  }

  const recentStart = userIndices[userIndices.length - keepRecentTurns] as number;
  const headSystems = messages.slice(0, firstUser).filter((m) => m.role === 'system');
  const older = messages.slice(0, recentStart);
  const recent = messages.slice(recentStart);

  const { pairs, summaryLines } = compactOlderRounds(older);
  const anchor = buildAnchor(messages, summaryLines);
  const targetTokens = Math.max(1, Math.floor(maxTokens * TRIM_LOW_WATERMARK));

  let keptPairs = pairs;
  const build = (): LlmMessage[] => [...headSystems, anchor, ...keptPairs, ...recent];
  // 预算仍超：从最老的「结论」开始丢（user 永远保留）
  while (countLlmMessagesTokens(build()) > targetTokens) {
    const idx = keptPairs.findIndex(isPlainAssistant);
    if (idx < 0) break;
    keptPairs = [...keptPairs.slice(0, idx), ...keptPairs.slice(idx + 1)];
  }
  return sanitizeTranscriptMessages(build());
}
