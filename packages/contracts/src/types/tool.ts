import type { IsoTimestamp, TokenCount, ToolCallId } from './ids.ts';
import type { PermissionTier } from './permission.ts';

export type ToolStatus =
  | 'pending'
  | 'awaiting_permission'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'aborted'
  | 'externalized';

export type ToolResultKind = 'inline' | 'externalized';

export type ToolProgressEventPayload =
  | { type: 'log'; level: 'debug' | 'info' | 'warn'; text: string }
  | { type: 'progress'; done: number; total: number | null; label: string }
  | { type: 'partial_output'; text: string }
  | { type: 'file_touched'; path: string; op: 'read' | 'write' | 'delete' };

export interface ToolProgressEvent {
  partialOutput?: string;
  bytes?: number;
  message?: string;
}

export type CostTier = 'low' | 'medium' | 'high';
export type CapabilityRequirement =
  | { kind: 'binary'; name: string; versionRange?: string }
  | { kind: 'feature'; name: string }
  | { kind: 'config'; path: string };

export interface ToolManifest {
  name: string;
  version: string;
  title: string;
  description: string;
  whenToUse: string;
  whenNotToUse?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  permission: PermissionTier;
  tier?: PermissionTier;
  cost: { tier: CostTier; estOutputBytes?: number; typicalDurationMs?: number };
  stages: AgentStage[];
  tags: string[];
  concurrencySafe: boolean;
  externalizesResult: boolean;
  timeoutMs: number;
  retryable: boolean;
  maxRetries: number;
  requires: CapabilityRequirement[];
  readOnlyFallback?: string;
  origin: 'builtin' | 'mcp' | 'plugin' | 'skill';
  cacheable: boolean;
  schemaTokens: TokenCount;
  stageHint?: AgentStage;
  artifactResult?: boolean;
  readOnly?: boolean;
  // 运行时开关（MCP / plugin 热重载时由 registry 强制设为 false 跳过）
  enabled?: boolean;
}

export interface ToolCallRecord {
  id: ToolCallId;
  sessionId: string;
  runId: string;
  name: string;
  args: unknown;
  argsHash: string;
  tier: PermissionTier;
  status: ToolStatus;
  resultKind?: ToolResultKind;
  resultText?: string;
  artifactId?: string;
  isError: boolean;
  durationMs?: number;
  createdAt: IsoTimestamp;
  completedAt?: IsoTimestamp;
}

export interface CompactorOutput {
  summary: string;
  tokens: TokenCount;
  preservedFacts: PreservedFact[];
  droppedMessageIds: string[];
  confidence: number;
}

export interface PreservedFact {
  kind:
    | 'decision'
    | 'file_changed'
    | 'constraint'
    | 'todo'
    | 'error_resolved'
    | 'api_contract'
    | 'user_preference';
  text: string;
  refs: Array<{ filePath?: string; symbol?: string; toolCallId?: ToolCallId }>;
}

export interface CompactInput {
  level: 1 | 2 | 3;
  messages: Array<{
    id: string;
    role: string;
    parts: unknown[];
    createdAt: IsoTimestamp;
  }>;
  existingSummary?: string;
  sessionGoal: string;
  focusHints: string[];
}

export interface ArtifactInput {
  sessionId: string;
  runId: string;
  toolCallId: ToolCallId;
  toolName: string;
  content: string;
  mimeType: 'text/plain' | 'application/json' | 'image/png';
}

export interface ArtifactHandle {
  artifactId: string;
  uri: string;
  totalBytes: number;
  totalLines: number;
  preview: string;
  summary: string;
  digest: { sha256: string };
}

export type AgentStage = 'explore' | 'plan' | 'implement' | 'verify' | 'review' | 'cleanup';

// A-1 / ADR-0022：tools-builtin 的 grepTool 经 ctx.services.retrieval 注入 lexical 检索能力。
//   接口与 WorkingMemoryServiceHandle 同型（最小面而非全量搬运），由 runtime（M1-21）装配时
//   把 @shanhai/retrieval 的 RipgrepAdapter 包成该接口挂上。
//
//   注意：与 retrieval-search.ts 的 RetrievalSearchOptions（三通道融合顶层）刻意区分。
//   本接口只暴露 lexical 通道的 ripgrep 子集，供 grep 工具直接调用；多通道融合由
//   RetrievalService（@shanhai/retrieval）提供，留待 M3-05/M5-05 的 retrieval_search 工具接入。
export interface RipgrepSearchHit {
  file: string;
  line: number;
  column: number;
  text: string;
}

