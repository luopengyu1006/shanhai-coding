import type { CommandRiskFlag, PermissionTier } from './permission.ts';

export type CommandTokenKind = 'word' | 'quote' | 'op' | 'subshell' | 'redirect' | 'pipeline';

export interface CommandToken {
  kind: CommandTokenKind;
  value: string;
  start: number;
  end: number;
}

export interface CommandAnalysis {
  raw: string;
  normalized: string;
  tokens: CommandToken[];
  executables: string[];
  isDestructive: boolean;
  suggestedTier: PermissionTier;
  riskFactors: CommandRiskFlag[];
  hasSubshell: boolean;
  hasRedirect: boolean;
  hasSudo: boolean;
  hasSecretEnv: boolean;
  matchedAllowPrefix: string | null;
  subshellCount: number;
  redirectCount: number;
  parsedOk: boolean;
}
