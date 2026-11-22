// ============================================================================
// services/session-branch.ts — §branch 会话分支（复制上下文到新会话）
//
//   语义：把源会话「截至某个 run 结论」为止的**全部上下文**完整复刻到一个新
//   会话，新会话可以在该结论之上继续追问。
//
//   设计要点：
//     ① §0.1 hard rule 9 —— 纯函数 + 鸭子类型依赖；不引具体 storage / runtime 句柄
//     ② 事实源只有两个（§数据模型）：
//          - session_event       → UI 回放（谁说了什么 / 工具链 / 结论）
//          - session_prompt_transcript → LLM 上下文
//        001_init 里的 message / tool_call / artifact / run 表**从未被写入**
//        （vestigial），因此分支不碰它们。
//     ③ transcript 是「最近一次 run 的快照」，且**不带 run 标记** → 无法直接
//        切到更早的结论。所以分支时**从事件流重建** LLM 上下文（rebuildTranscript）。
//     ④ 切点粒度 = **整个 run**。一个 assistant 气泡 = 一个 run，内部含多条
//        assistant message 与成对的 tool 结果。切在 run 中间会产出「tool 消息
//        没有配对的 assistant(tool_calls)」的非法序列 → provider 直接 400。
//        故只允许对**已结束**（有 run.completed）的 run 分支。
//     ⑤ tool 配对：LLM 侧的 tool_call.id 与 kernel 事件里的 toolCallId **不是
//        同一个 id**（前者来自模型，后者是 kernel 自建）。事件流里唯一可靠的
//        关联是「位置」：assistant message 的 tool_use parts 按声明顺序，与随后
//        同 run 的 tool.call.requested 一一对应。rebuildTranscript 据此配对。
// ============================================================================

import type {
  IsoTimestamp,
  LlmMessage,
  LlmMessagePart,
  SessionEvent,
  SessionId,
  ToolCallId,
} from '@shanhai/contracts';
import { asToolCallId } from '@shanhai/contracts';
import { sanitizeTranscriptMessages } from '../orchestrator/prompt-transcript.ts';

// ───── 公共类型 ────────────────────────────────────────────────────────────────

/** session_event 的一行（与 EventStore.readEventsForSession 返回形状一致）。 */
export interface SessionBranchEventLike {
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  at: string;
}

/** sessions 表里分支需要的字段（与 SessionRepository.getById 形状同型）。 */
export interface SessionBranchSessionLike {
  id: SessionId;
  title: string;
  workspaceRoot: string;
  projectKey: string;
  profileId: string;
  activeSkill: string | null;
  activeModelId: string | null;
  budget: unknown;
}

// ───── 鸭子类型端口 ────────────────────────────────────────────────────────────

export interface SessionBranchSessionRepoLike {
  getById(id: SessionId): SessionBranchSessionLike | null;
  create(input: {
    id: SessionId;
    workspaceRoot: string;
    projectKey: string;
    profileId: string;
    budget: unknown;
    parentSessionId?: SessionId | null;
    title?: string;
    activeSkill?: string | null;
    activeModelId?: string | null;
  }): unknown;
  /**
   * 复制与 session 绑定的「非事件」状态（working_memory 的 todo / scratchpad、
   * session_file_touch 的文件账本）。这些是会话的语义状态的一部分 —— 只复制
   * 事件流会让新会话的任务条与文件账本凭空消失。
   */
  copySessionScopedData(sourceSessionId: SessionId, targetSessionId: SessionId): void;
}

export interface SessionBranchEventStoreLike {
  readEventsForSession(sessionId: SessionId, opts?: { limit?: number }): SessionBranchEventLike[];
  append(sessionId: SessionId, event: SessionEvent): number;
}

export interface SessionBranchTranscriptLike {
  save(sessionId: SessionId, messages: readonly LlmMessage[]): { ok: boolean };
}

export interface SessionBranchDeps {
  sessions: SessionBranchSessionRepoLike;
  events: SessionBranchEventStoreLike;
  transcript: SessionBranchTranscriptLike;
}

export interface SessionBranchInput {
  sourceSessionId: SessionId;
  /** 分支点：目标 run 的 id（用户 hover 的那条结论气泡所属 run） */
  runId: string;
  /** 新会话 id（不传则生成） */
  newSessionId?: SessionId;
  /** 新会话标题（不传则 `${源标题} · 分支`） */
  title?: string;
}

