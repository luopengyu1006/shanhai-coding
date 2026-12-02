import type { BudgetAction } from './context.ts';
import type { IsoTimestamp, ProjectKeyId, RunId, SessionId, TokenCount, Usd } from './ids.ts';
import type { RunUsage } from './run.ts';

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_permission'
  | 'paused'
  | 'failed'
  | 'archived'
  | 'interrupted';

export interface Budget {
  maxTokensPerRun: TokenCount | null;
  maxCostUsdPerRun: Usd | null;
  maxTokensPerSession: TokenCount | null;
  maxCostUsdPerSession: Usd | null;
  maxToolCallsPerRun: number | null;
  maxWallClockMsPerRun: number | null;
  onExceed: BudgetAction;
}

export interface Session {
  id: SessionId;
  title: string;
  workspaceRoot: string;
  profileId: string;
  // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — projectKeyId 字段
  //   workspaceRoot 哈希归一化后 16 字符 hex（与 vector / semantic / snapshot
  //   的 projectKey 字段同语义；storage.project_key 列在 migration 001 已存在）
  projectKey: ProjectKeyId;
  // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.3 — activeSkill 数据源（v1.61
  //   SkillClassifier 已实现；本字段在 session 粒度持久化分类结果）
  //   §0.1 硬规则 9：v1 仅占位 null（v1.61 SkillClassifier 在 run 内临时激活，
  //   session 级 activeSkill 由 L1.6 续卡补完）
  activeSkill: string | null;
  // §19 M5+ / v1.92+ Models-rescue：per-session 模型绑定。
  //   - 与 session.activeSkill 同型：TEXT NULL。
  //   - null = 走 models.json.activeModelId 兜底（仍为 null 时回退 env）。
  //   - 切换流程：UI → shanhai.session.setActiveModel → SessionRepository.setActiveModel
  //     → next session.send 时由 llm-bridge 按 sessionId 选对应 provider。
  activeModelId: string | null;
  status: SessionStatus;
  parentSessionId: SessionId | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  lastEventSeq: number;
  budget: Budget;
  totals: RunUsage;
  tags: string[];
}

export interface SessionState {
  session: Session;
  foldedSeq: number;
  totals: RunUsage;
  status: SessionStatus;
}

export type RecoveryAction = 'continue' | 'synthesize_tool_result' | 'rollback' | 'ask_user';

export interface RecoveryPoint {
  sessionId: SessionId;
  lastEventSeq: number;
  danglingToolCalls: string[];
  pendingPermission: string | null;
  suggestedAction: RecoveryAction;
  /**
   * §Run-process：dangling toolCallId → 所属 runId（从 tool.call.requested 追溯）。
   *   合成「执行中断」结果时需要带上 runId（否则落库 run_id 列为 NULL，
   *   历史回放丢工具结果、按 run 懒加载也定位不到）。
   *   缺省（undefined）时按空 runId 处理 —— 不影响旧数据。
   */
  danglingRunIds?: ReadonlyMap<string, RunId>;
}

// [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — ProjectKey 完整契约
//   id 是从 workspaceRoot + profileId 派生的稳定 hash（跨进程 / 跨 OS 一致）
//   §0.1 硬规则 9：保留原 workspaceRoot / profileId 字段（向后兼容）
export interface ProjectKey {
  id: ProjectKeyId;
  workspaceRoot: string;
  profileId: string;
}
