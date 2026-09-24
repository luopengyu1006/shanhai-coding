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
  telemetry: {
    redactKeys: ['apiKey', 'token', 'secret', 'password', 'authorization'],
    logRetentionDays: 14,
    traceRetentionDays: 14,
  },
};