export interface SessionBranchOutcome {
  sessionId: SessionId;
  title: string;
  parentSessionId: SessionId;
  copiedEvents: number;
  /** 重建出的 LLM 上下文条数（0 = 该切点没有可用的 user 上下文） */
  transcriptMessages: number;
}

/** 单次分支最多读取的事件条数（与 EventStore.readEventsForSession 上限一致）。 */
const MAX_BRANCH_EVENTS = 5000;

// ───── 切点定位 ────────────────────────────────────────────────────────────────

/**
 * 找到分支切点：目标 run 的**最后一条事件**的 seq。
 *
 *   规则：
 *     - run 必须已结束（事件流里有它的 run.completed）——只允许对「结论」分支；
 *       运行中的 run 上下文是不完整的（工具链可能只跑了一半）。
 *     - 找不到 run → 返回 0（调用方转成显式失败）。
 */
export function findBranchCutSeq(
  events: ReadonlyArray<SessionBranchEventLike>,
  runId: string,
): number {
  let cut = 0;
  let completed = false;
  for (const ev of events) {
    if (ev.runId !== runId) continue;
    if (ev.type === 'run.completed') completed = true;
    cut = Math.max(cut, ev.seq);
  }
  return completed ? cut : 0;
}

// ───── 事件 → LLM 上下文重建 ──────────────────────────────────────────────────

/** 工具结果文本截断策略（与 orchestrator 的 TOOL_RESULT_* 保持一致）。 */
const TOOL_RESULT_MAX_BYTES = 8 * 1024;
const TOOL_RESULT_HEAD_RATIO = 0.3;

