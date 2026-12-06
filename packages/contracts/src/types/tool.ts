import type { Result } from '../errors/result.ts';
import type { ShanhaiError } from '../errors/shanhai-error.ts';
import type { IsoTimestamp, MemoryId, SessionId, TokenCount, ToolCallId } from './ids.ts';
import type {
  MemoryEntry,
  MemoryExposureView,
  MemoryFeedbackInput,
  MemoryFilter,
  MemoryQuery,
  MemoryScope,
  MemoryUpdate,
  MemoryWriteInput,
  TodoSource,
} from './memory.ts';
import type { PermissionTier } from './permission.ts';
import type { ScheduleServiceHandle } from './schedule.ts';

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

/** 单条调用样例：description 描述场景，outputHint 提示期望结果。 */
export interface ToolExample {
  description: string;
  input: Record<string, unknown>;
  outputHint?: string;
}

/** 单条失败恢复指引：错误码 + 推荐下一步动作。 */
export interface FailureRecoveryHint {
  /** 工具返回的 ShanhaiError.code（ErrorCode 字符串之一） */
  errorCode: string;
  /** 推荐的下一步工具调用或动作（人类语言） */
  nextAction: string;
  /** 推荐调用的工具名（可选，便于模型对照） */
  suggestedTool?: string;
}

/**
 * 工具副作用声明（§11.1 权限判定的事实来源）。
 *
 * 背景：Guard 的执行计划过去靠「猜 args 里的固定键名」推断读写路径，
 *   导致两类问题：
 *     1) 目标路径在执行期才算出（如 create_skill 的 skills 根目录）的工具
 *        解析不到任何路径 → unknownSemantics → 惩罚性升格 execute → 无谓弹窗；
 *     2) 真正越界的写入（如 scope=user 写 ~/.dsh）反而解析不出路径 → 漏报。
 *   让工具自述副作用后，Guard 不再猜测，越界与放行都能给出准确依据。
 *
 * path 支持三种写法（由 planner 求值）：
 *   - 绝对路径 / 相对 workspaceRoot 的路径
 *   - `$home/...`     → 用户主目录（典型是 ~/.dsh/skills 这类用户级配置）
 *   - `$workspace/...`→ 工作区根
 */
export type ToolEffectPath = string;

export type ToolEffect = {
  /** 该副作用是否命中工作区外的敏感位置（home 下的配置目录、外部路径等） */
  scope: 'workspace' | 'home' | 'external';
  /**
   * 生效条件（可选）。缺省 = 总是生效。
   *   多个条件之间是「或」：命中任意一个即生效。
   *   `equals: null` 表示「该参数缺省」——用于表达「不传 scope 默认走项目级」
   *   这类默认值语义，避免 Guard 把工具的默认值当成未知。
   */
  when?: Array<{ key: string; equals: string | null }>;
} & (
  | { kind: 'read'; path: ToolEffectPath }
  | { kind: 'write'; path: ToolEffectPath }
  | { kind: 'delete'; path: ToolEffectPath }
  /** 不触碰文件系统（内存 / 进程内服务），如 todo_write、memory_* */
  | { kind: 'in_process' }
);

/** 工具在语义上冲突的工具名清单——避免模型同时选择重叠的工具。 */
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
  /** 调用样例：渲染到模型上下文帮模型少猜。 */
  examples?: ToolExample[];
  /** 失败恢复指引：按 errorCode 映射 nextAction。 */
  failureRecovery?: FailureRecoveryHint[];
  /** 与本工具在语义上重叠/二选一的工具名（帮助模型避免重复选择）。 */
  conflictsWith?: string[];
  /**
   * 工具运行所需的 ctx.services 字段（硬依赖）。
   *   P1-8：选择阶段按此裁剪目录、执行前 fail-fast；键名必须来自 `ToolServices`，
   *   写成不存在的服务名（如曾经的 'terminals'）会让工具被静默裁掉，故用 keyof 收紧。
   */
  requiredCapabilities?: Array<keyof ToolServices>;
  /**
   * 声明式副作用清单（§11.1）。Guard 据此构建执行计划，替代「猜 args 键名」：
   *   声明了 effects 的工具按声明判定路径与作用域；
   *   未声明的工具回退到 args 键名推断（保持 MCP / plugin 兼容）。
   */
  effects?: ToolEffect[];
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
  /** true = 上下文行（非命中行）；仅在 contextLines > 0 时出现 */
  isContext?: boolean;
}

