import type { IsoTimestamp } from './ids.ts';
import type { ToolEffect } from './tool.ts';
import type { SensitiveFinding } from './workspace.ts';

export type PermissionTier = 'read' | 'write' | 'execute' | 'network' | 'destructive';

export type PermissionEffect = 'allow' | 'deny' | 'ask';

/**
 * 提醒强度（步骤 4：区分「强提醒」与「弱提醒」）。
 *
 * modal：必须打断用户。用于不可逆 / 越界 / 提权 / 破坏性 / 凭据访问。
 * notice：可展示但不必阻塞。用于工作区内、无 findings 的常规 write / execute
 *        （例如白名单外的构建命令），避免规则不完备时把用户淹没在弹窗里。
 *
 * 语义约束：notice 只降低「打断程度」，不改变判定结果——是否放行仍由
 * Guard.decide 的 allow/ask/deny 决定；notice 也允许被记住（不像 critical）。
 */
export type PermissionPromptLevel = 'modal' | 'notice';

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
  /**
   * 提醒强度（步骤 4）。默认 'modal'（强提醒）。
   *   'notice' 表示本次可以「非阻塞式」告知（如工具卡片打标 / 折叠记录），
   *   典型场景是工作区内、无敏感 findings 的常规 write / execute。
   */
  promptLevel?: PermissionPromptLevel;
  /**
   * 工具自述的副作用（ToolManifest.effects 透传）。
   *   Guard 优先按它构建执行计划；缺失时才回退到 args 键名推断。
   */
  effects?: ToolEffect[];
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
  | 'readonly_command'
  /** 步骤 3：工具声明的副作用全部落在工作区内且无敏感项（manifest.effects） */
  | 'declared_effects_safe';

export type AuthorizeOutcome =
  | { allowed: true; via: AuthorizeVia; ruleId?: string }
  | { allowed: false; reason: string; findings?: SensitiveFinding[] }
  | {
      allowed: 'ask';
      request: PermissionDetail;
      findings?: SensitiveFinding[];
      requiresReview?: boolean;
      /**
       * 步骤 4：本次提醒强度。缺省 'modal'（强提醒 / 必须打断）。
       *   'notice' = 可非阻塞告知；调用方（desktop broker / renderer）据此决定
       *   弹模态框还是仅在工具卡片上打标。
       */
      promptLevel?: PermissionPromptLevel;
    };

export interface YoloConfirmation {
  workspaceRoot: string;
  understoodRisks: string[];
  expiresAt?: string;
}
