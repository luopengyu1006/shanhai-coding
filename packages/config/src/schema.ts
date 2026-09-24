import { z } from 'zod';

export const RoutingConfigSchema = z.object({
  budgetPressureThreshold: z.number().min(0).max(1),
  defaultFallbackEnabled: z.boolean(),
});

export const ContextConfigSchema = z.object({
  defaultWindowRatio: z.number().positive(),
  minHistoryTokens: z.number().int().nonnegative(),
  protectRecentTurns: z.number().int().nonnegative(),
  maxL1Count: z.number().int().positive(),
  maxL2Count: z.number().int().positive(),
  safetyMarginRatio: z.number().min(0).max(1),
  minOutputReserve: z.number().int().positive(),
  maxOutputReserve: z.number().int().positive(),
});

export const ArtifactConfigSchema = z.object({
  inlineThreshold: z.number().int().positive(),
  maxBytesPerSession: z.number().int().positive(),
});

export const SubagentConfigSchema = z.object({
  maxConcurrent: z.number().int().positive(),
  maxDepth: z.number().int().positive(),
  maxTurnsDefault: z.number().int().positive(),
  maxTokensDefault: z.number().int().nonnegative(),
  maxSummaryTokensDefault: z.number().int().positive(),
});

export const MemoryConfigSchema = z.object({
  longtermMaxActive: z.number().int().positive(),
  archiveRatio: z.number().min(0).max(1),
  recallHybridWeights: z.object({
    semantic: z.number().min(0).max(1),
    keyword: z.number().min(0).max(1),
    recency: z.number().min(0).max(1),
  }),
  injectCap: z.number().min(0).max(1),
});

export const StageConfigSchema = z.object({
  mode: z.enum(['heuristic', 'classifier', 'hybrid']),
  classifierEnabled: z.boolean(),
  stickyTurns: z.number().int().nonnegative(),
});

export const UiConfigSchema = z.object({
  diffMaxLines: z.number().int().positive(),
  theme: z.enum(['light', 'dark', 'system']),
  streamBatchMs: z.number().int().positive(),
});

export const EmbeddingConfigSchema = z.object({
  backend: z.enum(['api', 'local']),
  model: z.string().min(1),
  dimensions: z.number().int().positive(),
  maxInputTokens: z.number().int().positive(),
  prefix: z.object({ query: z.string(), passage: z.string() }).nullable(),
});

export const TelemetryConfigSchema = z.object({
  redactKeys: z.array(z.string()),
  logRetentionDays: z.number().int().positive(),
  traceRetentionDays: z.number().int().positive(),
});

export const AppConfigSchema = z.object({
  routing: RoutingConfigSchema,
  context: ContextConfigSchema,
  artifact: ArtifactConfigSchema,
  subagent: SubagentConfigSchema,
  memory: MemoryConfigSchema,
  stage: StageConfigSchema,
  ui: UiConfigSchema,
  embedding: EmbeddingConfigSchema,
  telemetry: TelemetryConfigSchema,
});

export type AppConfigInput = z.input<typeof AppConfigSchema>;
