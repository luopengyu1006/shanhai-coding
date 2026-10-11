import type { BudgetAction } from './context.ts';
import type { IsoTimestamp, SessionId, TokenCount, Usd } from './ids.ts';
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
}

export interface ProjectKey {
  workspaceRoot: string;
  profileId: string;
}
