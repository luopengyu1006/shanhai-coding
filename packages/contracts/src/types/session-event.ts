import type { CheckpointReason } from './checkpoint.ts';
import type { BudgetAction } from './context.ts';
import type {
  CheckpointId,
  IsoTimestamp,
  MemoryId,
  MessageId,
  RunId,
  SessionId,
  TokenCount,
  ToolCallId,
  Usd,
} from './ids.ts';
import type { LoopGuardAction, LoopGuardKind } from './loopguard.ts';
import type { CompactionLevel, MemoryKind, MemoryLayer } from './memory.ts';
import type { Message } from './message.ts';
import type { ModelRole } from './model.ts';
import type {
  AllowScope,
  PermissionDecision,
  PermissionDetail,
  PermissionTier,
} from './permission.ts';
import type { RunStatus, RunTrigger, RunUsage } from './run.ts';
import type { TodoListItem, TodoProgress } from './tool.ts';
import type { ViewEnvelope } from './view.ts';

export type InterruptReason = 'user_cancel' | 'app_quit' | 'crash' | 'timeout' | 'guard';

export type SessionEvent =
  | {
      type: 'session.created';
      sessionId: SessionId;
      workspaceRoot: string;
      profileId: string;
      at: IsoTimestamp;
    }
  | {
      type: 'run.started';
      runId: RunId;
      sessionId: SessionId;
      trigger: RunTrigger;
      at: IsoTimestamp;
    }
  | {
      type: 'message.appended';
      messageId: MessageId;
      runId: RunId;
      message: Message;
      at: IsoTimestamp;
    }
  | {
      type: 'tool.call.requested';
      toolCallId: ToolCallId;
      runId: RunId;
      name: string;
      input: unknown;
      at: IsoTimestamp;
    }
  | {
      type: 'permission.requested';
      requestId: string;
      toolCallId: ToolCallId;
      tier: PermissionTier;
      detail: PermissionDetail;
      at: IsoTimestamp;
    }
  | {
      type: 'permission.decided';
      requestId: string;
      decision: PermissionDecision;
      scope: AllowScope;
      at: IsoTimestamp;
    }
  | {
      type: 'checkpoint.created';
      checkpointId: CheckpointId;
      runId: RunId;
      reason: CheckpointReason;
      at: IsoTimestamp;
    }
  | {
      type: 'tool.call.completed';
      toolCallId: ToolCallId;
      /**
       * §Run-process：所属 run。
       *
       *   之前本事件**不携带 runId** → EventStore.append 落库时 run_id 列为 NULL，
       *   后果有二：
       *     1) 无法按 run 拉「运行过程」明细（懒加载的前提）；
       *     2) 历史回放时 renderer 的 projectSessionEventToAgentEvent 因缺 runId
       *        直接丢弃 → 老会话里所有工具结果都丢失，工具永远停在「运行中」。
       *   现补上 runId（tool.call.requested 本来就有）→ 两个问题一并解决。
       */
      runId: RunId;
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
      at: IsoTimestamp;
    }
  | {
      type: 'context.compacted';
      runId: RunId;
      fromTokens: TokenCount;
      toTokens: TokenCount;
      producedLevel: CompactionLevel;
      /** §7.3：本次压缩摘要产出并回填到工作记忆的事实条数（0 = 未回填）。 */
      preservedFactCount?: number;
      at: IsoTimestamp;
    }
  | {
      /**
       * §7.3 / P2-9：工作记忆 todo 清单快照（每次 todo_write 成功后落库）。
       *   落库目的：切会话 / 重启回放时任务条能恢复到写入时的状态，
       *   不依赖 `shanhai.session.todos` 的额外读取。
       */
      type: 'todo.updated';
      items: TodoListItem[];
      progress: TodoProgress;
      at: IsoTimestamp;
    }
  | {
      type: 'budget.warning';
      runId: RunId;
      usedTokens: TokenCount;
      limitTokens: TokenCount;
      usedCostUsd: Usd;
      at: IsoTimestamp;
    }
  | {
      type: 'budget.exceeded';
      runId: RunId;
      action: BudgetAction;
      at: IsoTimestamp;
    }
  | {
      // SPEC §16.2 / §19 M5-19 — 全局日 / 月费用上限熔断
      // 触发：globalDailyCostUsdCap / globalMonthlyCostUsdCap 已超；新 run 被拒。
      // 不携带 runId 因为被拒时 run 还未创建。
      type: 'cost.cap.exceeded';
      scope: 'daily' | 'monthly';
      usedCostUsd: Usd;
      capCostUsd: Usd;
      sessionId: SessionId;
      reason: string;
      at: IsoTimestamp;
    }
  | {
      type: 'subagent.spawned';
      childRunId: RunId;
      parentRunId: RunId;
      task: string;
      modelRole: ModelRole;
      at: IsoTimestamp;
    }
  | {
      type: 'subagent.returned';
      childRunId: RunId;
      summary: string;
      tokensUsed: TokenCount;
      at: IsoTimestamp;
    }
  | {
      type: 'loop.guard.triggered';
      runId: RunId;
      kind: LoopGuardKind;
      action: LoopGuardAction;
      at: IsoTimestamp;
    }
  | {
      type: 'memory.candidate';
      memoryId: MemoryId;
      layer: MemoryLayer;
      kind: MemoryKind;
      at: IsoTimestamp;
    }
  | {
      type: 'memory.promoted';
      memoryId: MemoryId;
      at: IsoTimestamp;
    }
  | {
      type: 'error.occurred';
      runId: RunId | null;
      code: string;
      retryable: boolean;
      message: string;
      at: IsoTimestamp;
    }
  | {
      type: 'run.completed';
      runId: RunId;
      status: RunStatus;
      usage: RunUsage;
      at: IsoTimestamp;
    }
  | {
      type: 'run.interrupted';
      runId: RunId;
      reason: InterruptReason;
      at: IsoTimestamp;
    }
  | {
      type: 'rollback.performed';
      toCheckpointId: CheckpointId;
      at: IsoTimestamp;
    };

export type SessionEventType = SessionEvent['type'];
