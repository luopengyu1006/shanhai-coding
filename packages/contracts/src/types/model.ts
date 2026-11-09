import type { IsoTimestamp, ProviderId, TokenCount, Usd } from './ids.ts';
import type { ModelEffort } from './models.ts';

export type ModelRole =
  | 'planner'
  | 'executor'
  | 'compactor'
  | 'classifier'
  | 'embedder'
  | 'vision'
  | 'fallback';

export type PromptCaching =
  | 'none'
  | 'openai_implicit'
  | 'anthropic_explicit'
  | 'gemini_explicit'
  | 'deepseek_implicit';
export type ToolCallingSupport = 'native' | 'prompted' | 'none';

export interface ModelCapabilities {
  streaming: boolean;
  toolCalling: ToolCallingSupport;
  parallelToolCalls: boolean;
  vision: boolean;
  audio: boolean;
  reasoning: boolean;
  promptCaching: PromptCaching;
  contextWindow: TokenCount;
  maxOutputTokens: TokenCount;
  supportsSystemRole: boolean;
  strictJsonSchema: boolean;
}

export interface ModelPricing {
  promptUsdPer1k: Usd;
  completionUsdPer1k: Usd;
  cachedPromptUsdPer1k: Usd;
}

export interface ModelDescriptor {
  id: string;
  providerId: ProviderId;
  displayName: string;
  capabilities: ModelCapabilities;
  pricing: ModelPricing;
  roles: ModelRole[];
  latencyHintMs: number;
  enabled: boolean;
}

export interface ProviderHealth {
  ok: boolean;
  latencyMs: number;
  consecutiveFailures: number;
  circuitState: 'closed' | 'half_open' | 'open';
  lastError?: string;
}

export interface ProviderConfig {
  id: ProviderId;
  kind: 'openai_compatible' | 'anthropic' | 'gemini' | 'ollama' | 'mock';
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /**
   * §Effort：思考深度档位（请求体 `output_config: { effort }`）。
   *   缺省 / undefined = **不注入** output_config —— 请求体与本项目既有行为
   *   逐字节一致（服务端按自身默认档处理）。
   *
   *   不含 'none'：深度思考不支持关闭（服务端对 effort:'none' / thinking:disabled
   *   一律返 400）。
   */
  effort?: ModelEffort;
  enabled: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface EmbeddingModelSpec {
  id: string;
  displayName: string;
  dimensions: number;
  maxInputTokens: number;
  prefix: { query: string; passage: string } | null;
  normalize: boolean;
  runtime: 'onnx' | 'api';
  quantization: 'q8' | 'fp32' | 'none';
  artifacts: Array<{ file: string; url: string; sha256: string; sizeBytes: number }>;
  languages: string[];
}

export interface EmbedRequest {
  inputs: string[];
  model: string;
  dimensions?: number;
  purpose: 'code_index' | 'memory' | 'query';
}

export interface RoutingContext {
  estimatedInputTokens: number;
  requiresVision: boolean;
  budgetPressure: number;
  sessionStage: 'explore' | 'implement' | 'verify' | 'review';
  purpose: string;
}

export interface ResolvedModel {
  modelId: string;
  providerId: ProviderId;
  role: ModelRole;
  reason: string;
}

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'abort' | 'error';