export interface RipgrepSearchStats {
  /** 完整扫描时的命中行总数（rg --stats 的 matched_lines）；提前截断时为 undefined */
  matchedLines?: number;
  /** 完整扫描时的命中文件数（rg --stats 的 matched_files） */
  matchedFiles?: number;
  /** 是否完整扫描（false = 因 maxResults 提前 kill 子进程） */
  complete: boolean;
}

export interface RipgrepSearchOptions {
  pattern: string;
  paths: string[];
  glob?: string[];
  caseInsensitive?: boolean;
  maxResults?: number;
  cwd?: string;
  fixedStrings?: boolean;
  /** 跳过前 N 条命中（分页）；offset 不消耗 maxResults */
  offset?: number;
  /** 命中行前后附带的上下文行数（rg -C） */
  contextLines?: number;
  /** 单次检索超时（毫秒）；超时 kill 子进程并抛错 */
  timeoutMs?: number;
}

export interface RipgrepSearchResult {
  hits: RipgrepSearchHit[];
  /** 完整扫描时带回真实总数；提前截断时 complete=false */
  stats?: RipgrepSearchStats;
  /** 是否还有下一页（可配 offset 继续取） */
  hasMore: boolean;
}

export interface RipgrepSearchService {
  search(opts: RipgrepSearchOptions): Promise<RipgrepSearchResult>;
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
  /** 'cancelled' 表示这次不做了（保留历史但退出工作集）。 */
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority: 'low' | 'medium' | 'high';
}

/** replaceTodos 的写入选项。 */
export interface TodoReplaceOptions {
  /**
   * true → 连同已完成/已取消项一起清空（full replace）。
   * 缺省 false → 只覆盖 pending / in_progress 工作集，done / cancelled 作为历史保留，
   *   避免「注入视图看不到已完成项 → 模型回写时静默丢历史」（P0-1）。
   */
  pruneCompleted?: boolean;
}

/** 工具侧只读视图：kernel 的 done 统一回映为工具语义的 completed。 */
export interface TodoListItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority: 'low' | 'medium' | 'high';
  /** 计划代际（todo_read 可据此区分当前计划与历史）；缺省 = legacy。 */
  planEpoch?: number;
  source?: TodoSource;
}

/** todo_patch 的单条增量：按 id 改状态，不新增 / 不删除。 */
export interface TodoPatchItemInput {
  id: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
}

/** 开启新计划代际的结果：epoch 为新代际编号，archived 为被归档的旧代际未完成项数。 */
export interface PlanEpochChange {
  epoch: number;
  archived: number;
}

/** 清单进度统计（todo_write / todo_read 输出，也是注入视图的统计行来源）。 */
export interface TodoProgress {
  pending: number;
  in_progress: number;
  /** 工具语义：kernel 的 done */
  completed: number;
  cancelled: number;
}

/** 兼容工具语义（completed）与 kernel 语义（done）的状态集合。 */
export type TodoProgressStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'done';

/**
 * 统计清单进度。
 *   接受只带 status 的结构（`TodoListItem` 与 kernel 的 `TodoItem` 都能直接传入），
 *   避免各层各写一份计数逻辑（orchestrator / 工具 / 注入视图共用一个真源）。
 */
export function tallyTodoProgress(items: readonly { status: TodoProgressStatus }[]): TodoProgress {
  const progress: TodoProgress = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
  for (const it of items) {
    switch (it.status) {
      case 'pending':
        progress.pending += 1;
        break;
      case 'in_progress':
        progress.in_progress += 1;
        break;
      case 'done':
      case 'completed':
        progress.completed += 1;
        break;
      case 'cancelled':
        progress.cancelled += 1;
        break;
    }
  }
  return progress;
}

