import type { IsoTimestamp } from './ids.ts';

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
}

export type AuthorizeVia = 'yolo' | 'rule' | 'tier_readonly' | 'tier_network_allowlist';

export type AuthorizeOutcome =
  | { allowed: true; via: AuthorizeVia; ruleId?: string }
  | { allowed: false; reason: string }
  | { allowed: 'ask'; request: PermissionDetail };

export interface YoloConfirmation {
  workspaceRoot: string;
  understoodRisks: string[];
  expiresAt?: string;
}
