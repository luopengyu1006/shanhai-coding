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
  // M5-记忆注入开关（v1.87）
  injectionEnabled: z.boolean(),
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

/**
 * §C+.7：标题生成模型选择
 *   - `providerId` + `modelId` 指向 catalog 里某条 ModelDescriptor
 *   - 不填（null）→ fallback 到 `chat.modelId`（即「正式聊天的模型」）
 *   - 都不存在 → 不生成标题（保持 '新会话' fallback）
 */
export const TitleConfigSchema = z.object({
  /** 专门跑标题生成的模型；留 null 表示「走 fallback」 */
  providerId: z.string().min(1).nullable(),
  modelId: z.string().min(1).nullable(),
  /** 标题 prompt token 上限；超出截断 */
  maxInputTokens: z.number().int().positive(),
  /** 标题文本长度上限（字符）；超出截断，避免长标题撑爆 sidebar */
  maxOutputChars: z.number().int().positive(),
});

/**
 * §C+.7：正式聊天模型 — 用作 title 模型的 fallback。
 *   - 启动时读取，供 runtime pool 选 chat role 用
 *   - 同样的 `providerId` + `modelId` 模式，方便复用同一份 catalog
 */
export const ChatConfigSchema = z.object({
  providerId: z.string().min(1).nullable(),
  modelId: z.string().min(1).nullable(),
});

export const TelemetryConfigSchema = z.object({
  redactKeys: z.array(z.string()),
  logRetentionDays: z.number().int().positive(),
  traceRetentionDays: z.number().int().positive(),
});

export const RemoteProjectConfigSchema = z.object({
  alias: z.string().min(1),
  label: z.string().min(1),
  workspaceRoot: z.string().min(1),
});

export const RemoteFeishuConfigSchema = z.object({
  enabled: z.boolean(),
  appId: z.string(),
  appSecretRef: z.string().min(1),
  allowedOpenIds: z.array(z.string()),
  projects: z.array(RemoteProjectConfigSchema),
  defaultProject: z.string().min(1).nullable(),
  askUserTimeoutMs: z.number().int().positive(),
  permissionTimeoutMs: z.number().int().positive(),
  progressUpdateMs: z.number().int().positive(),
  allowSessionScope: z.boolean(),
  groupMode: z.enum(['topic', 'off']),
  historyExportFormat: z.literal('markdown'),
  /** run 结果里的图片 / 视频是否作为飞书媒体消息下发（缺省 = 开启）。 */
  deliverMedia: z.boolean().optional(),
});

export const RemoteConfigSchema = z.object({
  feishu: RemoteFeishuConfigSchema,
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
  // §C+.7：title 与 chat 模型双双可空 —— null = 走 fallback / 不启用
  title: TitleConfigSchema,
  chat: ChatConfigSchema,
  telemetry: TelemetryConfigSchema,
  remote: RemoteConfigSchema,
});

export type AppConfigInput = z.input<typeof AppConfigSchema>;
