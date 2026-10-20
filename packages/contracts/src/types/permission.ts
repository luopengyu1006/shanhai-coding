import type { IsoTimestamp } from './ids.ts';
import type { SensitiveFinding } from './workspace.ts';

export type PermissionTier = 'read' | 'write' | 'execute' | 'network' | 'destructive';

export type PermissionEffect = 'allow' | 'deny' | 'ask';

export type AllowScope = 'once' | 'session' | 'project' | 'global';

export interface PermissionDetail {
  tool?: string;
  toolName: string;
  tier: PermissionTier;
  argsSummary?: string;
  args?: Record<string, unknown>;
  argsDigest?: string;
  riskFactors?: CommandRiskFlag[];
  explanation?: string;
  command?: string;
  commandTokens?: string[];
  commandRisk?: CommandRiskFlag[];
  diffPreview?: {
    filePath: string;
    hunks: number;
    added: number;
    removed: number;
  };
  /** 敏感操作判定结果（见 SensitiveFinding）；命中 critical 时必须人工审核 */
  findings?: SensitiveFinding[];
  /**
   * true = 该次调用命中了 critical 敏感项，UI 必须弹审核且不提供「本会话记住」。
   * 与 riskFactors 的区别：riskFactors 只描述命令自身的危险度，findings 还包含
   * 「跨越工作区边界」这类与目录绑定相关的判定。
   */
  requiresReview?: boolean;
}

export type CommandRiskFlag =
  | 'destructive_rm'
  | 'destructive_disk'
  | 'permission_change'
  | 'network_call'
  | 'downloads_script'
  | 'elevated_shell'
  | 'background_daemon'
  | 'env_modification';

export interface UserQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface UserQuestion {
  question: string;
  header: string;
  options: UserQuestionOption[];
  multiSelect: boolean;
}

export interface PermissionDecision {
  effect: PermissionEffect;
  scope: AllowScope;
  reason?: string;
  remembered: boolean;
}

export interface PermissionRule {
  id: string;
  scope: AllowScope;
  projectKey: string | null;
  sessionId: string | null;
  match: {
    toolName: string | readonly string[];
    argsHash?: string;
    pattern?: string;
    argPatterns?: Record<string, string>;
    pathGlobs?: string[];
  };
  effect: PermissionEffect;
  fingerprint: string;
  hitCount: number;
  createdAt: IsoTimestamp;
  note?: string;
}

export interface AuthorizeRequest {
  detail: PermissionDetail;
  fingerprint?: string;
  /**
   * 本次调用所属会话的工作区根（per-session 绑定）。
   * 不传时退回 Guard 构造时的默认根；传了就用它做越界判定与缓存键，
   * 从而让「多项目并行会话」各自以自己的目录为边界。
   */
  workspaceRoot?: string;
}

export type AuthorizeVia =
  | 'yolo'
  | 'rule'
  | 'tier_readonly'
  | 'tier_network_allowlist'
  | 'readonly_command';

export type AuthorizeOutcome =
  | { allowed: true; via: AuthorizeVia; ruleId?: string }
  | { allowed: false; reason: string; findings?: SensitiveFinding[] }
  | {
      allowed: 'ask';
      request: PermissionDetail;
      findings?: SensitiveFinding[];
      requiresReview?: boolean;
    };

export interface YoloConfirmation {
  workspaceRoot: string;
  understoodRisks: string[];
  expiresAt?: string;
}
