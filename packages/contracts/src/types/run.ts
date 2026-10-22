import type { IsoTimestamp, TokenCount, Usd } from './ids.ts';
import type { ModelRole } from './model.ts';

export type RunTrigger = 'user' | 'schedule' | 'queue' | 'subagent' | 'resume' | 'hook';
export type RunStatus =
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'budget_exceeded'
  | 'awaiting_user'
  // §Bug5 §timeout-cleanup：5min 内 ask_user 没答；orchestrator.handleAskUserTimeout
  //   触发。语义区别于 'failed'（不是模型报 4xx/5xx，是用户侧超时），也区别于
  //   'interrupted'（不是 user_request 中断）—— renderer 看到 timeout 把 pendingQuestion
  //   缓存里对应项清掉。
  | 'timeout';

export interface RoleUsage {
  tokens: TokenCount;
  costUsd: Usd;
  calls: number;
}

export interface RunUsage {
  promptTokens: TokenCount;
  completionTokens: TokenCount;
  cachedTokens: TokenCount;
  totalTokens: TokenCount;
  costUsd: Usd;
  llmCalls: number;
  toolCalls: number;
  durationMs: number;
  /**
   * §Reasoning-fix：推理模型（DeepSeek-R1 / OpenAI o1 / MiniMax-Reasoner）思维链 token。
   *   completionTokens 的**子集**（不另计），用于"推理 vs 回答"成本分析。
   *   普通模型不返回此字段 → 0。
   */
  reasoningTokens?: TokenCount;
  byRole: Record<ModelRole, RoleUsage>;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  parentRunId: string | null;
  trigger: RunTrigger;
  status: RunStatus;
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp | null;
  usage: RunUsage;
  error: string | null;
}

export const EMPTY_RUN_USAGE: RunUsage = {
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  llmCalls: 0,
  toolCalls: 0,
  durationMs: 0,
  byRole: {
    planner: { tokens: 0, costUsd: 0, calls: 0 },
    executor: { tokens: 0, costUsd: 0, calls: 0 },
    compactor: { tokens: 0, costUsd: 0, calls: 0 },
    classifier: { tokens: 0, costUsd: 0, calls: 0 },
    embedder: { tokens: 0, costUsd: 0, calls: 0 },
    vision: { tokens: 0, costUsd: 0, calls: 0 },
    fallback: { tokens: 0, costUsd: 0, calls: 0 },
  },
};

export type OrchestratorState =
  | 'await_input'
  | 'run_start'
  | 'assemble_context'
  | 'llm_stream'
  | 'tool_execute'
  | 'guard_check'
  | 'await_permission'
  | 'awaiting_user'
  | 'retry_backoff'
  | 'self_heal'
  | 'run_end'
  | 'failed'
  | 'paused';

export interface StartInput {
  sessionId: import('./ids.ts').SessionId;
  workspaceRoot?: string;
  trigger?: RunTrigger;
  initialMessage?: string;
  // 可选历史消息（M1-12 Orchestrator runLoop 续跑 / resume 时携带）
  history?: Array<{
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    toolCalls?: Array<{ id: string; name: string; args: unknown }>;
    /**
     * §M4-18-a — 多模态 parts（图片输入）。
     *   存在时 `content` 仍保留文本部分（用于 transcript 去重 / 标题 / token 估算），
     *   实际发给模型的内容以 parts 为准（provider 序列化成 image_url）。
     */
    parts?: import('./llm.ts').LlmMessagePart[];
  }>;
  // LLM 请求 purpose（M1-12 LlmRequest meta 用；M5 Profile 也消费）
  purpose?: 'execute' | 'plan' | 'compact' | 'classify' | 'embed' | 'vision';
  // v1.84 §B（修 B2 续）：run-end reflect 写入 memory 时使用的 scope 维度。
  //   透传 @os 层由 runtime bootstrap 注入的 projectKey / userId；
  //   缺省时 collectExplicitCandidates 写空 scope 的 memory（fail-closed 召回会过滤掉）。
  //   （与 memory.ts MemoryScope 注释对齐 —— 见 SPEC §7.1 / memory.ts:1564）
  reflectProjectKey?: string;
  reflectUserId?: string;
  // §human-input：resumeHuman() 注入；携带上一轮 run 截至挂起前的 messageLog。
  //   runLoop 看到此字段时跳过 seedMessageLog，直接续跑（§types/human-input.ts）。
  _resumeMessageLog?: ReadonlyArray<import('./llm.ts').LlmMessage>;
}

export interface RunHandle {
  sessionId: import('./ids.ts').SessionId;
  runId: import('./ids.ts').RunId;
  abort(): Promise<void>;
  done: Promise<RunOutcome>;
  rejection?: CapDecision;
}

export type RunOutcome = {
  status: RunStatus | 'rejected' | 'interrupted';
  runId: import('./ids.ts').RunId;
  error?: string;
};

export interface CapDecision {
  allowed: boolean;
  scope: 'daily' | 'monthly';
  usedCostUsd: Usd;
  capCostUsd: Usd | null;
  reason: string;
}
