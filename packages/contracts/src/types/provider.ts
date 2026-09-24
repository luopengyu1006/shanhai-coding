import type { ProviderId, TokenCount } from './ids.ts';
import type { LlmRequest, LlmStreamChunk } from './llm.ts';
import type {
  EmbeddingModelSpec,
  EmbedRequest,
  ModelCapabilities,
  ModelDescriptor,
  ProviderHealth,
} from './model.ts';

export interface ModelProvider {
  readonly id: ProviderId;
  readonly kind: 'openai_compatible' | 'anthropic' | 'gemini' | 'ollama' | 'mock';
  listModels(): Promise<ModelDescriptor[]>;
  probeCapabilities(modelId: string): Promise<ModelCapabilities>;
  chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
  embed?(req: EmbedRequest): Promise<number[][]>;
  countTokens?(text: string): Promise<TokenCount>;
  healthCheck(): Promise<ProviderHealth>;
}

export interface EmbeddingBackend {
  readonly id: string;
  readonly kind: 'api' | 'local';
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch: number;
  embed(req: EmbedRequest): Promise<number[][]>;
  warmup?(): Promise<void>;
  dispose(): Promise<void>;
}