/** 进度统计的单行文案（注入视图 / 任务条共用，避免文案漂移）。 */
export function formatTodoProgress(progress: TodoProgress): string {
  const text = `进行中 ${progress.in_progress} / 待办 ${progress.pending} / 已完成 ${progress.completed}`;
  return progress.cancelled > 0 ? `${text} / 已取消 ${progress.cancelled}` : text;
}

export interface WorkingMemoryServiceHandle {
  replaceTodos(sessionId: SessionId, items: TodoWriteItemInput[], opts?: TodoReplaceOptions): void;
  listTodos(sessionId: SessionId): TodoListItem[];
  upsertScratchpad(sessionId: SessionId, text: string): void;
  /**
   * 增量更新状态（todo_patch 用）：按 id 改 status，不新建条目。
   *   可选 —— 旧装配 / 测试替身未实现时，todo_patch 显式报服务不可用。
   */
  patchTodos?(sessionId: SessionId, patches: readonly TodoPatchItemInput[]): TodoListItem[];
  /**
   * 新用户消息开启新计划代际：旧代际未完成项归档，不再注入。
   *   可选 —— 未实现时保持旧行为（不切换代际）。
   */
  startNewPlanEpoch?(sessionId: SessionId): PlanEpochChange;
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
  // P3：显式反馈 + 「为什么注入」
  feedback?(
    input: MemoryFeedbackInput,
    sessionId?: SessionId,
  ): Promise<Result<MemoryEntry, ShanhaiError | Error>>;
  why?(id: MemoryId): MemoryExposureView[];
}

// ─── Skills 服务（模型可调用的 skill 工具数据源）──────────────
/** 注入 system prompt 的轻量 skill 目录条目（不含正文）。 */
export interface SkillCatalogEntry {
  name: string;
  displayName: string;
  description: string;
  whenToUse?: string;
  whenNotToUse?: string;
  /** true → 模型不可主动加载（DSH disable-model-invocation） */
  disableModelInvocation?: boolean;
  /** false → 用户不可手动触发（DSH user-invocable: false） */
  userInvocable?: boolean;
}

/** skill 工具 load 返回的完整内容。 */
export interface SkillLoadResult {
  name: string;
  displayName: string;
  description: string;
  instructions: string;
  triggers?: readonly string[];
  allowedTools?: readonly string[];
  whenToUse?: string;
  whenNotToUse?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  /** 技能所在目录（目录式布局；模型可据此 read_file 资源） */
  directory?: string;
  /** 技能目录下的资源文件（相对目录，最多 50 个） */
  resources?: readonly string[];
  source: string;
}

/**
 * Skills 服务窄接口（contracts 层 duck-type）。
 *   runtime（desktop / cli）把 SkillsLoaderRuntime 挂到 ctx.services.skills；
 *   工具侧只依赖此接口，不 import @shanhai/plugins。
 */
export interface SkillServiceHandle {
  list(): readonly SkillCatalogEntry[];
  load(name: string): SkillLoadResult | null;
  /** 可选：把 skill 标记为已激活（slash / skill 工具可触发），返加载结果。 */
  activate?(name: string): SkillLoadResult | null;
  /** 可选：重新扫描磁盘（create_skill 写盘后立即生效）。 */
  reload?(): Promise<readonly unknown[]> | readonly unknown[];
  /** 可选：项目级技能根目录（通常是 <workspace>/.dsh/skills），create_skill 用它落盘。 */
  projectSkillsDir?(): string | null;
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
  // Skills：runtime 装配 SkillsLoaderRuntime 后挂上；未装配时 skill 工具按 §0.4 显式报错。
  skills?: SkillServiceHandle;
  shadowGit: unknown;
  snapshot: unknown;
  // shell / browser / config / metrics 暂留 unknown——备实现尚未落地（M4-12 / M5-08 / ...）；
  //   builtin 工具亦不直接消费。
  shell: unknown;
  browser: unknown;
  config: unknown;
  metrics: unknown;
  // ADR-0094：持久终端会话服务。runtime（kernel bootstrap）实例化 TerminalService
  //   并挂上；terminal_* 六件套直接消费。未注入时工具侧回退到模块级 fallback 实例
  //   （同 TerminalService 类，session 隔离仍在，但生命周期不随 runtime 管理）。
  terminals?: TerminalsServiceHandle;
  // 皮肤系统：SkinRepository 句柄。save_skin / list_skins / delete_skin 工具消费。
  //   未注入时工具按 §0.4 显式报错。
  skin?: SkinServiceHandle;
  // §10.6 v2：定时任务服务句柄。schedule_* 工具消费；未注入时按 §0.4 显式报
  //   service_unavailable（不静默返回空列表）。
  schedule?: ScheduleServiceHandle;
}

