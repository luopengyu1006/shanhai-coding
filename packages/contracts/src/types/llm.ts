import type {
  Milliseconds,
  ProviderId,
  RunId,
  SessionId,
  TokenCount,
  ToolCallId,
  Usd,
} from './ids.ts';
import type { FinishReason, ModelRole } from './model.ts';

export interface LlmToolSchema {
  name: string;
  description: string;
  parameters: unknown;
}

export type LlmMessagePart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  parts?: LlmMessagePart[];
  content?: string;
  name?: string;
  toolCallId?: ToolCallId;
  toolCalls?: Array<{ id: ToolCallId; name: string; args: unknown }>;
}

export interface CacheControlHint {
  systemPrefixStable: boolean;
  toolsStable: boolean;
  breakpoints: number[];
  /** docs/PLAN-multi-session-parallel P9：可选 cache key 派生提示。
   *   kernel 端基于 workspaceRoot + 稳定前缀 hash 算出后填入；
   *   provider 透传到 prompt_cache_key。
   *   §Cache-diag / P3：**不含 sessionId** —— 同 workspace + 同前缀时跨会话共享
   *   同一份 provider 侧前缀缓存（新会话第一轮不再必 miss）。 */
  cacheKey?: string;
}

export interface LlmRequestMeta {
  sessionId: SessionId;
  runId: RunId;
  purpose: string;
  attempt: number;
}

export interface LlmRequest {
  role: ModelRole;
  messages: LlmMessage[];
  tools?: LlmToolSchema[];
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  temperature?: number;
  maxOutputTokens?: TokenCount;
  stop?: string[];
  cacheControl?: CacheControlHint;
  signal?: AbortSignal;
  meta: LlmRequestMeta;
}

export interface LlmUsage {
  promptTokens: TokenCount;
  completionTokens: TokenCount;
  cachedPromptTokens: TokenCount;
  costUsd: Usd;
  modelId: string;
  providerId: ProviderId;
  latencyMs: Milliseconds;
  ttftMs: Milliseconds;
  /**
   * §Reasoning-fix：推理模型（DeepSeek-R1 / OpenAI o1 / MiniMax-Reasoner）返回的思维链 token。
   *   是 completionTokens 的**子集**（不另计），用于"推理 vs 回答"成本分析。
   *   普通模型不返回此字段 → 0。
   */
  reasoningTokens?: TokenCount;
}

export type LlmStreamChunk =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | {
      type: 'tool_call_delta';
      index: number;
      id?: ToolCallId;
      name?: string;
      argsJsonFragment?: string;
    }
  | { type: 'usage'; usage: LlmUsage }
  | { type: 'finish'; finishReason: FinishReason; httpStatus?: number; providerMessage?: string };

export interface RoutingPolicy {
  roleAssignments: Record<ModelRole, string>;
  downgradeChain: Record<ModelRole, string[]>;
  rules: Array<{
    when: {
      purposeMatches?: string;
      estimatedInputTokensGt?: TokenCount;
      requiresVision?: boolean;
      budgetPressureGt?: number;
      sessionStage?: 'explore' | 'implement' | 'verify' | 'review';
    };
    apply: { role?: ModelRole; modelId?: string };
    priority: number;
  }>;
}

export interface TokenCounter {
  count(text: string, modelId: string): TokenCount;
  countMessages(msgs: LlmMessage[], modelId: string): TokenCount;
  countTools(tools: LlmToolSchema[], modelId: string): TokenCount;
}