export interface RipgrepSearchOptions {
  pattern: string;
  paths: string[];
  glob?: string[];
  caseInsensitive?: boolean;
  maxResults?: number;
  cwd?: string;
  fixedStrings?: boolean;
}

export interface RipgrepSearchService {
  search(opts: RipgrepSearchOptions): Promise<RipgrepSearchHit[]>;
}

// A-2 / ADR-0023：tools-builtin 的 retrieval_search 工具经 ctx.services.semantic 注入 semantic
//   通道能力。接口与 RipgrepSearchService 同型（最小面而非全量搬运），由 runtime 装配时
//   把 @shanhai/retrieval 的 SemanticChannelSource（包 EmbeddingBackend + VectorBackend）包成
//   该接口挂上；多通道融合（lexical + syntax + semantic 的 RRF）由 RetrievalService
//   （@shanhai/retrieval）提供，留待 M3-05 + M5-05 检索层工具接入；本接口只暴露 semantic
//   单通道子集，供 retrieval_search 工具直接调用。
export interface SemanticSearchHit {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  snippet: string;
  score: number;
}

export interface SemanticSearchOptions {
  query: string;
  topK?: number;
  /** 触发语义通道的最小相似度阈值；缺省不设（向量后端默认 0..1 范围全留） */
  minScore?: number;
}

export interface SemanticSearchService {
  /** 语义通道当前是否启用；§5.6.4 dim mismatch / 后端缺失时 = false */
  readonly enabled: boolean;
  search(opts: SemanticSearchOptions): Promise<SemanticSearchHit[]>;
}

export interface ToolServices {
  guard: unknown;
  artifacts: unknown;
  events: unknown;
  // A-1 / ADR-0022：可选；runtime（M1-21）未装配 RipgrepAdapter 时 grepTool 按 §0.4 显式抛错。
  retrieval?: RipgrepSearchService;
  // A-2 / ADR-0023：可选；runtime 未装配 EmbeddingBackend + VectorBackend 时
  //   retrieval_search 工具按 §0.4 显式抛错。
  semantic?: SemanticSearchService;
  indexer?: unknown;
  memory: unknown;
  // §7.3 工作记忆四组件（Scratchpad / TodoStore / FileTouchSet / OpenQuestions）
  //   中可被工具直接写入的是 Scratchpad 与 TodoStore。
  //   B-02（ADR-0019）接真后挂入；runtime 装配（M1-21/M5-*）负责解析类型。
  working?: unknown;
  shadowGit: unknown;
  snapshot: unknown;
  shell: unknown;
  browser: unknown;
  config: unknown;
  metrics: unknown;
}

export interface ToolExecutionContext {
  sessionId: import('./ids.ts').SessionId;
  runId: import('./ids.ts').RunId;
  toolCallId: ToolCallId;
  workspaceRoot: string;
  signal: AbortSignal;
  services: ToolServices;
  emit(event: ToolProgressEventPayload): void;
  requestPermission(detail: unknown): Promise<unknown>;
  logger: unknown;
  budget: { remainingTokens: TokenCount; remainingMs: number };
  startTime: number;
}

export type Ok<T> = { ok: true; value: T };
export type Err<E> = { ok: false; error: E };
export type ToolResult<T> = Ok<T> | Err<Error>;

export interface Tool<I = unknown, O = unknown> {
  readonly manifest: ToolManifest;
  validate(input: unknown): ToolResult<I>;
  execute(input: I, ctx: ToolExecutionContext): Promise<ToolResult<O>>;
  // 便利方法：测试与部分调用方更喜欢 tool.run(input, ctx) 风格
  // 由 withRun / Proxy 注入默认实现；registry 包装层会确保它存在。
  run?(input: unknown, ctx: ToolExecutionContext): Promise<ToolResult<O>>;
  cancel?(ctx: ToolExecutionContext): Promise<void>;
}

export function runTool<I, O>(
  tool: Tool<I, O>,
  input: unknown,
  ctx: ToolExecutionContext,
): Promise<ToolResult<O>> {
  if (tool.run) return tool.run(input, ctx);
  const v = tool.validate(input);
  if (!v.ok) return Promise.resolve(v as unknown as ToolResult<O>);
  return tool.execute(v.value, ctx);
}