/** 皮肤服务句柄（工具侧消费 SkinRepository 的最小接口） */
export interface SkinServiceHandle {
  list(): Array<{
    id: string;
    name: string;
    description: string;
    source: string;
    tokens: Record<string, string>;
  }>;
  get(id: string): { id: string; name: string; tokens: Record<string, string> } | null;
  save(input: {
    id?: string;
    name: string;
    description?: string;
    source?: string;
    tokens: Record<string, string>;
  }): { id: string; name: string; source: string; tokens: Record<string, string> };
  delete(id: string): boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// 持久终端会话（SPEC §9.3.2 + ADR-0094）—— terminal_* 六件套与 desktop 面板共用
// ─────────────────────────────────────────────────────────────────────────────

/** 终端归属：agent = 模型可写 stdin；user = 用户已在面板接管（terminal_send 被拒绝）。 */
export type TerminalOwner = 'agent' | 'user';

/** 后端实现：pty = node-pty/ConPTY（真终端，回显/控制字符/交互程序可用）；
 *  subprocess = child_process 管道 fallback（node-pty 不可用或 SHANHAI_TERMINAL_PTY=0）。 */
export type TerminalBackendKind = 'pty' | 'subprocess';

/** 终端会话视图（terminal_status / terminal_list / 面板共用）。 */
export interface TerminalSessionInfo {
  terminalId: string;
  /** create 时的完整命令行（审计与面板标题用）。 */
  command: string;
  pid: number | null;
  alive: boolean;
  exitCode: number | null;
  owner: TerminalOwner;
  backend: TerminalBackendKind;
  cols: number;
  rows: number;
  /** 清洗后 buffer 总字符数（滚动上限内）。 */
  bufferedChars: number;
  /** 自上次增量读取以来未读的字符数（terminal_read from='increment' 的待读量）。 */
  unreadChars: number;
  createdAt: number;
}

/** 面板订阅的原始输出事件（含 ANSI，xterm.js 直吃；不进模型上下文）。 */
export interface TerminalOutputEvent {
  sessionId: SessionId;
  terminalId: string;
  data: string;
  at: number;
}

/** 面板订阅的状态变化事件（alive/exit/owner 变化后推全量视图）。 */
export interface TerminalStateEvent {
  sessionId: SessionId;
  terminal: TerminalSessionInfo;
}

/**
 * TerminalsServiceHandle —— kernel bootstrap 与 tools-builtin 的 TerminalService
 *   的契约面（duck-type）。工具层 / desktop 面板只依赖此接口。
 *
 * 读写语义（ADR-0094 决策 4）：
 *   - read 默认增量（from='increment'，从 lastReadOffset 起），读后推进 lastReadOffset；
 *   - send 在 owner='user' 时返回 E_USER_CONTROLLED 错误（接管仲裁，防双写）；
 *   - releaseSession 在 session released 时整批回收（RuntimePool onSessionReleased 钩子）；
 *   - releaseRun 在每个 terminal_* 工具入口清场（生命周期 = 单个 run，决策 7 修订）。
 */
export interface TerminalsServiceHandle {
  create(input: {
    sessionId: SessionId;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    cols?: number;
    rows?: number;
    /** 出生 runId（工具层从 ctx.runId 传入；run 级生命周期判定用，缺省 'legacy'）。 */
    runId?: string;
  }): Result<TerminalSessionInfo>;
  send(sessionId: SessionId, terminalId: string, data: string): Result<{ accepted: boolean }>;
  read(
    sessionId: SessionId,
    terminalId: string,
    opts?: { from?: 'increment' | 'start'; skipCharCount?: number; filter?: string },
  ): Result<{ data: string; remainingChars: number }>;
  status(sessionId: SessionId, terminalId: string): Result<TerminalSessionInfo>;
  list(sessionId: SessionId): readonly TerminalSessionInfo[];
  kill(
    sessionId: SessionId,
    terminalId: string,
    signal?: 'SIGTERM' | 'SIGKILL',
  ): Result<{ killed: boolean }>;
  resize(
    sessionId: SessionId,
    terminalId: string,
    cols: number,
    rows: number,
  ): Result<{ resized: boolean }>;
  /** 接管仲裁：owner='user' 期间模型 send 被拒；交还 owner='agent' 恢复。 */
  setOwner(
    sessionId: SessionId,
    terminalId: string,
    owner: TerminalOwner,
  ): Result<TerminalSessionInfo>;
  /** 清洗后 buffer 的尾部快照（面板重挂载时重建 xterm 内容用）。 */
  snapshot(sessionId: SessionId, terminalId: string, maxChars?: number): Result<{ data: string }>;
  onOutput(listener: (e: TerminalOutputEvent) => void): () => void;
  onState(listener: (e: TerminalStateEvent) => void): () => void;
  /** session released 钩子入口：杀掉该 session 全部活终端并清 registry。 */
  releaseSession(sessionId: SessionId): void;
  /**
   * run 级清场（ADR-0094 决策 7 修订 / 2026-11-19）：每个 terminal_* 工具入口调用 ——
   * 把该 session 下「出生 run ≠ 当前 run 且 owner=agent」的终端 kill 并从 registry
   * 删除，owner=user（用户接管中）的保留。效果：新任务第一次碰终端即获得干净世界，
   * 旧任务的终端对模型不可见、不可复用（生命周期 = 单个 run）。
   */
  releaseRun(sessionId: SessionId, currentRunId: string): void;
  backendKind(): TerminalBackendKind;
}

/**
 * 当前 runtime 实际装配了哪些服务（用于工具选择与执行门禁）。
 *   只统计非 null/undefined 的键，避免「EMPTY_SERVICES 里键存在但值为 undefined」
 *   被误判为已装配。
 */
export function availableServiceCapabilities(services: ToolServices): string[] {
  const bag = services as unknown as Record<string, unknown>;
  return Object.keys(bag).filter((k) => bag[k] !== undefined && bag[k] !== null);
}

/**
 * 工具声明了但 runtime 未装配的服务名（`ToolManifest.requiredCapabilities` 为硬依赖）。
 *   空数组 = 可以执行。选择阶段用它裁剪目录，执行前用它 fail-fast（P1-8）。
 */
export function missingRequiredCapabilities(
  required: readonly string[] | undefined,
  services: ToolServices,
): string[] {
  if (!required || required.length === 0) return [];
  const available = new Set(availableServiceCapabilities(services));
  return required.filter((name) => !available.has(name));
}

export interface ToolExecutionContext {
  sessionId: import('./ids.ts').SessionId;
  runId: import('./ids.ts').RunId;
  toolCallId: ToolCallId;
  workspaceRoot: string;
  // memory_* 工具默认 scope：由 runtime / orchestrator 注入（projectKey / userId）。
  //   缺省时工具只能按 sessionId 写入 → longterm/project 召回会 fail-closed 返回空。
  memoryScope?: MemoryScope;
  signal: AbortSignal;
  services: ToolServices;
  emit(event: ToolProgressEventPayload): void;
  requestPermission(detail: unknown): Promise<unknown>;
  logger: unknown;
  budget: { remainingTokens: TokenCount; remainingMs: number };
  startTime: number;
}

/**
 * ADR-0091：工具结果随附媒体（当前仅图片）。
 *   data 为 base64（无 data: 前缀）。MCP isError 错误结果同样可携带
 *   （浏览器失败自截图），因此 Ok / Err 两个分支都有可选 media。
 */
export interface ToolResultMedia {
  mimeType: string;
  data: string;
}

export type Ok<T> = { ok: true; value: T; media?: ToolResultMedia[] };
export type Err<E> = { ok: false; error: E; media?: ToolResultMedia[] };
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

/**
 * 工具语义错误码：与 ShanhaiError.code（ErrorCode）正交，是面向模型的更细分档。
 * 工具返回的 ShanhaiError.details.toolErrorCode 可携带此值，runtime / 模型侧按
 * toolErrorCode 路由恢复指引；fallback 是按 ErrorCode 粗路由（toJSON 已暴露）。
 */
export const TOOL_ERROR_CODES = [
  /** 入参格式/类型/必填缺失；不可恢复（除非修改 input）。 */
  'invalid_input',
  /** 调用方按文件路径 hash 校验失败（read → write 间文件被外部改动）。 */
  'conflict',
  /** 资源/路径/终端不存在；通常是模型拼写错。 */
  'resource_not_found',
  /** 必须先做某前置步骤（read_file 等）。模型可补拉解。 */
  'precondition_failed',
  /** 运行时 service 未装配；不应静默退化。提示模型走替代工具。 */
  'service_unavailable',
  /** 权限被用户拒绝；不可重试。 */
  'permission_denied',
  /** 同步执行超时（run_command 等）。 */
  'timeout',
  /** 工具内部执行失败（OS / 磁盘错误等）。 */
  'execution_failed',
  /** 输出被截断；可放大 limit / maxResults / offset 二次拉。 */
  'output_truncated',
  /** 业务级拒绝（V4A 解析错、命令破坏性指令）。 */
  'rejected',
  /** 2026-11-19：资源上限（如单 run 活跃终端数）；应复用现有资源或清理后重试。 */
  'limit_exceeded',
  /** ADR-0094：终端被用户接管（owner=user）；模型写入被拒。等交还或询问，不要重试。 */
  'user_controlled',
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export function isToolErrorCode(value: unknown): value is ToolErrorCode {
  return typeof value === 'string' && (TOOL_ERROR_CODES as readonly string[]).includes(value);
}

/** 单条结构化错误：code + 人类文案 + 建议下一步。 */
export interface ToolErrorPayload {
  /** 语义错误码（TOOL_ERROR_CODES 之一）；比 ShanhaiError.code 更细。 */
  toolErrorCode: ToolErrorCode;
  /** 人类可读的错误说明。 */
  message: string;
  /** 是否可重试（不改 input / 重试相同调用）。 */
  retryable: boolean;
  /** 推荐的下一步工具调用或动作。 */
  nextAction?: string;
  /** 推荐调用的工具名（便于模型对照）。 */
  suggestedTool?: string;
  /** 结构化上下文（path / hash / occurrences / ...）。 */
  details?: Record<string, unknown>;
}

/** 给 ShanhaiError.details 注入 ToolErrorPayload 的 key。 */
export const TOOL_ERROR_PAYLOAD_KEY = 'toolError' as const;

/** 通用输出元信息：所有 builtin 工具的输出末尾统一带一份。 */
export interface ToolOutputMeta {
  /** 结果是否被截断（与代码层 limit / maxResults / externalize 阈值相关）。 */
  truncated: boolean;
  /** 完整结果外部化的 artifact id（如有）。 */
  artifactId?: string;
  /** 总条目数（hits / entries / lines）；model 可据此决定要不要补拉。 */
  totalItems?: number;
  /** 实际返回条目数。 */
  returnedItems?: number;
  /** 下一段建议动作（人类语言）。 */
  nextAction?: string;
}
