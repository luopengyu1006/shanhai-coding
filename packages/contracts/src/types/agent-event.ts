import type { Checkpoint } from './checkpoint.ts';
import type { BudgetAction, BudgetReport } from './context.ts';
import type {
  IsoTimestamp,
  MessageId,
  RunId,
  SessionId,
  TokenCount,
  ToolCallId,
  Usd,
} from './ids.ts';
import type { LoopGuardAction, LoopGuardKind } from './loopguard.ts';
import type { CompactionLevel, MemoryLayer } from './memory.ts';
import type { Message } from './message.ts';
import type { PendingInput } from './pending-input.ts';
import type { PermissionDecision, PermissionDetail, UserQuestion } from './permission.ts';
import type { RunStatus, RunUsage } from './run.ts';
import type { RecoveryPoint } from './session.ts';
import type { TodoListItem, TodoProgress, ToolProgressEventPayload } from './tool.ts';
import type { ViewEnvelope } from './view.ts';

export type AgentEvent =
  | { kind: 'run.started'; runId: RunId; at: IsoTimestamp }
  | {
      kind: 'text.delta';
      runId: RunId;
      messageId: MessageId;
      text: string;
    }
  | { kind: 'reasoning.delta'; runId: RunId; text: string }
  | { kind: 'message.completed'; runId: RunId; message: Message; at?: IsoTimestamp }
  | {
      kind: 'tool.call.started';
      runId: RunId;
      toolCallId: ToolCallId;
      name: string;
      args: unknown;
      tier: string;
      at?: IsoTimestamp;
    }
  | { kind: 'tool.call.progress'; toolCallId: ToolCallId; event: ToolProgressEventPayload }
  | {
      kind: 'tool.call.completed';
      runId: RunId;
      toolCallId: ToolCallId;
      result:
        | { kind: 'inline'; text: string }
        | {
            kind: 'externalized';
            artifactId: string;
            summary: string;
            preview: string;
            totalBytes: number;
          }
        | { kind: 'view'; text: string; envelope: ViewEnvelope }
        // ADR-0091：带图片的工具结果（截图）；text 始终含 [screenshot <path>] 标记。
        | {
            kind: 'image';
            text: string;
            images: Array<{ mimeType: string; data: string }>;
            path?: string;
          };
      isError: boolean;
      durationMs: number;
      at?: IsoTimestamp;
    }
  | {
      kind: 'permission.requested';
      runId: RunId;
      requestId: string;
      detail: PermissionDetail;
    }
  | { kind: 'permission.resolved'; requestId: string; decision: PermissionDecision }
  | { kind: 'question.asked'; runId: RunId; requestId: string; questions: UserQuestion[] }
  | {
      kind: 'context.compacted';
      runId: RunId;
      fromTokens: TokenCount;
      toTokens: TokenCount;
      level: CompactionLevel;
      /** §7.3 / M3-08：本次压缩回填到工作记忆的 PreservedFact 条数（观测用）。 */
      preservedFactCount?: number;
    }
  | { kind: 'budget.update'; runId: RunId; report: BudgetReport }
  | {
      kind: 'budget.alert';
      runId: RunId;
      action: BudgetAction;
      message: string;
    }
  | {
      // §16.2 / §19 M5-19 — 全局费用上限熔断事件（区别于单 run 内的 budget.alert）
      kind: 'cost.cap.exceeded';
      runId: RunId;
      scope: 'daily' | 'monthly';
      usedCostUsd: Usd;
      capCostUsd: Usd;
      sessionId: SessionId;
      reason: string;
    }
  | {
      kind: 'loop.guard';
      runId: RunId;
      loopGuardKind: LoopGuardKind;
      action: LoopGuardAction;
      message: string;
    }
  | { kind: 'checkpoint.created'; runId: RunId; checkpoint: Checkpoint }
  | {
      kind: 'subagent.spawned';
      parentRunId: RunId;
      childRunId: RunId;
      task: string;
      modelRole?: string;
      at?: IsoTimestamp;
    }
  | {
      kind: 'subagent.started';
      parentRunId: RunId;
      childRunId: RunId;
      task: string;
      modelRole?: string;
      at?: IsoTimestamp;
    }
  | { kind: 'subagent.event'; childRunId: RunId; inner: AgentEvent }
  | {
      kind: 'subagent.completed';
      childRunId: RunId;
      result: {
        status: 'success' | 'failed' | 'budget_exceeded' | 'max_turns';
        summary: string;
        structured?: unknown;
        tokensUsed: TokenCount;
        costUsd: Usd;
        artifacts: string[];
        toolCallCount: number;
      };
    }
  | {
      kind: 'memory.updated';
      entries: Array<{ id: string; layer: MemoryLayer; kind: string; content: string }>;
    }
  | {
      kind: 'index.progress';
      workspaceRoot: string;
      progress: {
        phase: 'scanning' | 'parsing' | 'embedding' | 'finalizing' | 'idle';
        filesDone: number;
        filesTotal: number;
        chunksDone: number;
        chunksTotal: number;
      };
    }
  | {
      kind: 'error';
      runId: RunId | null;
      code: string;
      message: string;
      userMessage: string;
      retryable: boolean;
      at?: IsoTimestamp;
    }
  | {
      /**
       * §llm-resilience P2：上游建连失败后即将重试（指数退避中）。
       *   - 只在**尚未产出任何 chunk** 时会出现（已出内容绝不重试）。
       *   - 纯观测事件，不落库（不进 SessionEvent），UI 用它显示「正在重试 2/4」。
       *   - 失败终态仍由后续 error 事件告知；重试成功则后续正常 text.delta。
       */
      kind: 'llm.retry';
      runId: RunId;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      status?: number;
      code?: string;
      providerId?: string;
      modelId?: string;
    }
  | {
      kind: 'run.completed';
      runId: RunId;
      status: RunStatus;
      usage: RunUsage;
      at?: IsoTimestamp;
    }
  | {
      // §human-input §cross-restart-recovery（实时下发补齐）：ask_user 用户提交答案后
      //   由 kernel orchestrator.resumeHuman 同步 emit。renderer reducer 据此把
      //   role='user_choice' 的 StoreMessage 推到 messagesBySession，ChatMessage 渲染
      //   UserChoiceBubble（与 history.load 拉到的 user_choice 共用同一条路径 —— 一致回显）。
      //   * sessionId 必须带 —— 多 session 并发时 renderer 按 sid 投影写入。
      //   * message 字段是结构化问答卡内容（与 SessionHistoryService.appendUserChoice
      //     落 SQLite 的 role='user_choice' message 同源），包含 questions / answers /
      //     selectedLabels + runId。
      kind: 'user.choice.recorded';
      sessionId: SessionId;
      runId: RunId;
      message: Message;
      at: IsoTimestamp;
    }
  | {
      kind: 'runtime.recovered';
      sessionId: SessionId;
      recoveryPoint: RecoveryPoint;
    }
  | {
      /**
       * P2-9：todo 清单变更（todo_write 成功后由 orchestrator 发布）。
       *   携带写入后的完整清单（含被保留的已完成历史），renderer 可直接展示，
       *   不必再从 tool_call args 反推。
       */
      kind: 'todo.updated';
      sessionId: SessionId;
      items: readonly TodoListItem[];
      progress: TodoProgress;
      at: IsoTimestamp;
    }
  | {
      /**
       * 运行中输入队列变更（P1）。
       *   - pending：该会话当前排队中的全部条目（真相源在主进程）
       *   - dispatched：本次变更刚刚派发了一条（renderer 据此把 user 气泡落到消息流）
       *     renderer 侧不会为排队中的消息做乐观插入，避免「排队中也算历史」。
       */
      kind: 'pending_input.updated';
      sessionId: SessionId;
      pending: readonly PendingInput[];
      dispatched?: { id: string; text: string };
      at: IsoTimestamp;
    }
  | {
      /**
       * 插话已生效（P2 steer）：用户消息已注入当前 run 的下一次 LLM 调用。
       *   renderer 据此把它作为一条正式 user 气泡落进消息流（与 dispatched 同型，
       *   但语义是「并进当前 run」而不是「起新一轮」）。
       */
      kind: 'steer.applied';
      runId: RunId;
      text: string;
      /**
       * 2026-11-18（让 Agent 看这一屏）：插话携带的图片附件（base64 dataUrl）。
       *   renderer 据此在气泡上显示缩略图；无附件时不带该字段。
       */
      attachments?: ReadonlyArray<{
        kind: 'image';
        name: string;
        mimeType: string;
        /** data:<mime>;base64,... —— 直接给 <img src>。 */
        dataUrl: string;
      }>;
      at: IsoTimestamp;
    };

export type AgentEventKind = AgentEvent['kind'];
