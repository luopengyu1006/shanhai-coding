import type { Result } from '../errors/result.ts';
import type { ShanhaiError } from '../errors/shanhai-error.ts';
import type { IsoTimestamp, MemoryId, SessionId, TokenCount, ToolCallId } from './ids.ts';
import type {
  MemoryEntry,
  MemoryFilter,
  MemoryQuery,
  MemoryScope,
  MemoryUpdate,
  MemoryWriteInput,
} from './memory.ts';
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

// A-3 / ADR-0024：tools-builtin 的 todoWriteTool / scratchpadWriteTool 经
//   ctx.services.working 注入工作记忆（S scratchpad + T todo）写入能力。
//   接口最小面（仅暴露工具实际调用的两个方法；FileTouchSet / OpenQuestions 由 kernel 内部
//   维护，工具不直接调用）；runtime（M1-21）装配时把 @shanhai/kernel 的 WorkingMemoryService
//   包成该接口挂上。Pre-B-02：todo_write / scratchpad_write 工具侧模块级 Map 占位由 B-02
//   物理删除（ADR-0019），本接口延续同名保证（§0.5 工具面契约不变）。
export interface TodoWriteItemInput {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority: 'low' | 'medium' | 'high';
}

export interface WorkingMemoryServiceHandle {
  replaceTodos(sessionId: SessionId, items: TodoWriteItemInput[]): void;
  upsertScratchpad(sessionId: SessionId, text: string): void;
}

// A-3 / ADR-0024：tools-builtin 的 memory_* 工具集经 ctx.services.memory 注入长期记忆
//   CRUD 能力。最小面（仅暴露 recall / write / list / getById / update / remove / promote /
//   reject / archive / pin + 可选 reflect）；runtime 把 @shanhai/kernel 的 MemoryService
//   包成该接口挂上。MemoryInjectionLike / MemoryWriteResultLike 与 contracts 中的完整
//   MemoryInjection / MemoryWriteResult 兼容（subset 即可被工具消费）。

export interface MemoryInjectionLike {
  entries: MemoryEntry[];
  renderedBlock: string;
  omittedCount: number;
}

export interface MemoryWriteResultLike {
  entry: MemoryEntry;
  action: 'created' | 'updated';
  previousId?: MemoryId;
}

export interface MemoryServiceHandle {
  recall(q: MemoryQuery): Promise<MemoryInjectionLike>;
  write(input: MemoryWriteInput): Promise<Result<MemoryWriteResultLike, ShanhaiError | Error>>;
  // §7.7 渲染 + 命中列表均经 SQLite 异步查；接口统一 async。
  list(filter?: MemoryFilter): Promise<MemoryEntry[]>;
  getById(id: MemoryId): Promise<MemoryEntry | null>;
  update(id: MemoryId, patch: MemoryUpdate): Promise<Result<MemoryEntry, ShanhaiError | Error>>;
  remove(id: MemoryId): Promise<Result<true, ShanhaiError | Error>>;
  promote(id: MemoryId): Promise<Result<MemoryEntry, ShanhaiError | Error>>;
  reject(id: MemoryId): Promise<Result<MemoryEntry, ShanhaiError | Error>>;
  archive(id: MemoryId): Promise<Result<MemoryEntry, ShanhaiError | Error>>;
  pin(id: MemoryId): Promise<Result<MemoryEntry, ShanhaiError | Error>>;
  reflect?(candidates: MemoryWriteInput[], scope: MemoryScope): Promise<MemoryEntry[]>;
}

export interface ToolServices {
  // A-3 / ADR-0024：guard / shadowGit / snapshot 等面已挂上 runtime bootstrap 装配，
  //   当前无 builtin 工具直接消费；保持未知以避免误导（Phase 2 后续卡按需收紧）。
  guard: unknown;
  artifacts: unknown;
  events: unknown;
  // A-1 / ADR-0022：可选；runtime（M1-21）未装配 RipgrepAdapter 时 grepTool 按 §0.4 显式抛错。
  retrieval?: RipgrepSearchService;
  // A-2 / ADR-0023：可选；runtime 未装配 EmbeddingBackend + VectorBackend 时
  //   retrieval_search 工具按 §0.4 显式抛错。
  semantic?: SemanticSearchService;
  indexer?: unknown;
  // A-3 / ADR-0024：可选。memory_* 工具集直接消费 MemoryServiceHandle（recall / write / list / CRUD），
  //   runtime 把 @shanhai/kernel 的 MemoryService 包成该接口挂上；未注入时工具按 §0.4 显式抛错
  //   （与 grepTool / retrieval_searchTool / todoWriteTool 同型）。
  memory?: MemoryServiceHandle;
  // A-3 / ADR-0024：具名收紧。todo_write / scratchpad_write 工具经 WorkingMemoryServiceHandle
  //   写入（S scratchpad + T todo）；runtime 把 @shanhai/kernel 的 WorkingMemoryService 包成该接口挂上。
  //   缺失时工具按 §0.4 显式抛错（与 A-2 接真后的「working 注入」语义一致）。
  working?: WorkingMemoryServiceHandle;
  shadowGit: unknown;
  snapshot: unknown;
  // shell / browser / config / metrics 暂留 unknown——备实现尚未落地（M4-12 / M5-08 / ...）；
  //   builtin 工具亦不直接消费。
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
