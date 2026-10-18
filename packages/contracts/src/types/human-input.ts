// §human-input：ask_user / 后续阻塞型人机交互的契约层。
//   之前 orchestrator 在 executeToolCall 里把 ctx.requestPermission 桩成 no-op
//   （orchestrator.ts:1686-1688），让 ask_user 立即拿到假"答案" { effect:'allow' }
//   返回空 answers，导致 LLM 下一轮拿到 {} 当回答。本文件定义清晰的「人类输入请求
//   + 挂起 + 答复」契约，让 Orchestrator / Runtime / IPC 三层共同实现真挂起。

import type { IsoTimestamp, RunId, SessionId, ToolCallId } from './ids.ts';
import type { LlmMessage } from './llm.ts';

/** 一次人类输入请求的稳定 id（UI 卡片 / IPC requestId 共用）。 */
export type HumanInputRequestId = string & { readonly __brand: 'HumanInputRequestId' };

/** ask_user 的入参（与 AskUserInput 一致；这里独立列出便于 runtime 层不依赖 tools-builtin）。 */
export interface HumanInputQuestion {
  question: string;
  header: string;
  options: Array<{ label: string; description: string }>;
  multiSelect: boolean;
}

/**
 * 人类输入桥 — runtime 提供的 duck-type 接口；orchestrator 把 ctx.requestPermission
 *   转发给本接口，未注入时按旧行为返回 allow（向后兼容）。
 *
 * 关键不变量：request() 返回的 Promise 必须**挂起到 submit() 被调用**才 resolve；
 *   Orchestrator 的 runLoop 期间这意味着整个 run 暂停（不会写 run.completed），
 *   由 resumeHuman() 把 answer 注入新一轮 run 的 messageLog。
 */
export interface HumanInputBridge {
  /**
   * 注册一次人类输入请求，返回 requestId 与持久化后的 Promise。
   *   - requestId 用于 IPC 端匹配「哪条提问被回答了」
   *   - Promise 在 submit() 被调用、或被 cancel() 时 resolve
   */
  request(input: {
    sessionId: SessionId;
    runId: RunId;
    toolCallId: ToolCallId;
    questions: readonly HumanInputQuestion[];
    /** 超时毫秒；超时后 Promise resolve 为 { timeout: true } 让 LLM 走收尾分支。 */
    timeoutMs?: number;
  }): {
    requestId: HumanInputRequestId;
    /**
     * 真正阻塞的 Promise —— resolve 为 { answers } 或 { timeout: true, error? }。
     *   orchestrator 的 ctx.requestPermission await 这个，runLoop 自然挂起。
     */
    wait: Promise<HumanInputResult>;
  };

  /**
   * UI / IPC 端提交答案。返回 false 表示找不到 requestId（已超时 / 已取消 /
   *   跨 session 错配），caller 返 E_NOT_FOUND。
   */
  submit(input: {
    requestId: HumanInputRequestId;
    answers: Record<string, string>;
  }): boolean;

  /** 主动取消（如 run 被 abort）；同 submit 的失败语义。 */
  cancel(input: { requestId: HumanInputRequestId; reason?: string }): boolean;

  /**
   * 列出当前所有挂起的人类输入请求（用于 IPC 启动时给 UI 推一份待回答清单）。
   *   返回的 pending 字段含 questions 供 UI 渲染。
   */
  listPending(sessionId?: SessionId): ReadonlyArray<HumanInputPending>;
}

/** request() 的 wait Promise 解析结果。 */
export type HumanInputResult =
  | { ok: true; answers: Record<string, string>; submittedAt: IsoTimestamp }
  | { ok: false; timeout: true; error: string }
  | { ok: false; cancelled: true; reason?: string };

/** 挂起中请求的可序列化视图（IPC 推 UI 用）。 */
export interface HumanInputPending {
  requestId: HumanInputRequestId;
  sessionId: SessionId;
  runId: RunId;
  toolCallId: ToolCallId;
  questions: readonly HumanInputQuestion[];
  createdAt: IsoTimestamp;
}

/**
 * §resume-payload：把一次挂起 run 的 messageLog 持久化到 SQLite；后续 resumeHuman()
 *   把它取出来拼进新一轮 run 的 StartInput._resumeMessageLog，LLM 看到的就是「上一轮
 *   我调了 ask_user，现在答案来了」的完整上下文。
 */
export interface HumanInputResumePayload {
  sessionId: SessionId;
  runId: RunId;
  /** 上一轮 run 截至挂起前的 messageLog；不包含 ask_user 的 tool result（resume 时再 push）。 */
  messageLog: ReadonlyArray<LlmMessage>;
  /** 触发挂起的那个 ask_user toolCallId（kernel 内部追踪 id，UUID）—— resume 时把 answers
   *   作为该 toolCall 的结果回灌。**仅用于 kernel 内部追踪，不直接进 messageLog**。 */
  pendingToolCallId: ToolCallId;
  /** LLM 给的 tool_call.id（assistant 消息 tool_calls[i].id 也是这个）—— resumeHuman
   *   push role:'tool' 消息时 toolCallId 字段必须用此值，才能通过 assertInvariantBeforePush
   *   检查（invariant 要求 role:'tool'.toolCallId ∈ 上一条 assistant(tool_calls).toolCalls[i].id）。
   *   没有此字段时 invariant 会抛 "toolCallId does not match any preceding assistant(tool_calls).id"。 */
  llmToolCallId: string;
  createdAt: IsoTimestamp;
}

/** Runtime 提供给 Orchestrator 的 resume 存储（duck-type；runtime 落到 SQLite）。 */
export interface HumanInputResumeStore {
  save(payload: HumanInputResumePayload): Promise<void>;
  load(sessionId: SessionId, runId: RunId): Promise<HumanInputResumePayload | null>;
  delete(sessionId: SessionId, runId: RunId): Promise<void>;
}