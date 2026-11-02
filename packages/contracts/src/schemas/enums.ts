import { z } from 'zod';

export const RoleSchema = z.enum(['system', 'user', 'assistant', 'tool']);

export const PermissionTierSchema = z.enum(['read', 'write', 'execute', 'network', 'destructive']);

export const ModelRoleSchema = z.enum([
  'planner',
  'executor',
  'compactor',
  'classifier',
  'embedder',
  'vision',
  'fallback',
]);

export const SessionStatusSchema = z.enum([
  'idle',
  'running',
  'awaiting_permission',
  'paused',
  'failed',
  'archived',
]);

export const RunStatusSchema = z.enum([
  'completed',
  'failed',
  'interrupted',
  'budget_exceeded',
  'awaiting_user',
]);

export const RunTriggerSchema = z.enum(['user', 'schedule', 'queue', 'subagent', 'resume', 'hook']);

export const MemoryLayerSchema = z.enum(['working', 'longterm', 'project']);

export const MemoryKindSchema = z.enum([
  'user_preference',
  'correction',
  'code_style',
  'project_convention',
  'architecture_fact',
  'api_contract',
  'workflow',
  'pitfall',
  'decision',
  'environment',
]);

export const MemoryStatusSchema = z.enum(['candidate', 'active', 'pinned', 'archived', 'rejected']);

export const CompactionLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
]);

export const LoopGuardKindSchema = z.enum([
  'repeat_tool_call',
  'repeat_failed_edit',
  'no_progress',
  'oscillation',
  'vision_no_change',
  'tool_call_thrashing',
  'budget_burn',
  'turn_limit_soft',
]);

export const LoopGuardActionSchema = z.enum([
  'nudge',
  'strategy_switch',
  'rollback',
  'ask_user',
  'abort',
]);

export const BudgetActionSchema = z.enum(['warn', 'downgrade_model', 'compact', 'pause', 'abort']);

export const SessionStageSchema = z.enum([
  'explore',
  'plan',
  'implement',
  'verify',
  'review',
  'cleanup',
]);

export const PromptCachingSchema = z.enum([
  'none',
  'openai_implicit',
  'anthropic_explicit',
  'gemini_explicit',
  'deepseek_implicit',
]);

export const ToolCallingSupportSchema = z.enum(['native', 'prompted', 'none']);

export const FinishReasonSchema = z.enum([
  'stop',
  'tool_calls',
  'length',
  'content_filter',
  'abort',
  'error',
]);

export const ToolStatusSchema = z.enum([
  'pending',
  'awaiting_permission',
  'running',
  'succeeded',
  'failed',
  'denied',
  'aborted',
  'externalized',
]);

export const ImageSourceSchema = z.enum([
  'user_upload',
  'screenshot',
  'clipboard',
  'browser_preview',
]);

export const AllowScopeSchema = z.enum(['once', 'run', 'session', 'project', 'global']);
export const PermissionModeSchema = z.enum(['strict', 'balanced', 'open']);

export const PermissionEffectSchema = z.enum(['allow', 'deny', 'ask']);

export const PluginTrustSchema = z.enum(['global', 'project']);

export const CheckpointReasonSchema = z.enum([
  'run_start',
  'before_write_batch',
  'before_dangerous',
  'manual',
  'periodic',
]);

export const InterruptReasonSchema = z.enum([
  'user_cancel',
  'app_quit',
  'crash',
  'timeout',
  'guard',
]);

export const TruncationPolicySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({
    kind: z.literal('sliding_window'),
    keepRecentTurns: z.number().int().positive(),
    keepFirstTurn: z.boolean(),
  }),
  z.object({
    kind: z.literal('token_window'),
    maxHistoryTokens: z.number().int().positive(),
    keepFirstTurn: z.boolean(),
  }),
  z.object({
    kind: z.literal('hybrid'),
    softTurns: z.number().int().positive(),
    hardTokens: z.number().int().positive(),
    compactBeforeDrop: z.boolean(),
  }),
]);
