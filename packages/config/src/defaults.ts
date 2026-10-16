export interface RoutingConfig {
  budgetPressureThreshold: number;
  defaultFallbackEnabled: boolean;
}

export interface ContextConfig {
  defaultWindowRatio: number;
  minHistoryTokens: number;
  protectRecentTurns: number;
  maxL1Count: number;
  maxL2Count: number;
  safetyMarginRatio: number;
  minOutputReserve: number;
  maxOutputReserve: number;
}

export interface ArtifactConfig {
  inlineThreshold: number;
  maxBytesPerSession: number;
}

export interface SubagentConfig {
  maxConcurrent: number;
  maxDepth: number;
  maxTurnsDefault: number;
  maxTokensDefault: number;
  maxSummaryTokensDefault: number;
}

export interface MemoryConfig {
  longtermMaxActive: number;
  archiveRatio: number;
  recallHybridWeights: { semantic: number; keyword: number; recency: number };
  injectCap: number;
  // M5-记忆注入开关（v1.87）：默认关闭。开启时 recallMemoryBlock 才会产出非空 block。
  //   在 UI 设置页里可改；与 process.env.SHANHAI_MEMORY_INJECTION 互相 override。
  injectionEnabled: boolean;
}

export interface StageConfig {
  mode: 'heuristic' | 'classifier' | 'hybrid';
  classifierEnabled: boolean;
  stickyTurns: number;
}

export interface UiConfig {
  diffMaxLines: number;
  theme: 'light' | 'dark' | 'system';
  streamBatchMs: number;
}

export interface EmbeddingConfig {
  backend: 'api' | 'local';
  model: string;
  dimensions: number;
  maxInputTokens: number;
  prefix: { query: string; passage: string } | null;
}

/** §C+.7：标题生成模型 */
export interface TitleConfig {
  /** 专门跑标题生成的 providerId；null = 走 chat fallback */
  providerId: string | null;
  /** 专门跑标题生成的 modelId；null = 走 chat fallback */
  modelId: string | null;
  /** prompt token 上限；超出截断 */
  maxInputTokens: number;
  /** 输出最大字符数；超出截断，避免长标题撑爆 sidebar */
  maxOutputChars: number;
}

/** §C+.7：正式聊天模型 — 标题模型的 fallback */
export interface ChatConfig {
  providerId: string | null;
  modelId: string | null;
}

export interface TelemetryConfig {
  redactKeys: string[];
  logRetentionDays: number;
  traceRetentionDays: number;
}

export interface AppConfig {
  routing: RoutingConfig;
  context: ContextConfig;
  artifact: ArtifactConfig;
  subagent: SubagentConfig;
  memory: MemoryConfig;
  stage: StageConfig;
  ui: UiConfig;
  embedding: EmbeddingConfig;
  title: TitleConfig;
  chat: ChatConfig;
  telemetry: TelemetryConfig;
}

export const DEFAULT_CONFIG: AppConfig = {
  routing: {
    budgetPressureThreshold: 0.8,
    defaultFallbackEnabled: true,
  },
  context: {
    defaultWindowRatio: 1.0,
    minHistoryTokens: 4_000,
    protectRecentTurns: 3,
    maxL1Count: 20,
    maxL2Count: 8,
    safetyMarginRatio: 0.03,
    minOutputReserve: 8_192,
    maxOutputReserve: 16_384,
  },
  artifact: {
    inlineThreshold: 8 * 1024,
    maxBytesPerSession: 500 * 1024 * 1024,
  },
  subagent: {
    maxConcurrent: 3,
    maxDepth: 1,
    maxTurnsDefault: 12,
    maxTokensDefault: 0,
    maxSummaryTokensDefault: 800,
  },
  memory: {
    longtermMaxActive: 2_000,
    archiveRatio: 0.1,
    recallHybridWeights: { semantic: 0.6, keyword: 0.3, recency: 0.1 },
    injectCap: 0.05,
    injectionEnabled: false,
  },
  stage: {
    mode: 'heuristic',
    classifierEnabled: false,
    stickyTurns: 3,
  },
  ui: {
    diffMaxLines: 5_000,
    theme: 'system',
    streamBatchMs: 16,
  },
  embedding: {
    backend: 'local',
    model: 'multilingual-e5-small',
    dimensions: 384,
    maxInputTokens: 512,
    prefix: { query: 'query: ', passage: 'passage: ' },
  },
  // §C+.7：标题生成默认配置 — 留空走 fallback；chat 默认也是 null（用户/CLI 启动时显式指定）
  title: {
    providerId: null,
    modelId: null,
    maxInputTokens: 1024,
    maxOutputChars: 32,
  },
  chat: {
    providerId: null,
    modelId: null,
  },
  telemetry: {
    redactKeys: ['apiKey', 'token', 'secret', 'password', 'authorization'],
    logRetentionDays: 14,
    traceRetentionDays: 14,
  },
};