function truncateToolResultText(text: string): string {
  if (text.length <= TOOL_RESULT_MAX_BYTES) return text;
  const headChars = Math.floor(TOOL_RESULT_MAX_BYTES * TOOL_RESULT_HEAD_RATIO);
  const tailChars = TOOL_RESULT_MAX_BYTES - headChars;
  const omitted = text.length - headChars - tailChars;
  const marker = `\n\n…[truncated at ${omitted} chars; use offset/limit or artifact_read to read more]`;
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`;
}

/** externalized 工具结果：拼出「artifact 引用 + 读全文指引」（与 orchestrator 同语义）。 */
function externalizedToolText(artifactId: string, summary: string, preview: string): string {
  const shortPreview = preview.length > 500 ? `${preview.slice(0, 500)}…` : preview;
  const hint = `读取全文：artifact_read {artifactId:"${artifactId}"}（不要用 artifact_find 搜，id 已在上面给出）`;
  return `[artifact ${artifactId}] ${summary}\n${shortPreview}\n${hint}`;
}

type ToolResultEventPayload = {
  toolCallId?: string;
  result?:
    | { kind: 'inline'; text: string }
    | { kind: 'externalized'; artifactId: string; summary: string; preview: string }
    | { kind: 'view'; text: string }
    | { kind: 'image'; text: string };
  isError?: boolean;
};

function toolResultText(result: ToolResultEventPayload['result']): string {
  if (!result) return '';
  if (result.kind === 'externalized') {
    return externalizedToolText(result.artifactId, result.summary, result.preview);
  }
  return result.text ?? '';
}

/** message.appended 事件的 payload 形态（只取本文件需要的字段）。 */
type MessageEventPayload = {
  message?: {
    role?: string;
    parts?: Array<{
      type?: string;
      text?: string;
      mimeType?: string;
      data?: string;
      name?: string;
      status?: string;
      artifactId?: string;
      artifactAlias?: string;
      id?: string;
      input?: unknown;
    }>;
  };
};

/** message.parts 的非空形态。 */
type MessageParts = NonNullable<NonNullable<MessageEventPayload['message']>['parts']>;

/** 从 message.parts 里抽纯文本（与 ipc-router 的 eventsToHistoryTurns 同语义）。 */
function textOf(parts: MessageParts): string {
  return parts
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text ?? '')
    .join('');
}

/** 附件不在消息正文里，投影成一行引用（模型需要时用 artifact_read 重读）。 */
function attachmentLines(parts: MessageParts): string[] {
  return parts
    .filter((p) => p.type === 'attachment_ref' && typeof p.name === 'string')
    .map(
      (p, i) =>
        `【历史附件 ${i + 1}：${p.name}｜${p.status ?? 'ready'}｜artifact ${
          p.artifactAlias ?? p.artifactId ?? '不可读'
        }】`,
    );
}

/** 图片 part → LLM 多模态 part（与 orchestrator 的图片透传同语义）。 */
function imageParts(parts: MessageParts): LlmMessagePart[] {
  return parts
    .filter(
      (p): p is { type: 'image'; mimeType: string; data: string } =>
        p.type === 'image' &&
        typeof p.mimeType === 'string' &&
        typeof p.data === 'string' &&
        p.data.length > 0,
    )
    .map((p) => ({ type: 'image' as const, mimeType: p.mimeType, data: p.data }));
}

/** 待配对的 assistant tool_use（LLM 侧 id + 工具名）。 */
type PendingToolUse = { llmId: ToolCallId; name: string; kernelId: string | null };

/**
 * 从事件流重建 LLM 上下文（LlmMessage[]）。
 *
 *   事件 → LLM 消息的映射：
 *     - message.appended(role='user')      → { role:'user', content, parts? }
 *     - message.appended(role='assistant') → { role:'assistant', content, toolCalls? }
 *         （assistant 的 toolCalls 来自同一 message 的 tool_use parts）
 *     - message.appended(role='user_choice')→ 跳过（纯 UI 回显，不进 LLM 上下文）
 *     - tool.call.requested                 → 绑定 kernel toolCallId 到待配对 tool_use
 *     - tool.call.completed                 → { role:'tool', content, toolCallId }
 *     - 其余（run.started / run.completed / todo.updated / ...）→ 忽略
 *
 *   配对靠**位置**：assistant message 的 tool_use parts 按声明顺序，与随后同 run
 *   的 tool.call.requested 一一对应（executeTools 串行按声明顺序执行）。
 */
export function rebuildTranscriptFromEvents(
  events: ReadonlyArray<SessionBranchEventLike>,
): LlmMessage[] {
  const out: LlmMessage[] = [];
  const pending: PendingToolUse[] = [];
  // kernel toolCallId → 待配对的 tool_use
  const byKernelId = new Map<string, PendingToolUse>();

  for (const ev of events) {
    if (ev.type === 'message.appended') {
      const payload = ev.payload as MessageEventPayload | null;
      const message = payload?.message;
      const role = message?.role;
      const parts = message?.parts ?? [];
      if (role === 'user') {
        const text = textOf(parts);
        const lines = attachmentLines(parts);
        const content = lines.length > 0 ? `${text}\n${lines.join('\n')}` : text;
        const images = imageParts(parts);
        if (content.length === 0 && images.length === 0) continue;
        out.push({
          role: 'user',
          content,
          ...(images.length > 0
            ? {
                parts: [
                  ...(content.length > 0 ? [{ type: 'text' as const, text: content }] : []),
                  ...images,
                ],
              }
            : {}),
        });
        continue;
      }
      if (role === 'assistant') {
        const content = textOf(parts);
        const toolUses = parts.filter((p) => p.type === 'tool_use' && typeof p.id === 'string');
        // tool_use parts → LLM toolCalls（id = 模型给的 tool_call.id）
        const toolCalls = toolUses.map((p) => ({
          id: asToolCallId(p.id as string),
          name: typeof p.name === 'string' ? p.name : '',
          args: p.input ?? {},
        }));
        // 登记待配对（后续 tool.call.requested 按顺序绑定 kernel id）
        for (const tc of toolCalls) {
          pending.push({ llmId: tc.id, name: tc.name, kernelId: null });
        }
        if (content.length === 0 && toolCalls.length === 0) continue;
        out.push({
          role: 'assistant',
          content,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
        continue;
      }
      // role='user_choice' / 'system' / 'tool'：
      //   user_choice 是 UI 回显；system 消息不进 LLM 上下文（与 orchestrator 一致）。
      continue;
    }

    if (ev.type === 'tool.call.requested') {
      const payload = ev.payload as { toolCallId?: string; name?: string } | null;
      const kernelId = payload?.toolCallId;
      if (typeof kernelId !== 'string' || kernelId.length === 0) continue;
      // 位置配对：优先取第一个「未绑定且工具名相同」的 tool_use，否则取第一个未绑定的。
      const idx = (() => {
        const byName = pending.findIndex((p) => p.kernelId === null && p.name === payload?.name);
        if (byName >= 0) return byName;
        return pending.findIndex((p) => p.kernelId === null);
      })();
      if (idx < 0) continue;
      const target = pending[idx];
      if (!target) continue;
      target.kernelId = kernelId;
      byKernelId.set(kernelId, target);
      continue;
    }

    if (ev.type === 'tool.call.completed') {
      const payload = ev.payload as ToolResultEventPayload | null;
      const kernelId = payload?.toolCallId;
      if (typeof kernelId !== 'string' || kernelId.length === 0) continue;
      const target = byKernelId.get(kernelId);
      if (!target) continue;
      byKernelId.delete(kernelId);
      const pi = pending.indexOf(target);
      if (pi >= 0) pending.splice(pi, 1);
      const text = truncateToolResultText(toolResultText(payload?.result));
      out.push({
        role: 'tool',
        content: text,
        toolCallId: target.llmId,
        name: target.name,
      });
    }
  }
  return out;
}

// ───── payload 里的 sessionId 改写 ────────────────────────────────────────────

/**
 * 把事件 payload 里的 sessionId 从源会话改成新会话。
 *
 *   只有 run.started / session.created 这类事件带 sessionId；其余（message.*
 *   / tool.call.*）不带。改写后新会话的事件流自洽 —— 切到新会话回放时，
 *   run.started 指向的 session 必须是新会话本身。
 */
export function rewriteSessionId(payload: unknown, from: string, to: string): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const obj = payload as Record<string, unknown>;
  if (obj['sessionId'] !== from) return payload;
  return { ...obj, sessionId: to };
}

// ───── 服务 ────────────────────────────────────────────────────────────────────

export class SessionBranchService {
  private readonly deps: SessionBranchDeps;

  constructor(deps: SessionBranchDeps) {
    this.deps = deps;
  }

  /**
   * 执行分支：复制「截至 runId 这个 run 结论」的全部上下文到新会话。
   *
   *   步骤：
   *     1. 读源会话 + 事件流
   *     2. 定位切点（该 run 的最后一条事件；run 必须已结束）
   *     3. 建新 session（parent_session_id = 源会话，模型 / 目录 / 预算继承）
   *     4. 复制事件前缀（改写 payload 里的 sessionId）
   *     5. 从事件**重建** LLM 上下文并落 prompt_transcript
   *     6. 复制会话级状态（working_memory / 文件账本）
   */
  branch(input: SessionBranchInput): SessionBranchOutcome {
    const source = this.deps.sessions.getById(input.sourceSessionId);
    if (!source) {
      throw new Error('branch: source session not found');
    }
    const events = this.deps.events.readEventsForSession(input.sourceSessionId, {
      limit: MAX_BRANCH_EVENTS,
    });
    const cutSeq = findBranchCutSeq(events, input.runId);
    if (cutSeq <= 0) {
      throw new Error('branch: run not found or not finished in source session');
    }
    const prefix = events.filter((ev) => ev.seq <= cutSeq);

    const newSessionId = input.newSessionId ?? generateBranchSessionId();
    const title = input.title ?? `${source.title || '新会话'} · 分支`;
    this.deps.sessions.create({
      id: newSessionId,
      workspaceRoot: source.workspaceRoot,
      projectKey: source.projectKey,
      profileId: source.profileId,
      budget: source.budget,
      parentSessionId: input.sourceSessionId,
      title,
      activeSkill: source.activeSkill,
      activeModelId: source.activeModelId,
    });

    for (const ev of prefix) {
      const payload = rewriteSessionId(ev.payload, input.sourceSessionId, newSessionId);
      const event = {
        ...(payload as Record<string, unknown>),
        at: ev.at,
      } as unknown as SessionEvent;
      this.deps.events.append(newSessionId, event);
    }

    const rebuilt = rebuildTranscriptFromEvents(prefix);
    const sanitized = sanitizeTranscriptMessages(rebuilt);
    if (sanitized.length > 0) {
      this.deps.transcript.save(newSessionId, sanitized);
    }

    this.deps.sessions.copySessionScopedData(input.sourceSessionId, newSessionId);

    return {
      sessionId: newSessionId,
      title,
      parentSessionId: input.sourceSessionId,
      copiedEvents: prefix.length,
      transcriptMessages: sanitized.length,
    };
  }
}

/** 生成分支会话 id（与既有 `s-<base36>-<rand>` 形态保持一致，便于排序观察）。 */
export function generateBranchSessionId(): SessionId {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` as SessionId;
}

/** ISO 时间戳占位（导出给装配层复用，避免各处 new Date().toISOString() 漂移）。 */
export function branchNow(): IsoTimestamp {
  return new Date().toISOString() as IsoTimestamp;
}
