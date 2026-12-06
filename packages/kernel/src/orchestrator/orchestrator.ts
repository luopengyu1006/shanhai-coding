import type {
  AgentEvent,
  AgentStage,
  ArtifactId,
  CacheControlHint,
  FinishReason,
  HumanInputBridge,
  HumanInputRequestId,
  IsoTimestamp,
  LlmMessage,
  LlmMessagePart,
  LlmRequest,
  LlmStreamChunk,
  MemoryEntry,
  MemoryLayer,
  Message,
  MessageId,
  ModelRole,
  OrchestratorState,
  PreservedFact,
  ProjectKeyId,
  ReflectContext,
  RoleUsage,
  RunHandle,
  RunId,
  RunOutcome,
  RunStatus,
  RunUsage,
  Session,
  SessionId,
  SnapshotPort,
  StartInput,
  TokenCount,
  Tool,
  ToolCallId,
  ToolResultContent,
  ToolResultMedia,
  Tracer,
} from '@shanhai/contracts';
import {
  appendToolArgsFragment,
  canonicalStringify,
  EMPTY_RUN_USAGE,
  estimateCharsToTokens,
  extractCompleteJsonObject,
  type LoopGuardObservation,
  type MemoryScope,
  newMessageId,
  newRunId,
  newToolCallId,
  parseResourceBlocks,
  parseToolArgsText,
  ShanhaiError,
  stripInlineThinking,
  type ToolExecutionContext,
  type ToolServices,
  tallyTodoProgress,
} from '@shanhai/contracts';
import { deriveProjectKeyId } from '@shanhai/contracts/utils/project-key';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import type { EventStore, UsageRepositoryHandle } from '@shanhai/storage';
import { BudgetGovernor } from '../context/budget-governor.ts';
import {
  type CompactionHooks,
  compactContext,
  countLlmMessagesTokens,
  historyBudgetFor,
} from '../context/context-compactor.ts';
import type { CapDecision, GlobalCostCap } from './../cost/global-cost-cap.ts';
import type { WorkingMemoryService } from '../memory/working-memory.ts';
import { backfillPreservedFacts } from '../memory/working-memory-injector.ts';
import { PromptBuilder, type PromptBuildInput } from './../prompt/prompt-builder.ts';
// §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：activeSkill 数据源
//   §3.2 DI：kernel 不依赖 plugins；duck-type SkillClassifierLike 由 desktop 注入
//   SkillsLoaderRuntime 实例；未注入时 L1.6 路径不跑（与 overflowHealer 同型）
import { classifyAndActivate, type LoadedSkillView } from './../prompt/skill-classifier.ts';
import { buildUserChoiceMessage } from './../services/session-history.ts';
import type { SnapshotTimingScheduler } from '../tools/snapshot-timing.ts';
import type { ToolPipeline } from '../tools/tool-pipeline.ts';
// §Cache-diag / P4：缓存前缀诊断插桩 —— 定位「那一轮到底哪一段变了」。
import {
  type CacheDiagSnapshot,
  captureCacheDiag,
  diffCacheDiag,
  emitCacheDiag,
  isCacheDiagEnabled,
} from './cache-diag.ts';
import type { LoopGuard } from './loop-guard.ts';
import {
  appendHistoryUserMessage,
  type PromptTranscriptPort,
  sanitizeTranscriptMessages,
  stripInlineThinkingFromMessages,
  stripToolImagePartsForPersistence,
  trimTranscriptForPersistence,
} from './prompt-transcript.ts';
import type { StageDetector } from './stage-detector.ts';
import {
  LlmStreamStalledError,
  resolveStreamWatchdogTimeouts,
  withStreamWatchdog,
} from './stream-watchdog.ts';

// A-1 / ADR-0022：tools 装配面（ctx.services）的兜底；未注入时关键 service 字段为 undefined，
//   触发工具按 §0.4 显式抛错（参考 B-02 todo_write 无 service 必抛）。
// A-3 / ADR-0024：`memory` / `retrieval` / `semantic` / `working` 改为可选；EMPTY_SERVICES 不预设它们（让工具以
//   `ctx.services.memory === undefined` 自行判断并抛 ToolNotFoundError）。
const EMPTY_SERVICES: ToolServices = {
  guard: undefined,
  artifacts: undefined,
  events: undefined,
  indexer: undefined,
  shadowGit: undefined,
  snapshot: undefined,
  shell: undefined,
  browser: undefined,
  config: undefined,
  metrics: undefined,
};

// J-1 / ADR-0033 · L0.1：assembleContext 契约（runtime 在 L0.4 注入 bootstrap 闭包；
//   未注入时 Orchestrator 走 buildDefaultPromptInput 兜底，确保测试与最小启动可用）
//
// J-2 / ADR-0033 · L2.1：第三个可选参数 messageLog 携带「跨轮累积的 LlmMessage」；
//   第二轮起 runtime 可基于 messageLog 重灌入 PromptBuildInput.history，让 LLM
//   能看到前轮 assistant(tool_calls) + role:'tool' 消息。多轮回灌是 L2.1 / L2.2
//   不变量。runtime 不实现该参数时退回 input.history（向后兼容）。
export type AssembleContextFn = (
  input: StartInput,
  session: Session,
  opts?: {
    messageLog?: ReadonlyArray<LlmMessage>;
    // P0：曝光日志需要 runId；runtime 未消费该参数时保持向后兼容（可选）
    runId?: import('@shanhai/contracts').RunId;
  },
) => PromptBuildInput | Promise<PromptBuildInput>;

// J-3 / ADR-0033 §2 L3.1 / L3.2：上下文溢出默认值。
//   windowTokens 120000 与 gpt-4o 128k 窗口对齐；keepRecentTurns=8
//   与 TruncationPolicy hybrid 默认 softTurns 一致。实际压缩阈值由
//   context-compactor 用 allocateContextBudget 从窗口扣除固定开销后计算。
const DEFAULT_WINDOW_TOKENS = 120000;
const DEFAULT_KEEP_RECENT_TURNS = 8;
const DEFAULT_MAX_TURNS = 200;
// §2A：连续压缩惩罚（compactionStreak）只应反映「短期内反复压缩」。
//   连续这么多轮都没再触发压缩 → 上下文已稳定，清零惩罚，让下一次压缩
//   回到较温和的首次目标（50%），而不是一直按 45% 的重复目标压。
const COMPACTION_STREAK_RESET_TURNS = 8;

// §empty-guard §human-input-ordering：ask_user 挂起时写入 messageLog 的占位 tool 结果。
//   resumeHuman 会用真实 answers 原地替换它。它同时保证同轮多个 tool_call 的结果
//   仍按 tool_calls 声明顺序排列（旧实现在 resume 时追加到末尾 → 顺序错乱）。
const ASK_USER_SUSPENDED_PLACEHOLDER = '{"suspended":true}';

// §empty-guard：单轮「全空响应」（无正文 / 无推理 / 无 tool_call）的重试次数。
//   设 1 次即可覆盖上游瞬时故障；再空则按失败收尾，避免无上限重试烧钱。
const MAX_EMPTY_RESPONSE_RETRIES = 1;

export interface RunLimits {
  maxTurns?: number;
  maxTokensPerRun?: number | null;
  maxCostUsdPerRun?: number | null;
  maxToolCallsPerRun?: number | null;
  maxWallClockMsPerRun?: number | null;
  onExceed?: 'warn' | 'downgrade_model' | 'compact' | 'pause' | 'abort';
}

interface ResolvedRunLimits {
  maxTurns: number;
  maxTokensPerRun: number | null;
  maxCostUsdPerRun: number | null;
  maxToolCallsPerRun: number | null;
  maxWallClockMsPerRun: number | null;
  onExceed: NonNullable<RunLimits['onExceed']>;
}

type RunContext = {
  sessionId: SessionId;
  runId: RunId;
  messageLog: LlmMessage[];
  // P0：memory_* 工具 / 归因使用的默认 scope（projectKey + userId）
  memoryScope: MemoryScope;
  overflowRetryCount: number;
  terminal: RunStatus | null;
  remainingBudget: { remainingTokens: number; remainingMs: number };
  windowTokens: number;
  fixedContextTokens: number;
  forceCompact: boolean;
  lastBudgetAction: string | null;
  /** §2A 迟滞：本 run 内已发生的上下文压缩次数（>0 → 本次属于连续压缩）。 */
  compactionStreak: number;
  /** §2A 迟滞：上次压缩发生在第几轮；未压过为 null。 */
  lastCompactTurn: number | null;
};

type RunLimitBreach = {
  reason: string;
};

/**
 * ADR-0091 §14.4（修复编排 v1）：vision 修复诊断端口。
 *   - 触发：工具失败且结果携带截图（kind:'image'）；
 *   - 实现（bootstrap）：providers.chat({role:'vision'}) + 每任务键 ≤2 次计数；
 *   - 返回 null = 不诊断（超限 / vision 调用失败 / 未装配），调用方保持仅标记文本。
 */
export interface VisionRepairPort {
  diagnose(input: {
    toolName: string;
    args: unknown;
    errorCode?: string;
    errorText: string;
    images: ToolResultMedia[];
    /** 供 vision 调用 meta 透传（遥测 / 用量归属）；可选。 */
    sessionId?: SessionId;
    runId?: RunId;
  }): Promise<string | null>;
}

export interface OrchestratorDeps {
  eventStore: EventStore;
  /**
   * 工具源（2026-11-17 修订）：结构化最小面 get + values，且必须是**活视图**。
   *   背景：bootstrapRuntime 曾用 `new Map(toolRegistry.all().map(...))` 传快照拷贝 ——
   *   MCP 工具在 bootstrap 之后才 attachToRegistry → 执行期 deps.tools.get() 永远
   *   查不到；而请求侧 toolSchemas 走活注册表 select() 却包含它们 → 模型按目录调用
   *   → E_TOOL_NOT_FOUND → tool_calls 无配对结果 → MiniMax 400 (2013)，整 run 失败
   *   （真实会话实测：mcp__browser__browser_status / browser_guide）。
   *   Map<string, Tool> 天然满足该结构（单测继续用 Map）；bootstrap 传注册表适配器。
   */
  tools: { get(name: string): Tool | undefined; values(): Iterable<Tool> };
  pipeline: ToolPipeline;
  snapshot: SnapshotPort;
  // M5-02：可选快照时机调度器；未提供则不触发 snapshot capture
  snapshotTiming?: SnapshotTimingScheduler;
  // M5-19：可选全局日 / 月费用上限熔断；未提供则不检查
  usageRepo?: UsageRepositoryHandle;
  costCap?: GlobalCostCap;
  // §19 M5-17 / ADR-0051：可选 trace 注入；未提供则不埋 span
  tracer?: Tracer;
  // M3-12：可选 run-end reflect 流程；未注入则不触发
  memory?: {
    reflect(ctx: ReflectContext): Promise<MemoryEntry[]>;
    list(filter: { layer?: MemoryLayer[]; status?: string[] }): MemoryEntry[];
    // P3：价值闭环（缺省 = 不做归因，保持旧行为）
    recordRunOutcome?(input: {
      runId: RunId;
      sessionId: SessionId;
      success: boolean;
    }): void | Promise<void>;
    attributeUserMessage?(input: {
      sessionId: SessionId;
      currentRunId?: RunId;
      text: string;
      // P4：同一偏好重复提出时用于找相似记忆
      scope?: MemoryScope;
    }): void | Promise<void>;
  };
  // A-1 / ADR-0022：tools 装配层（ctx.services）依赖；未注入则 tools 看到空 services（仅
  //   service.working=undefined / service.retrieval=undefined 等）；
  //   runtime（M1-21）应保证检索/记忆/守卫等关键面已挂上。
  services?: ToolServices;
  // J-1 / ADR-0033 · L0.1：assembleContext 闭包（runtime 在 L0.4 注入）；
  //   未注入时 Orchestrator 走 buildDefaultPromptInput 兜底。
  assembleContext?: AssembleContextFn;
  // J-1 / ADR-0033 · L0.2：PromptBuilder 实例（默认 new PromptBuilder()）；
  //   测试可注入 mock promptBuilder 截获 PromptBuildInput。
  promptBuilder?: PromptBuilder;
  // J-1 / ADR-0033 · L1.4：StageDetector + LoopGuard（可选；未注入时 stage='explore' + nudges=[]）
  stageDetector?: StageDetector;
  loopGuard?: LoopGuard;
  // §19 M5-?：工具调用 logger —— 失败时记录到 <dataDir>/tool-calls.log 用于事后调试。
  //   不注入则不记。runtime 在 bootstrap-runtime.ts 里挂上 @shanhai/telemetry 的 Logger。
  toolCallLogger?: {
    warn(msg: string, meta?: Record<string, unknown>): void;
  };
  // §19 M5-?：tool-recovery —— 在工具 pipeline 失败时自动补救（如 precondition_failed
  //   → 自动调 read_file 把当前内容附在错误文本后）。未注入时不做事。
  recovery?: 'auto';
  /**
   * ADR-0091：图片工具结果附件门控（默认 false = 关闭）。
   *   开启：tool_result 消息携带 parts（text + image），下一轮 LLM 直接看图；
   *   关闭：不产生 parts，但 text 里的 `[screenshot <path>]` 标记保留（显式降级）。
   *   runtime 从 env / 设置注入（SHANHAI_TOOL_IMAGES=1）；模型 vision 能力由用户自查。
   */
  attachToolImages?: () => boolean;
  /**
   * ADR-0091 §14.4：vision 修复诊断端口 —— 失败 + 截图时的一次独立 vision 调用。
   *   由 bootstrap 用 providers.chat({role:'vision'}) 构造实现（含每任务 ≤2 次计数）；
   *   未注入时跳过（仅标记文本，不静默假实现）。
   */
  visionRepair?: VisionRepairPort;
  // J-3 / ADR-0033 · L3.1 / L3.2：上下文溢出保护。
  //   - windowTokens：LLM 上下文窗口（tokens），可为常量或按 session 现取（模型切换后
  //     下一次 run 生效）；未注入/非法时默认 120000（与 gpt-4o 对齐）
  //   - keepRecentTurns：压缩时保留最近 N 轮；默认 8（每轮 2 条消息）
  //   - contextCompaction：工具结果外化 / L1 摘要 hook；未注入时用确定性摘要
  //   触发后 emit 'context.compacted' 事件（与 §6.6 同语义）。
  windowTokens?: number | ((sessionId: SessionId) => number | undefined);
  keepRecentTurns?: number;
  contextCompaction?: CompactionHooks;
  // §7.3 / M3-08：压缩后把 PreservedFact 回填到工作记忆（未注入时跳过，行为不变）。
  //   只回填「摘要 hook 明确产出」的事实；hook 未产出时保持工作记忆原状。
  workingMemory?: WorkingMemoryService;
  // [PROGRESS §82] / ADR-0064 / §34.4.1 L3.3：可选 OverflowHealer 注入；
  //   disabled=true 完全跳过 heal 路径（§0.1 硬规则 9 守门 + 沙箱模式下不可用）。
  overflowHealer?: { disabled?: boolean; maxRetries?: number };
  runLimits?: RunLimits;
  // [PROGRESS §86] / ADR-0068 / §34.4.1 L1.6（v1.76）：可选 activeSkill
  //   classifier 注入；未注入时 L1.6 写入路径不跑（与 overflowHealer 同型
  //   「可选 + §0.1 hard rule 10 不阻塞」）。
  //   §3.2 分层：duck-type SkillClassifierLike；runtime（M4-10）注入
  //   SkillsLoaderRuntime 实例（desktop 端）；CLI headless 路径不跑。
  activeSkillClassifier?: {
    matchTrigger(query: string, threshold?: number): Array<{ name: string; score: number }>;
    activate(name: string): LoadedSkillView | null;
  };
  // §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：可选 SessionRepository 注入
  //   用于 L1.6 写入 session.activeSkill（run 收尾前 setActiveSkill）。
  //   duck-type 避免 kernel 强依赖 storage 包。
  sessionRepo?: {
    setActiveSkill(id: SessionId, name: string | null): void;
    // ADR-0085 / P2-3：run 收尾时回写 session.totals_json（累加本 run 的 usage）
    //   同时用于解析会话绑定的 workspaceRoot（resume / 未显式传 root 的 start）。
    getById(id: SessionId): {
      totals: import('@shanhai/contracts').Session['totals'];
      workspaceRoot?: string;
      budget?: import('@shanhai/contracts').Session['budget'];
    } | null;
    updateTotals(id: SessionId, totals: import('@shanhai/contracts').Session['totals']): void;
  };
  chat(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
  now: () => IsoTimestamp;
  stateOf(sessionId: SessionId): Promise<OrchestratorState>;
  publish(event: AgentEvent): void;
  // §gate-compaction-fix：上下文压缩成功后的回调。
  //   压缩会把工具结果从上下文里删掉，read-tracker 里「已读过该区间」的结论随之失效；
  //   不清掉的话 precondition-gate 会拦住必要重读，形成「拿不到内容又不能重读」的死锁。
  //   未注入时不做事（kernel 不依赖 tools-builtin）。
  onContextCompacted?: (sessionId: SessionId) => void;
  // ADR-0085 / P1-4：precondition-gate duck-type。
  //   check() 返回 { allowed: true } | { allowed: false, hint: string }
  //   未注入时跳过 gate 路径（默认行为不变）。
  preconditionGate?: {
    check(input: {
      sessionId: SessionId;
      runId: RunId;
      toolName: string;
      args: unknown;
      /** 相对路径要按它解析成绝对路径再查 read-tracker */
      workspaceRoot: string;
    }): { allowed: true } | { allowed: false; hint: string };
  };
  // §human-input：人类输入桥。注入后 ask_user 调 ctx.requestPermission 时会真正阻塞
  //   等待 UI 提交答案（见 executeToolCall → ctx.requestPermission 转发）；未注入时
  //   按旧行为立即返回 allow（向后兼容）。
  humanInput?: HumanInputBridge;
  // §human-input：resume 存储。注入后挂起 run 能把 messageLog 持久化；resumeHuman()
  //   从中取出拼进新一轮 run 的 StartInput._resumeMessageLog。
  humanInputResumeStore?: import('@shanhai/contracts').HumanInputResumeStore;
  // 方案 A：跨轮 prompt transcript。注入后每个 run 结束覆盖写完整 LlmMessage[]，
  //   下一个用户轮直接续在它后面，避免 text-only history 丢 tool 消息。
  //   未注入时退回 seedMessageLog(input.history)（旧行为）。
  promptTranscript?: PromptTranscriptPort;
  // §human-input §cross-restart-recovery：resumeHuman 提交答案成功后调，持久化
  //   「用户选项」message（role=user_choice）到 EventStore —— renderer 重启 /
  //   切 session 时能通过 history.load 拉到并在主对话气泡里回显「我选了 pnpm」。
  //   duck-type appendUserChoice（实现见 kernel/services/session-history.ts 的
  //   SessionHistoryService.appendUserChoice）。不注入时跳过（不影响生产路径）。
  appendUserChoice?: (input: {
    sessionId: import('@shanhai/contracts').SessionId;
    questions: readonly import('@shanhai/contracts').HumanInputQuestion[];
    answers: Readonly<Record<string, string>>;
    /** 「其他（自行输入）」自由文本（key = 问题下标） */
    custom?: Readonly<Record<string, string>>;
    runId: import('@shanhai/contracts').RunId;
    /**
     * §dedupe：与 live 事件 `user.choice.recorded` 共享的 message id。
     *   不传 → 实现自行生成（旧行为）。传了以后 renderer 的 live 卡片与
     *   history.load 回放的卡片 id 完全一致，天然按 id 去重。
     */
    messageId?: import('@shanhai/contracts').MessageId;
    /** 落库 message.createdAt（与 emit 的 at 保持一致；不传则实现自取）。 */
    at?: import('@shanhai/contracts').IsoTimestamp;
  }) => number | void;
  /**
   * 方案 B：ask_user 挂起时回调（runtime 接线到 TurnCheckpointService.recordAskAnchor）。
   *   * 在 emit question.asked **之前** await —— 保证用户看到卡片时回退点已可用；
   *   * 捕获「提问那一刻」的文件树 + messageLog，回退后可重新发问；
   *   * 失败不阻塞挂起（§0.1 hard rule 10）；未注入时跳过（旧行为）。
   */
  onAskUserSuspended?: (input: {
    sessionId: SessionId;
    runId: RunId;
    workspaceRoot: string;
    requestId: HumanInputRequestId;
    toolCallId: ToolCallId;
    llmToolCallId: string;
    questions: readonly import('@shanhai/contracts').HumanInputQuestion[];
    messageLog: readonly LlmMessage[];
    /** 挂起时刻 events.lastSeq（question.asked 不落库，只能此刻取） */
    seqAtSuspend: number;
  }) => Promise<void> | void;
  /**
   * P2 steer：插话消息真正注入 run 时，把它作为一条正式 user message 落 EventStore，
   *   保证重启 / 切会话后的历史回放也能看到。不注入时只进 prompt transcript。
   *   2026-11-18：images 非空 = 插话带图（「让 Agent 看这一屏」），落库时要带上
   *   image parts（历史回放才能显示缩略图）。
   */
  appendUserMessage?: (input: {
    sessionId: import('@shanhai/contracts').SessionId;
    runId: import('@shanhai/contracts').RunId;
    text: string;
    images?: readonly SteerImage[];
  }) => void;
}

/**
 * 解析本次 run 实际使用的工作区根。
 *   1) start() 显式传入的 workspaceRoot 优先；
 *   2) resume / resumeHuman 等不重复传 root 的路径，回退到 session 绑定的目录；
 *   3) 都没有才返回 ''（由 Guard 使用 runtime 默认根）。
 * 这样多会话并行时，工具 ctx / Guard 越界判定始终跟随各自的 session。
 */
export function resolveWorkspaceRoot(
  input: { sessionId: SessionId; workspaceRoot?: string },
  sessionRepo?: { getById(id: SessionId): { workspaceRoot?: string } | null },
): string {
  if (input.workspaceRoot !== undefined && input.workspaceRoot.length > 0) {
    return input.workspaceRoot;
  }
  try {
    return sessionRepo?.getById(input.sessionId)?.workspaceRoot ?? '';
  } catch {
    return '';
  }
}

/**
 * P2 steer：把同一批插话合并成一条 prompt 消息。
 *   - 多条 → 编号列表：避免连续 user 消息被模型当成「多个并行指令」
 *   - 加一行轻量标注：明确这是对当前任务的修订，而不是新需求
 *   - 只影响 prompt（messageLog）；落库 / UI 仍保留用户逐条输入
 */
export function buildSteerPromptContent(texts: readonly string[]): string {
  const body =
    texts.length === 1 ? (texts[0] ?? '') : texts.map((t, i) => `${i + 1}. ${t}`).join('\n');
  return `[运行中插话 · 对当前任务的补充或修正，请以最新指令为准]\n${body}`;
}

/** 插话携带的图片（base64，不含 data: 前缀）；source 影响 message 落库标注。 */
export interface SteerImage {
  mimeType: string;
  data: string;
  source?: import('@shanhai/contracts').ImageSource;
}

/** 一条插话：文本（可空但有图）+ 可选图片附件。2026-11-18「让 Agent 看这一屏」。 */
export interface SteerEntry {
  text: string;
  images?: readonly SteerImage[];
}

/** entry 是否带图片（决定注入与落库走哪条路径）。 */
function steerHasImages(entry: SteerEntry): boolean {
  return (entry.images?.length ?? 0) > 0;
}

/**
 * P2 steer：把插话并入 messageLog。
 *   - 纯文本批量 → 末尾是纯文本 user 时直接拼接（避免连续 user；改动只在最尾部，
 *     已发送过的前缀不受影响，缓存仍然命中），否则新起一条 user 消息
 *   - 带图片的 entry → 单独推送一条带 parts 的 user 消息（多模态语义：
 *     content 是文本 + parts 是 [text, image...]；图片不能并入拼接逻辑）
 */
export function appendSteerToMessageLog(
  messageLog: LlmMessage[],
  entries: readonly SteerEntry[],
): void {
  const plain = entries.filter((e) => !steerHasImages(e));
  if (plain.length > 0) {
    const content = buildSteerPromptContent(plain.map((e) => e.text));
    const last = messageLog[messageLog.length - 1];
    if (last && last.role === 'user' && typeof last.content === 'string') {
      last.content = `${last.content}\n\n${content}`;
    } else {
      messageLog.push({ role: 'user', content });
    }
  }
  for (const entry of entries) {
    if (!steerHasImages(entry)) continue;
    const content = buildSteerPromptContent([entry.text]);
    const parts: LlmMessagePart[] = [
      { type: 'text', text: content },
      ...(entry.images ?? []).map((img) => ({
        type: 'image' as const,
        mimeType: img.mimeType,
        data: img.data,
      })),
    ];
    messageLog.push({ role: 'user', content, parts });
  }
}

export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly promptBuilder: PromptBuilder;
  private readonly states = new Map<SessionId, OrchestratorState>();
  private readonly aborts = new Map<RunId, AbortController>();
  /**
   * 单会话串行化（P0）：同一 session 同时只允许一个 active run。
   *   - start() 入口检查；已有 active run → 抛 E_SESSION_BUSY（IPC 侧会转成 E_CONFLICT）
   *   - runLoop 收尾 cleanupRun() 清理
   *   这是最后一道防线：即使 renderer 绕过输入框（模型救援 replay / 竞态窗口），
   *   也不会在同会话里并发起两个 run。
   */
  private readonly activeRunBySession = new Map<SessionId, RunId>();
  /**
   * P2 插话队列（steer）：runId → 待注入的用户消息（FIFO）。
   *   - steer() 只写入，不打断当前 run
   *   - runLoop 在「每次 LLM 调用前」取出全部并 append 到 messageLog
   *   - run 收尾仍有剩余 → 移入 undeliveredSteers，由 IPC 层回收成新的排队消息
   *   - 2026-11-18：entry 可带图片（「让 Agent 看这一屏」）——注入时走多模态 parts
   */
  private readonly steers = new Map<RunId, SteerEntry[]>();
  private readonly undeliveredSteers = new Map<RunId, SteerEntry[]>();
  // docs/PLAN-multi-session-parallel P8：handler 可选收 seq 第二参数（向后兼容）。
  private readonly handlers = new Map<SessionId, Set<(e: AgentEvent, seq?: number) => void>>();
  private readonly runCtxs = new Map<RunId, RunContext>();
  // §human-input：run 挂起点；executeTools 检测到 ask_user 挂起时填这个，runLoop 据此走
  //   收尾分支（不写 run.completed；改 awaiting_user 状态）。
  //
  // §Bug1 §multi-session：原版用单一 `pendingHumanInput` 字段，SingleInstancePool
  //   下多 session 并发 ask_user 时第二个 set 会覆盖第一个 → 第一个 session 的
  //   resumeHuman 拿不到 payload，messageLog invariant 报错。这里改成
  //   per-sessionId + runId 双键 Map：
  //     - ask_user A 挂起时 set(sessionId_A, runId_A, record_A)
  //     - ask_user B 同时挂起时 set(sessionId_B, runId_B, record_B) 不干扰 A
  //     - runLoop 收尾时按本 sessionId/runId 查自己的 record
  //     - resumeHuman / cancel / abort / timeout 均按 sessionId+runId 删除
  private readonly pendingHumanInputs = new Map<
    RunId,
    {
      requestId: HumanInputRequestId;
      /** kernel 内部追踪用 id（tool.call.requested 事件 / bridge 端追踪都基于这个）。 */
      toolCallId: ToolCallId;
      /** LLM 给的 tool_call.id（assistant 消息 tool_calls[i].id 用的也是它）。
       *   resumeHuman() push role:'tool' 时必须用此 id，否则会触发 assertInvariantBeforePush
       *   "toolCallId does not match any preceding assistant(tool_calls).id"。
       *   二者差异：toolCallId = newToolCallId()（UUID 内部追踪），
       *   llmToolCallId = LLM 回的 call_xxx（assistant.tool_calls[i].id）。 */
      llmToolCallId: string;
      sessionId: SessionId;
      runId: RunId;
      messageLogRef: LlmMessage[];
      questions: import('@shanhai/contracts').HumanInputQuestion[];
    }
  >();

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    // J-1 / ADR-0033 · L0.2：默认 new PromptBuilder()，runtime 在 L0.4 注入装配数据
    this.promptBuilder = deps.promptBuilder ?? new PromptBuilder();
  }

  async start(input: StartInput): Promise<RunHandle> {
    // P0：同会话串行化保护。已存在 active run → 拒绝启动第二个。
    const activeRunId = this.activeRunBySession.get(input.sessionId);
    if (activeRunId) {
      throw new Error(
        `E_SESSION_BUSY: session ${input.sessionId} already has active run ${activeRunId}`,
      );
    }
    // M5-19：先检查全局费用上限；超限则拒收并发 cost.cap.exceeded 事件
    const capDecision = await this.checkCostCap(input.sessionId);
    if (capDecision && !capDecision.allowed) {
      const at = this.deps.now();
      const capEvent = {
        type: 'cost.cap.exceeded' as const,
        scope: capDecision.scope ?? 'daily',
        usedCostUsd: capDecision.usedCostUsd,
        capCostUsd: capDecision.capCostUsd ?? (0 as never),
        sessionId: input.sessionId,
        reason: capDecision.reason,
        at,
      };
      await this.appendEventAndEmit(input.sessionId, capEvent, {
        kind: 'cost.cap.exceeded',
        scope: capEvent.scope,
        usedCostUsd: capEvent.usedCostUsd,
        capCostUsd: capEvent.capCostUsd,
        sessionId: capEvent.sessionId,
        reason: capEvent.reason,
        runId: '' as RunId,
      });
      this.states.set(input.sessionId, 'await_input');
      // 拒绝：不分配 runId / abort controller
      return {
        sessionId: input.sessionId,
        runId: '' as RunId,
        abort: async () => undefined,
        done: Promise.resolve({ status: 'rejected' as never, runId: '' as RunId }),
        rejection: capDecision,
      } as RunHandle;
    }
    const runId = newRunId();
    const ac = new AbortController();
    this.aborts.set(runId, ac);
    this.activeRunBySession.set(input.sessionId, runId);
    this.states.set(input.sessionId, 'run_start');
    // §Live-run-started：run.started 必须**既落库又实时 emit**。
    //   修前只 appendEvent（落库）→ 实时事件流里没有 run.started → renderer
    //   的 runsBySession 拿不到该 run（status 停在非 running）→ 侧栏「正在运行」
    //   徽标不亮、中栏在首个 token 到达前不出现 run 气泡。
    //   落库的那份仍会被历史回放投影（所以「点侧栏能看见」而「实时看不见」）。
    //   appendEventAndEmit 保证 seq 与 emit 同步（单入口）。
    const startedAt = this.deps.now();
    await this.appendEventAndEmit(
      input.sessionId,
      {
        type: 'run.started',
        runId,
        sessionId: input.sessionId,
        trigger: input.trigger ?? 'user',
        at: startedAt,
      },
      { kind: 'run.started', runId, at: startedAt },
    );
    // 方案 B：新用户消息开启新的计划代际 —— 旧代际未完成项归档，不再注入 / 展示。
    //   resume（ask_user 回来）/ schedule / subagent 继续同一计划，不切换。
    //   归档失败不阻塞 run（观测事件不能阻断主链路）。
    if ((input.trigger ?? 'user') === 'user') {
      try {
        const change = this.deps.services?.working?.startNewPlanEpoch?.(input.sessionId);
        if (change && change.archived > 0) this.publishTodoUpdated(input.sessionId);
      } catch {
        // §0.1 hard rule 10
      }
    }
    // P3：新一轮用户消息里若有「纠正」，惩罚上一 run 曝光过的记忆。
    //   fire-and-forget；失败不影响 run 主链路。
    if (input.initialMessage && this.deps.memory?.attributeUserMessage) {
      try {
        void Promise.resolve(
          this.deps.memory.attributeUserMessage({
            sessionId: input.sessionId,
            currentRunId: runId,
            text: input.initialMessage,
            scope: {
              projectKey:
                input.reflectProjectKey ?? deriveProjectKeyId(this.getWorkspaceRoot(input)),
              userId: input.reflectUserId ?? 'local',
            },
          }),
        ).catch(() => undefined);
      } catch {
        // §0.1 hard rule 10
      }
    }
    // M5-02：run_start 时机 capture（fire-and-forget）
    void this.deps.snapshotTiming?.onRunStart({
      sessionId: input.sessionId,
      runId,
      workspaceRoot: this.getWorkspaceRoot(input),
    });
    this.runLoop(input, runId, ac.signal).catch(async (e) => {
      const runCtx = this.runCtxs.get(runId);
      if (runCtx) {
        this.persistPromptTranscript(runCtx.sessionId, runCtx.messageLog);
      }
      const err = e as Error;
      // §run-watchdog：流式响应卡死是可预期的上游故障，给用户明确提示，
      //   而不是抛一句「Orchestrator 内部错误」。
      const stalled = e instanceof LlmStreamStalledError;
      // §llm-resilience P2：上游故障（建连超时 / 限流 / 熔断）不是本程序的 bug。
      //   旧实现一律上报 E_INTERNAL + retryable:false + 「Orchestrator 内部错误」
      //   → 厂商抽一下用户只看到"内部错误"且无法重试，误导性极强。
      //   现在按 ShanhaiError 自带的 code / userMessage / retryable 上报
      //   （E_PROVIDER_TIMEOUT / E_PROVIDER_UNAVAILABLE / E_PROVIDER_RATE_LIMITED ...）。
      const shanhai = e instanceof ShanhaiError ? e : null;
      const detail = stalled || shanhai !== null ? err.message : (err?.stack ?? String(e));
      const errorCode = stalled ? 'E_LLM_STALLED' : (shanhai?.code ?? 'E_INTERNAL');
      const errorUserMessage = stalled
        ? err.message
        : (shanhai?.userMessage ?? 'Orchestrator 内部错误');
      const errorRetryable = stalled ? false : (shanhai?.retryable ?? false);
      this.deps.publish({
        kind: 'error',
        runId,
        code: errorCode,
        message: detail,
        userMessage: errorUserMessage,
        retryable: errorRetryable,
      });
      this.states.set(input.sessionId, 'failed');
      try {
        await this.appendRunCompletedEvent(
          input.sessionId,
          runId,
          0,
          Date.now(),
          { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 },
          'failed',
          0,
        );
      } catch {
        // §0.1 hard rule 10：DB 已关闭 / 写入失败时不阻塞 run 收尾
      }
      if (runCtx) {
        this.finalizeRun(runCtx, 'failed', emptyUsage());
      } else {
        this.emit(input.sessionId, {
          kind: 'run.completed',
          runId,
          status: 'failed',
          usage: emptyUsage(),
        });
      }
      this.cleanupRun(runId, { keepPendingHumanInput: false });
    });
    return {
      sessionId: input.sessionId,
      runId,
      abort: async () => ac.abort(),
      done: this.makeDonePromise(input.sessionId, runId),
    };
  }

  // M5-19：调用 GlobalCostCap；未注入时不检查（返回 null）
  private async checkCostCap(sessionId: SessionId): Promise<CapDecision | null> {
    if (!this.deps.costCap || !this.deps.usageRepo) return null;
    try {
      return this.deps.costCap.check(this.deps.usageRepo);
    } catch (e) {
      // §3.2 DI 失败不应阻塞 run；记错误并放行
      this.deps.publish({
        kind: 'error',
        runId: '' as RunId,
        code: 'E_COST_CAP_EXCEEDED',
        message: `cost cap check failed: ${(e as Error).message}`,
        userMessage: '费用上限检查失败；本次 run 已放行',
        retryable: false,
      });
      void sessionId;
      return null;
    }
  }

  async resume(sessionId: SessionId): Promise<RunHandle> {
    return this.start({ sessionId, trigger: 'resume' });
  }

  getState(sessionId: SessionId): OrchestratorState {
    return this.states.get(sessionId) ?? 'await_input';
  }

  /**
   * P0：该会话当前是否有 active run；返回其 runId（无 → null）。
   *   IPC 层用它决定「直接发送 / 入队」，也作为 start() 串行化保护的前置探测。
   */
  getActiveRunId(sessionId: SessionId): RunId | null {
    return this.activeRunBySession.get(sessionId) ?? null;
  }

  /**
   * P2：向正在跑的 run 插话。
   *   - 消息进入该 run 的 steer 队列，在**下一次 LLM 调用前**注入 messageLog
   *   - 不打断正在执行的工具、不重启 run
   *   - runId 不再 active（已结束 / 未知）→ 返 false，caller 决定改走排队或直接发送
   *   - 2026-11-18：支持携带图片（浏览器预览「让 Agent 看这一屏」）——
   *     文本可空但有图时同样入队
   */
  steer(runId: RunId, text: string, images?: readonly SteerImage[]): boolean {
    const value = text.trim();
    const imgs = (images ?? []).filter(
      (img) => typeof img.data === 'string' && img.data.length > 0,
    );
    if (value.length === 0 && imgs.length === 0) return false;
    if (!this.aborts.has(runId)) return false;
    const list = this.steers.get(runId);
    const entry: SteerEntry = { text: value, ...(imgs.length > 0 ? { images: imgs } : {}) };
    if (list) list.push(entry);
    else this.steers.set(runId, [entry]);
    return true;
  }

  /**
   * 取回「已插入但 run 在生效前就结束」的插话消息。
   *   IPC 层在 run.completed 后调用，把它们回收成该会话的排队消息，
   *   避免用户消息静默丢失。
   */
  takeUndeliveredSteers(runId: RunId): SteerEntry[] {
    const leftover = this.undeliveredSteers.get(runId);
    if (!leftover) return [];
    this.undeliveredSteers.delete(runId);
    return leftover;
  }

  /**
   * 主动 abort 一个正在跑的 run。
   *   - 命中 → 调 ac.abort(reason)；signal.aborted → consumeChatStream 跳出循环 → run 收尾
   *     → aborts.delete + run.completed 事件广播（status='interrupted'）。
   *   - 不命中（runId 不存在 / 已结束）→ 返 false，caller 决定是否重试。
   *
   * §Models-rescue：本方法是「中途换模型救场」流程的中间件。
   *   desktop IPC `shanhai.session.interrupt` → 此方法；abort 完成后再起新 run。
   */
  // docs/PLAN-multi-session-parallel P10：reason 枚举扩展 'shutdown'（主进程退出 / 关窗）。
  // §human-input §suspended-run：reason 增加 'timeout'（bridge 5min 到期由
  //   handleAskUserTimeout 调）；挂起 run 的收尾状态由调用方决定（timeout vs interrupted）。
  abortRun(
    runId: RunId,
    reason: 'user_request' | 'switch_model' | 'shutdown' | 'timeout' = 'user_request',
  ): boolean {
    const ac = this.aborts.get(runId);
    // §human-input：被 abort 的 run 若挂等 ask_user，cancel 对应 request
    //   让 forwardRequestPermission 的 wait resolve（cancelled 分支）；同时
    //   把 per-runId Map 项 + resume payload 也清掉，避免后端资源残留。
    //   §Bug1 §multi-session：先按 runId 取挂起记录，**仅清理本 run** 的资源
    //   —— 不能误伤其它并发挂起的 session/runId。
    //   §cross-restart-recovery：SQLite-backed bridge.cancel 内部已经 DELETE row；
    //   humanInputResumeStore 仅作 in-memory 兼容 fallback，无需双层清理。
    const pendingRecord = this.pendingHumanInputs.get(runId);
    // §suspended-run：run 挂起等 ask_user 时 runLoop 已退出、cleanupRun 已删
    //   abort controller / runCtx。此时只看 aborts 会误判「没有 active run」→
    //   IPC 的「中断」返回 E_NOT_FOUND，UI 永远停不下来。挂起记录本身就是
    //   仍在等待的 run —— 必须允许按它收尾。
    if (!ac && !pendingRecord) return false;
    if (ac) {
      if (typeof reason === 'string') {
        ac.abort(reason);
      } else {
        ac.abort();
      }
    }
    if (pendingRecord) {
      this.deps.humanInput?.cancel({
        requestId: pendingRecord.requestId,
        reason: `run aborted: ${reason}`,
      });
      this.pendingHumanInputs.delete(runId);
      // 挂起 run 没有活的 runLoop 消费 signal —— 在这里直接收尾，
      //  emit + 落库 run.completed，让 renderer 的 busy / 停止按钮复位。
      //  reason='timeout' 时状态由 handleAskUserTimeout 负责发（status='timeout'），
      //  这里不重复 emit。
      if (!ac && reason !== 'timeout') {
        const usage = emptyUsage();
        this.states.set(pendingRecord.sessionId, 'await_input');
        void this.appendEvent(pendingRecord.sessionId, {
          type: 'run.completed',
          runId,
          status: 'interrupted',
          usage,
          at: this.deps.now(),
        }).catch(() => undefined);
        this.emit(pendingRecord.sessionId, {
          kind: 'run.completed',
          runId,
          status: 'interrupted',
          usage,
        });
      }
    }
    return true;
  }

  /**
   * §Models-rescue：取 runId 对应的 AbortSignal（若仍 active）。
   *   用于 assembleLlmRequest 把 signal 透传给 LlmRequest → provider 的 fetch。
   *   runId 不在 active 表（已结束）→ 返 undefined（provider 走无 signal 路径）。
   */
  private activeAbortSignal(runId: RunId): AbortSignal | undefined {
    return this.aborts.get(runId)?.signal;
  }

  /**
   * §Models-rescue：替换 chat adapter（让 mid-run 模型切换立即生效）。
   *   旧实现 chat adapter 在构造时由 deps.chat 闭包捕获，运行时无法替换。
   *   本方法用 "mutate deps.chat" 方式（与 abortRun 同型：caller 不重启 desktop
   *   即可让下一条 LLM 调用走新 chat）。consumeChatStream 的 this.deps.chat(req)
   *   每次都现取 → 新 chat 立即生效。
   *   用途：desktop main.ts boot 后把 boot-probe 单 provider 替换为
   *   session-aware（createSessionAwareChatAdapter）—— 见 main.ts v1.92+ 注释。
   *   §0.1 hard rule 10：替换过程中正在跑的 run 仍走旧 chat；替换完成后
   *   下一次 chat(req) 走新 chat。不会中断正在跑的流式响应。
   */
  setChat(chat: OrchestratorDeps['chat']): void {
    (this.deps as { chat: OrchestratorDeps['chat'] }).chat = chat;
  }

  /** 当前所有 active run 的 id（调试 / IPC 列举用）。 */
  activeRunIds(): readonly RunId[] {
    return [...this.aborts.keys()];
  }

  // docs/PLAN-multi-session-parallel P8：subscribe 回调可选收 seq 第二参数；
  //   router 端转发时填进 IpcEventEnvelope.seq，renderer reducer 按 seq 守卫去重。
  //   旧单参数回调仍兼容（TS 可选参数自动允许）。
  subscribe(sessionId: SessionId, fn: (e: AgentEvent, seq?: number) => void): () => void {
    let set = this.handlers.get(sessionId);
    if (!set) {
      set = new Set();
      this.handlers.set(sessionId, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  // docs/PLAN-multi-session-parallel P8：emit 接受可选 seq（EventStore.append 返回）。
  //   seq 通过 handler 第二参数透传给 caller（router.forward → IpcEventEnvelope.seq）。
  //   publish 仍是同步 fire-and-forget（与原语义一致）；seq 仅挂在 handler 派发通道。
  private emit(sessionId: SessionId, ev: AgentEvent, seq?: number): void {
    const set = this.handlers.get(sessionId);
    if (set) for (const fn of set) fn(ev, seq);
    this.deps.publish(ev);
  }

  // §19 M5-17 / ADR-0051：end 根 span 抽成独立方法以控制 cognitive complexity
  private endRootSpan(
    rootSpan: import('@shanhai/contracts').ActiveSpan | undefined,
    status: 'ok' | 'error' | 'timeout' | 'denied',
    extra?: { attrs?: Record<string, string | number | boolean> },
  ): void {
    if (!rootSpan) return;
    try {
      rootSpan.end(status, extra);
    } catch {
      // §0.1 硬规则 10：失败不抛
    }
  }

  private finalizeRun(runCtx: RunContext, status: RunStatus, usage: RunUsage): boolean {
    if (runCtx.terminal !== null && runCtx.terminal !== 'awaiting_user') return false;
    runCtx.terminal = status;
    this.emit(runCtx.sessionId, {
      kind: 'run.completed',
      runId: runCtx.runId,
      status,
      usage,
    });
    return true;
  }

  private cleanupRun(runId: RunId, opts: { keepPendingHumanInput: boolean }): void {
    const ctx = this.runCtxs.get(runId);
    if (ctx && this.activeRunBySession.get(ctx.sessionId) === runId) {
      this.activeRunBySession.delete(ctx.sessionId);
    }
    // P2：run 结束时仍未生效的插话不静默丢弃 —— 交给 IPC 回收成排队消息。
    const leftover = this.steers.get(runId);
    if (leftover && leftover.length > 0) {
      this.undeliveredSteers.set(runId, leftover);
    }
    this.steers.delete(runId);
    this.runCtxs.delete(runId);
    this.aborts.delete(runId);
    if (!opts.keepPendingHumanInput) this.pendingHumanInputs.delete(runId);
  }

  /**
   * P2：把该 run 的插话队列注入 messageLog。
   *   - 在每次 LLM 调用前调用一次；一次取走全部（FIFO 顺序）
   *   - 同批多条**纯文本**合并成一条 user 消息（编号 + 「插话」标注），避免连续 user
   *     打断注意力；内容只落在最尾部，不影响前缀缓存；带图片的 entry 单独成一条
   *   - 落库 / UI 仍按用户原始条目录入（逐条 append + 逐条 steer.applied）
   */
  private applyPendingSteers(
    sessionId: SessionId,
    runId: RunId,
    messageLog: LlmMessage[],
    runCtx: RunContext,
  ): void {
    const queued = this.steers.get(runId);
    if (!queued || queued.length === 0) return;
    const entries = queued.splice(0, queued.length);
    this.steers.delete(runId);
    appendSteerToMessageLog(messageLog, entries);
    for (const entry of entries) {
      try {
        this.deps.appendUserMessage?.({
          sessionId,
          runId,
          text: entry.text,
          ...(entry.images && entry.images.length > 0 ? { images: entry.images } : {}),
        });
      } catch {
        // §0.1 hard rule 10：历史落库失败不影响本轮 run
      }
      this.emit(sessionId, {
        kind: 'steer.applied',
        runId,
        text: entry.text,
        ...(entry.images && entry.images.length > 0
          ? {
              attachments: entry.images.map((img, i) => ({
                kind: 'image' as const,
                name: `插话截图-${i + 1}`,
                mimeType: img.mimeType,
                dataUrl: `data:${img.mimeType};base64,${img.data}`,
              })),
            }
          : {}),
        at: this.deps.now(),
      });
    }
    runCtx.messageLog = messageLog;
  }

  private resolveRunLimits(sessionId: SessionId): ResolvedRunLimits {
    const explicit = this.deps.runLimits;
    let sessionBudget: import('@shanhai/contracts').Session['budget'] | undefined;
    try {
      sessionBudget = this.deps.sessionRepo?.getById(sessionId)?.budget;
    } catch {
      sessionBudget = undefined;
    }
    return {
      maxTurns: Math.max(1, explicit?.maxTurns ?? DEFAULT_MAX_TURNS),
      maxTokensPerRun: explicit?.maxTokensPerRun ?? sessionBudget?.maxTokensPerRun ?? null,
      maxCostUsdPerRun: explicit?.maxCostUsdPerRun ?? sessionBudget?.maxCostUsdPerRun ?? null,
      maxToolCallsPerRun: explicit?.maxToolCallsPerRun ?? sessionBudget?.maxToolCallsPerRun ?? null,
      maxWallClockMsPerRun:
        explicit?.maxWallClockMsPerRun ?? sessionBudget?.maxWallClockMsPerRun ?? null,
      onExceed: explicit?.onExceed ?? 'abort',
    };
  }

  private evaluateRunLimits(args: {
    limits: ResolvedRunLimits;
    turnIndex: number;
    toolCallCount: number;
    runUsage: { promptTokens: number; completionTokens: number; costUsd: number };
    runStartMs: number;
  }): RunLimitBreach | null {
    const { limits, turnIndex, toolCallCount, runUsage, runStartMs } = args;
    if (turnIndex >= limits.maxTurns) {
      return { reason: `turns ${turnIndex} >= ${limits.maxTurns}` };
    }
    if (limits.maxToolCallsPerRun !== null && toolCallCount > limits.maxToolCallsPerRun) {
      return { reason: `tool calls ${toolCallCount} > ${limits.maxToolCallsPerRun}` };
    }
    const totalTokens = runUsage.promptTokens + runUsage.completionTokens;
    if (limits.maxTokensPerRun !== null && totalTokens > limits.maxTokensPerRun) {
      return { reason: `tokens ${totalTokens} > ${limits.maxTokensPerRun}` };
    }
    if (limits.maxCostUsdPerRun !== null && runUsage.costUsd > limits.maxCostUsdPerRun) {
      return { reason: `cost ${runUsage.costUsd.toFixed(4)} > ${limits.maxCostUsdPerRun}` };
    }
    if (limits.maxWallClockMsPerRun !== null) {
      const elapsed = Date.now() - runStartMs;
      if (elapsed > limits.maxWallClockMsPerRun) {
        return { reason: `elapsed ${elapsed}ms > ${limits.maxWallClockMsPerRun}ms` };
      }
    }
    return null;
  }

  private async emitBudgetExceeded(
    sessionId: SessionId,
    runId: RunId,
    limits: ResolvedRunLimits,
    breach: RunLimitBreach,
    usedCostUsd: number,
  ): Promise<void> {
    await this.appendEventAndEmit(
      sessionId,
      {
        type: 'budget.exceeded',
        runId,
        action: limits.onExceed,
        at: this.deps.now(),
      },
      {
        kind: 'budget.alert',
        runId,
        action: limits.onExceed,
        message: `${breach.reason}; usedCostUsd=${usedCostUsd.toFixed(4)}`,
      },
    );
  }

  private async runLoop(input: StartInput, runId: RunId, signal: AbortSignal): Promise<void> {
    const sessionId = input.sessionId;
    const windowTokens = this.resolveWindowTokens(sessionId);
    this.states.set(sessionId, 'assemble_context');

    // §19 M5-17 / ADR-0051：本 run 一个 trace 根 span（'run' / kind=internal）
    //   嵌套 llm.call / tool.exec child span；setAttr 注入 sessionId/runId
    //   §0.1 硬规则 9：tracer 缺省不埋；try/finally 守门 end 必调
    const rootSpan = this.deps.tracer?.startSpan('run', {
      kind: 'internal',
      attrs: {
        sessionId,
        runId,
        purpose: String(input.purpose ?? ''),
        trigger: String(input.trigger ?? ''),
      },
    });
    const finishRoot = this.endRootSpan.bind(this, rootSpan);

    // M3-12：本 run 收集的 user/assistant 文本，供 run-end reflect 使用
    const { runMessages, pushRunMessage } = this.createRunMessageCollector(input.history);

    // J-2 / ADR-0033 · L2.1 / L2.2：跨轮累积 messageLog。
    //   - 第一轮 = input.history 转换成的 LlmMessage[]
    //   - 每轮 assembleLlmRequest 用 messageLog 喂 LLM
    //   - 每轮 assistant(tool_calls) + role:'tool' 工具结果 push 入 messageLog
    //   - 兜底 buildDefaultPromptInput 与可选 deps.assembleContext 都接受 messageLog
    //     作为第二事实源；第二轮起 input.history 视为「初始 user prompt」保留位，
    //     真正的多轮上下文走 messageLog（§5.4 多轮契约）。
    //
    // §human-input：resumeHuman() 启动的 run 带 _resumeMessageLog —— 直接续跑，
    //   不走 seedMessageLog（避免把上一轮 assistant(tool_calls) 拍平成 history 时丢 toolCallId）。
    // §think-strip：resume 日志同样要清洗 —— 旧版本可能把内联思维链写进了 log。
    let messageLog: LlmMessage[] = input._resumeMessageLog
      ? stripInlineThinkingFromMessages(input._resumeMessageLog)
      : (this.seedMessageLogFromTranscript(input) ?? this.seedMessageLog(input.history));

    // §human-input：ctx.requestPermission 转发时需要 sessionId/runId/messageLog 引用；
    //   §Bug1 §multi-session：per-runId Map 项的清理由 runLoop 退出路径 + abortRun 路径负责。
    const runCtx: RunContext = {
      sessionId,
      runId,
      messageLog,
      // P0：memory_* 工具与归因使用的默认 scope。
      //   caller（desktop / CLI / schedule-service）会传 reflectProjectKey/UserId；
      //   缺省时按 workspaceRoot 派生 projectKey + 单机用户 'local'，避免 fail-closed 召回为空。
      memoryScope: {
        projectKey: input.reflectProjectKey ?? deriveProjectKeyId(this.getWorkspaceRoot(input)),
        userId: input.reflectUserId ?? 'local',
      },
      overflowRetryCount: 0,
      terminal: null,
      remainingBudget: { remainingTokens: 0, remainingMs: 0 },
      windowTokens,
      fixedContextTokens: Math.floor(windowTokens * 0.25),
      forceCompact: false,
      lastBudgetAction: null,
      compactionStreak: 0,
      lastCompactTurn: null,
    };
    this.runCtxs.set(runId, runCtx);
    // 方案 A：transcript 只在 run 收尾写一次；完成分支提前写（避免 UI 立刻发下一条时读到旧值）。
    let transcriptSaved = false;

    // §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：activeSkill 数据源
    //   - classifier 注入 + query 非空 → 跑 classifyAndActivate 拿 { name, renderedBody }
    //   - classifier 未注入 / query 空 / 抛错 → activeSkillName = null（§0.1 hard rule 10）
    //   - run 收尾前写 Session.activeSkill（session-level 持久化）
    //   注意：PromptBuilder 仍按 §19 M4-10 / ADR-0055 自动激活路径渲染 skill 块
    //   （assembleContext.activeSkill 字段由 PromptBuilder 内部跑）；本路径
    //   单独拿一次结果写 Session 表，两路并行不冲突。
    let activeSkillName: string | null = null;
    const initialQuery = this.extractLastUserText(input.history);
    if (this.deps.activeSkillClassifier && initialQuery.length > 0) {
      const initialActive = classifyAndActivate(this.deps.activeSkillClassifier, initialQuery);
      activeSkillName = initialActive?.name ?? null;
    }

    let turnIndex = 0;
    // §Cost-fix：跨 LLM 轮次累加 run 级 usage；run.completed 事件 + SQLite appendEvent
    //   都会从这里取数（之前每轮 LLM 调用的 accUsage 只进了 trace span，run 级永远 0）。
    // §Reasoning-fix：runUsage 增加 reasoningTokens 字段（仅推理模型非 0）。
    //   类型用 Optional 透传到 RunUsage 让普通模型不序列化这字段。
    const runUsage: {
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      costUsd: number;
      reasoningTokens?: number;
    } = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 };
    const runLimits = this.resolveRunLimits(sessionId);
    const budgetBase = runLimits.maxTokensPerRun ?? windowTokens;
    const governor = new BudgetGovernor({ onExceed: runLimits.onExceed });
    const runStartMs = Date.now();
    let toolCallCount = 0;
    let limitBreach: RunLimitBreach | null = null;
    while (!signal.aborted) {
      const breach = this.evaluateRunLimits({
        limits: runLimits,
        turnIndex,
        toolCallCount,
        runUsage,
        runStartMs,
      });
      if (breach !== null) {
        limitBreach = breach;
        break;
      }
      const toolCalls: ToolCallDraft[] = [];

      // P1 压缩：每轮 chat 前按「窗口 - 固定开销」算 history 预算；
      //   超预算 → 外部化旧工具结果 → L1 摘要 → 硬丢弃（见 context-compactor）。
      //   出口：emit context.compacted 并把新 messageLog 回写（OpenAI 序列
      //   valid，tool 永远紧跟 assistant(tool_calls)）。
      if (this.needsCompaction(runCtx)) {
        messageLog = await this.maybeCompactContext(runCtx, turnIndex);
      } else {
        // §2A：本轮没触发压缩 → 顺便判断「连续压缩惩罚」是否该清零
        this.maybeResetCompactionStreak(runCtx, turnIndex);
      }

      // P2 steer：把用户插话注入本轮上下文（放在压缩之后，保证它不会被摘要掉）。
      //   此时 messageLog 末尾是上一轮的工具结果，追加 user 消息符合 OpenAI 序列约束。
      this.applyPendingSteers(sessionId, runId, messageLog, runCtx);

      // J-DIAG / ADR-0033 §1：用阶段标签包住 assembleLlmRequest，定位真接 LLM
      //   失败在「assemble」段还是「chat」段。两段 stack 形态差异巨大：
      //   - assemble 段失败：通常是 assembleContext 闭包内 loadProjectKnowledge /
      //     memoryService.recall / workingMemory 抛错（与 J-1 子卡相关）
      //   - chat 段失败：通常是 fetchImpl 网络错 / OpenAI 4xx（与 provider 相关）
      const req = await this.assembleLlmRequest(input, sessionId, runId, messageLog);

      this.states.set(sessionId, 'llm_stream');
      let chatResult = await this.consumeChatStream(sessionId, runId, req, signal, toolCalls);
      // §empty-guard：空响应重试一次。
      //   背景：部分 OpenAI 兼容端（如 MiniMax）在请求序列不合法或瞬时故障时会返回
      //   「HTTP 200 + 空流」—— 没有正文、没有 tool_call、也没有 finish 标记。
      //   旧逻辑把这种结果当正常 stop 收尾 → UI 显示「已完成」但什么都没发生。
      //   这里在同一 req 上重发一次；仍为空则走 failed 终态（绝不写 completed）。
      //   注意：只有「全空」才重试；有任意增量输出（哪怕被截断）都不重试，避免重复输出。
      let emptyRetries = 0;
      while (
        !signal.aborted &&
        emptyRetries < MAX_EMPTY_RESPONSE_RETRIES &&
        chatResult.overflowDetected === undefined &&
        // §empty-guard：`finishReason==='error'` 是 provider 明确返回的失败
        //   （4xx/5xx），不是「空响应」。原样重发只会再失败一次并白烧一次
        //   完整请求（长 agentic 历史下单次开销很大），日志也会被
        //   「empty response」掩盖真实原因。
        chatResult.finishReason !== 'error' &&
        chatResult.fullText.length === 0 &&
        chatResult.fullReasoning.length === 0 &&
        toolCalls.length === 0
      ) {
        emptyRetries += 1;
        // 失败尝试的 usage 也要计入本 run（通常为 0，但静默空响应可能已计费）
        runUsage.promptTokens += chatResult.usage.promptTokens;
        runUsage.completionTokens += chatResult.usage.completionTokens;
        runUsage.cachedTokens += chatResult.usage.cachedTokens;
        runUsage.costUsd += chatResult.usage.costUsd;
        // eslint-disable-next-line no-console
        console.warn(
          `[shanhai:llm] empty response (promptTokens=${chatResult.usage.promptTokens}, ` +
            `sawFinishChunk=${chatResult.sawFinishChunk}, sawDeltaChunks=${chatResult.sawDeltaChunks}) ` +
            `→ retry ${emptyRetries}/${MAX_EMPTY_RESPONSE_RETRIES} (run=${runId})`,
        );
        chatResult = await this.consumeChatStream(sessionId, runId, req, signal, toolCalls);
      }
      const {
        fullText,
        fullReasoning,
        finishReason,
        overflowDetected,
        usage: turnUsage,
      } = chatResult;
      // §think-strip：部分 OpenAI 兼容模型（MiniMax 等）把推理内联在正文里
      //   （<think>...</think> / <thinking>...</thinking>）。这段推理只应出现在 UI，
      //   **绝不能写回 messageLog** —— 否则下一轮会把旧思维链当成 assistant 正文
      //   重新发送，上下文每轮膨胀数千 token，模型也会把旧推理当成已说过的话。
      //   没有思维链时 stripInlineThinking 原样返回，保证普通模型请求字节不变。
      const assistantText = stripInlineThinking(fullText);
      // §Cost-fix：把本轮 LLM 累加进 runUsage；run 结束时（正常 + overflow-failed）会派发
      runUsage.promptTokens += turnUsage.promptTokens;
      runUsage.completionTokens += turnUsage.completionTokens;
      runUsage.cachedTokens += turnUsage.cachedTokens;
      runUsage.costUsd += turnUsage.costUsd;
      // §Reasoning-fix：累加 reasoning_tokens；undefined 时不操作（不会变成 NaN）
      if (turnUsage.reasoningTokens !== undefined) {
        runUsage.reasoningTokens = (runUsage.reasoningTokens ?? 0) + turnUsage.reasoningTokens;
      }
      if (signal.aborted) break;
      runCtx.remainingBudget = {
        remainingTokens:
          runLimits.maxTokensPerRun === null
            ? 0
            : Math.max(
                0,
                runLimits.maxTokensPerRun - (runUsage.promptTokens + runUsage.completionTokens),
              ),
        remainingMs:
          runLimits.maxWallClockMsPerRun === null
            ? 0
            : Math.max(0, runLimits.maxWallClockMsPerRun - (Date.now() - runStartMs)),
      };
      await this.observeBudget(governor, runCtx, turnUsage, budgetBase);

      // [PROGRESS §82] / ADR-0064 / §34.4.1 L3.3：overflow 自愈。
      //   LLM 返回 400/413 + context_length_exceeded 时，本轮 chat 失败但
      //   OverflowHealer.healOverflow 可能在不动用 sub-agent 的情况下回收
      //   上下文（Step 1 外部化 > 2KB tool result / Step 2 L1→L2 摘要 / Step 3
      //   硬截断）。heal 后 messageLog 替换并重发同 chat；本轮 assistant + tool
      //   推送步骤跳过（因为原 chat 没产出 token）。
      if (overflowDetected && !this.deps.overflowHealer?.disabled) {
        const healOutcome = await this.maybeHealOverflow(
          sessionId,
          runId,
          messageLog,
          overflowDetected,
          signal,
        );
        if (healOutcome.kind === 'healed') {
          messageLog = healOutcome.messageLog;
          runCtx.messageLog = messageLog;
          continue;
        }
        if (healOutcome.kind === 'failed') {
          // 自愈失败 → fail run 收尾（避免无限重试循环；与 OverflowHealer.Step 5 同语义）
          this.emit(sessionId, {
            kind: 'error',
            runId: null,
            code: 'E_CONTEXT_OVERFLOW',
            message: `overflow 自愈失败：${healOutcome.reason}`,
            userMessage: `上下文溢出：${healOutcome.reason}`,
            retryable: false,
          });
          this.states.set(sessionId, 'await_input');
          finishRoot('error', { attrs: { reason: 'context_overflow_unrecoverable' } });
          await this.appendRunCompletedEvent(
            sessionId,
            runId,
            toolCallCount,
            runStartMs,
            runUsage,
            'failed',
            turnIndex + 1,
          );
          this.persistPromptTranscript(sessionId, messageLog);
          this.finalizeRun(
            runCtx,
            'failed',
            buildRunUsage(runUsage, {
              llmCalls: turnIndex + 1,
              toolCalls: toolCallCount,
              durationMs: Date.now() - runStartMs,
            }),
          );
          this.cleanupRun(runId, { keepPendingHumanInput: false });
          return;
        }
        // 'skipped' → 当成普通错误走下面 throw 路径
      }

      if (finishReason === 'error') {
        this.states.set(sessionId, 'failed');
        finishRoot('error', { attrs: { reason: 'provider_error' } });
        // §provider-error-diag：把 provider 的原始错误带出来（status + 正文），
        //   否则只剩一句无信息的文案，无法区分 401 / 429 / 5xx / 序列非法。
        const providerDiag = [
          chatResult.providerError?.httpStatus !== undefined
            ? `http=${chatResult.providerError.httpStatus}`
            : '',
          (chatResult.providerError?.providerMessage ?? '').slice(0, 512),
        ]
          .filter((s) => s.length > 0)
          .join(' ');
        this.emit(sessionId, {
          kind: 'error',
          runId,
          code: 'E_LLM_PROVIDER_ERROR',
          message:
            providerDiag.length > 0
              ? `provider error finish（${providerDiag}）`
              : 'provider 返回 error finish reason',
          userMessage: '模型调用失败，请检查模型配置或稍后重试',
          retryable: true,
        });
        await this.appendRunCompletedEvent(
          sessionId,
          runId,
          toolCallCount,
          runStartMs,
          runUsage,
          'failed',
          turnIndex + 1,
        );
        this.persistPromptTranscript(sessionId, messageLog);
        transcriptSaved = true;
        this.finalizeRun(
          runCtx,
          'failed',
          buildRunUsage(runUsage, {
            llmCalls: turnIndex + 1,
            toolCalls: toolCallCount,
            durationMs: Date.now() - runStartMs,
          }),
        );
        break;
      }

      // §empty-guard：重试后仍然「全空」→ 诚实失败收尾，绝不写 completed。
      //   修前这里会继续走「非 tool_calls 结束」分支写 completed，用户看到
      //   「运行已完成」但对话里没有任何新回复（表现为：任务莫名其妙停了）。
      if (
        !signal.aborted &&
        fullText.length === 0 &&
        fullReasoning.length === 0 &&
        toolCalls.length === 0
      ) {
        this.states.set(sessionId, 'failed');
        finishRoot('error', { attrs: { reason: 'empty_response' } });
        this.emit(sessionId, {
          kind: 'error',
          runId,
          code: 'E_LLM_EMPTY_RESPONSE',
          message:
            `provider 返回空响应（retries=${emptyRetries}, ` +
            `sawFinishChunk=${chatResult.sawFinishChunk}, sawDeltaChunks=${chatResult.sawDeltaChunks}, ` +
            `promptTokens=${turnUsage.promptTokens}）`,
          userMessage: '模型没有返回任何内容，请重试；若持续出现请检查模型配置或上下文长度',
          retryable: true,
        });
        await this.appendRunCompletedEvent(
          sessionId,
          runId,
          toolCallCount,
          runStartMs,
          runUsage,
          'failed',
          turnIndex + 1,
        );
        this.persistPromptTranscript(sessionId, messageLog);
        transcriptSaved = true;
        this.finalizeRun(
          runCtx,
          'failed',
          buildRunUsage(runUsage, {
            llmCalls: turnIndex + 1,
            toolCalls: toolCallCount,
            durationMs: Date.now() - runStartMs,
          }),
        );
        this.cleanupRun(runId, { keepPendingHumanInput: false });
        return;
      }

      // §stream-truncation：流被截断（上游干净关闭但从未发 finish）→ 绝不能当成功。
      //   finishReason 初值就是 'stop'（见 consumeChatStream 开头），sawFinishChunk
      //   才是「provider 真的声明了结束」的唯一证据。旧实现把该标记只用于日志，
      //   于是「半截文本 + 无 finish」被当成正常完成写进 message.completed 进入下一轮：
      //   模型以为自己已经说完，用户也看不到任何错误 —— 典型的静默截断。
      //   全空场景已由上面的 §empty-guard 处理（会重试），这里只兜「有内容但没收尾」。
      //   注：'error' finish 已在上面单独收尾并 break，此处 finishReason 类型已收窄为
      //   'length' | 'stop' | 'tool_calls'，无需再判。
      if (
        !signal.aborted &&
        !chatResult.sawFinishChunk &&
        (fullText.length > 0 || fullReasoning.length > 0 || toolCalls.length > 0)
      ) {
        this.states.set(sessionId, 'failed');
        finishRoot('error', { attrs: { reason: 'stream_truncated' } });
        this.emit(sessionId, {
          kind: 'error',
          runId,
          code: 'E_LLM_STREAM_TRUNCATED',
          message:
            `上游流在未发送 finish 的情况下结束（sawDeltaChunks=${chatResult.sawDeltaChunks}, ` +
            `textLen=${fullText.length}, toolCalls=${toolCalls.length}）`,
          userMessage: '模型输出被中断，本轮内容不完整，可直接重发继续',
          retryable: true,
        });
        await this.appendRunCompletedEvent(
          sessionId,
          runId,
          toolCallCount,
          runStartMs,
          runUsage,
          'failed',
          turnIndex + 1,
        );
        this.persistPromptTranscript(sessionId, messageLog);
        transcriptSaved = true;
        this.finalizeRun(
          runCtx,
          'failed',
          buildRunUsage(runUsage, {
            llmCalls: turnIndex + 1,
            toolCalls: toolCallCount,
            durationMs: Date.now() - runStartMs,
          }),
        );
        this.cleanupRun(runId, { keepPendingHumanInput: false });
        return;
      }

      // J-2 / ADR-0033 · L2.1：assistant(tool_calls) 消息回灌 messageLog
      //   - 即使 toolCalls 为空也要 push（否则 LLM 看不到自己的纯文本回答）
      //   - 顺序保证：先 push assistant，再 push 每个 tool result
      //   - 顺序不变量：tool result 必须紧跟其触发 assistant（OpenAI / Anthropic 都要求）
      if (assistantText.length > 0 || toolCalls.length > 0) {
        const assistantMsg = this.buildAssistantLlmMessage(assistantText, toolCalls);
        this.assertInvariantBeforePush(messageLog, assistantMsg);
        messageLog.push(assistantMsg);
      }

      // M3-12：本轮的 assistant 文本入消息流（同样只入正文，不把思维链喂给反思链路）
      if (assistantText.length > 0) pushRunMessage('assistant', assistantText);
      // §Reasoning-UI：每一轮 LLM 调用都要落一条 assistant message ——
      //   - 只有推理、没有正文：思考内容需要回看；
      //   - 只有工具调用、没有正文/推理：renderer 靠 message.completed 划分"第 N 轮"，
      //     否则这一轮会被错误并入上一轮。
      if (fullText.length > 0 || fullReasoning.length > 0 || toolCalls.length > 0) {
        const msg = this.assembleAssistantMessage(fullText, toolCalls, fullReasoning);
        await this.appendEventAndEmit(
          sessionId,
          {
            type: 'message.appended',
            messageId: msg.id,
            runId,
            message: msg,
            at: this.deps.now(),
          },
          { kind: 'message.completed', runId, message: msg },
        );
      }

      if (finishReason === 'tool_calls' && toolCalls.length > 0) {
        this.states.set(sessionId, 'tool_execute');
        // J-2 / ADR-0033 · L2.2：先执行工具，每完成一个就 push role:'tool' 消息。
        //   executeTools 内顺序串行执行 → messageLog 顺序与 LLM 调用顺序一致，
        //   保证 OpenAI 强制的不变量「tool 消息紧跟其触发 assistant」成立。
        //   invariant 在 executeTools 内部每次 push 之前校验（last 是 assistant(tool_calls)）。
        await this.executeTools(input, runId, toolCalls, signal, turnIndex, messageLog, sessionId);
        toolCallCount += toolCalls.length;
        // M5-02：每轮结束调用 periodic 触发（如果满足 N 轮阈值）
        void this.deps.snapshotTiming?.onTurnComplete({
          sessionId,
          runId,
          workspaceRoot: this.getWorkspaceRoot(input),
        });
        // §human-input：ask_user 触发挂起 → 不 continue，不写 run.completed；
        //   改 awaiting_user 状态、持久化 messageLog、跳出 runLoop。
        //   done Promise 仍 settle（status='awaiting_user'）让 caller / IPC 知道挂起点。
        //   §Bug1 §multi-session：从 per-runId Map 里查本 run 的挂起记录 —— 不再
        //     用单实例字段，避免多 session 并发覆盖。
        const suspended = this.pendingHumanInputs.get(runId) ?? null;
        if (suspended !== null) {
          await this.handleAwaitingUserExit(input, runId, runStartMs, runUsage, runCtx);
          // 方案 A：ask_user 挂起也先落 transcript（去掉悬空 tool 后仍可续跑）；
          //   注意：**不能删 pendingHumanInputs** —— resumeHuman 还要从里面取
          //   questions 来渲染「我选了 xxx」问答卡。
          this.persistPromptTranscript(sessionId, messageLog);
          this.cleanupRun(runId, { keepPendingHumanInput: true });
          return;
        }
        turnIndex += 1;
        continue;
      }

      // 方案 A：先落 transcript 再发 run.completed，保证 UI 立刻发下一条时能读到
      //   本轮完整 messageLog（含 assistant(tool_calls) + tool results）。
      this.persistPromptTranscript(sessionId, messageLog);
      transcriptSaved = true;

      // §Cost-fix：传 runUsage（跨 LLM 轮次累加的真实值）
      await this.appendRunCompletedEvent(
        sessionId,
        runId,
        toolCallCount,
        runStartMs,
        runUsage,
        'completed',
        turnIndex + 1,
      );
      // §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：写入 session.activeSkill
      //   - classifier 注入 + 命中 → 写 skill name
      //   - classifier 未注入 / 未命中 → 写 null（解激活）
      //   - sessionRepo 未注入 → 不写（§0.1 hard rule 10：不阻塞 run.completed）
      //   - sessionRepo.setActiveSkill 抛错 → 吞掉（§0.1 hard rule 10）
      if (this.deps.sessionRepo) {
        try {
          this.deps.sessionRepo.setActiveSkill(sessionId, activeSkillName);
        } catch {
          // §0.1 hard rule 10：失败不阻塞 run 收尾
        }
      }
      this.finalizeRun(
        runCtx,
        'completed',
        buildRunUsage(runUsage, {
          llmCalls: turnIndex + 1,
          toolCalls: toolCallCount,
          durationMs: Date.now() - runStartMs,
        }),
      );
      // P3：run 成功 → 对本 run 曝光过的记忆 +0.4（系统弱信号）。
      //   失败/超时不惩罚（没有信号 ≠ 负反馈）。
      if (this.deps.memory?.recordRunOutcome) {
        try {
          void Promise.resolve(
            this.deps.memory.recordRunOutcome({ runId, sessionId, success: true }),
          ).catch(() => undefined);
        } catch {
          // §0.1 hard rule 10
        }
      }
      this.states.set(sessionId, 'await_input');

      // M3-12：run-end reflect 流程（§7.6 + §10.5）
      //   fire-and-forget；失败不阻塞 run.completed 收尾
      if (this.deps.memory) {
        void this.runEndReflect(input, runId, runMessages).catch(() => undefined);
      }

      // §19 M5-17 / ADR-0051：根 span 收尾（ok）
      finishRoot('ok', { attrs: { turns: turnIndex + 1 } });

      break;
    }
    if (limitBreach !== null) {
      this.states.set(sessionId, 'await_input');
      finishRoot('error', { attrs: { reason: 'budget_exceeded' } });
      await this.emitBudgetExceeded(sessionId, runId, runLimits, limitBreach, runUsage.costUsd);
      await this.appendRunCompletedEvent(
        sessionId,
        runId,
        toolCallCount,
        runStartMs,
        runUsage,
        'budget_exceeded',
        turnIndex,
      );
      this.finalizeRun(
        runCtx,
        'budget_exceeded',
        buildRunUsage(runUsage, {
          llmCalls: turnIndex,
          toolCalls: toolCallCount,
          durationMs: Date.now() - runStartMs,
        }),
      );
    }
    // §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：signal.aborted 退出
    //   也写 session.activeSkill（classifier 命中即写，与 run 是否完成无关）
    if (signal.aborted) {
      if (this.deps.sessionRepo) {
        try {
          this.deps.sessionRepo.setActiveSkill(sessionId, activeSkillName);
        } catch {
          // §0.1 hard rule 10
        }
      }
      // §19 M5-17 / ADR-0051：循环因 signal.aborted 退出 → 根 span 记 timeout/denied
      finishRoot(signal.reason === 'user_request' ? 'denied' : 'timeout', {
        attrs: { turns: turnIndex },
      });
      if (runCtx.terminal === null) {
        await this.appendRunCompletedEvent(
          sessionId,
          runId,
          toolCallCount,
          runStartMs,
          runUsage,
          'interrupted',
          turnIndex,
        );
        this.states.set(sessionId, 'await_input');
        this.finalizeRun(
          runCtx,
          'interrupted',
          buildRunUsage(runUsage, {
            llmCalls: turnIndex,
            toolCalls: toolCallCount,
            durationMs: Date.now() - runStartMs,
          }),
        );
      }
    }
    // 方案 A：非 completed 退出也落一次 transcript；completed / failed 分支已提前写过。
    if (!transcriptSaved) this.persistPromptTranscript(sessionId, messageLog);
    this.cleanupRun(runId, { keepPendingHumanInput: false });
  }

  // §human-input：ctx.requestPermission 转发到 humanInput 桥。
  //   ask_user 工具调它时**不真挂起**——只注册请求 + 设 pendingHumanInput，
  //   返回 sentinel 让 runLoop 走 handleAwaitingUserExit 退出循环。
  //   答案等待发生在 runLoop 退出后（resumeHuman 时）；避免在 executeTools
  //   内部 await 让挂起机制失效（修前的 bug：executeTools 内 await
  //   req.wait 完后 pendingHumanInput 已被置 null，runLoop 检测不到挂起）。
  private async forwardRequestPermission(input: {
    runId: RunId;
    toolName: string;
    toolCallId: ToolCallId;
    /** LLM 给的 c.id（assistant tool_calls[i].id）；用于 resumeHuman 的 role:'tool' 匹配。 */
    llmToolCallId: string;
    args: unknown;
    detail: unknown;
  }): Promise<unknown> {
    if (input.toolName !== 'ask_user') {
      return { effect: 'allow', scope: 'once', remembered: false };
    }
    const ctx = this.runCtxs.get(input.runId);
    if (!ctx) {
      return { effect: 'allow', scope: 'once', remembered: false };
    }
    if (!this.deps.humanInput) {
      this.deps.publish({
        kind: 'error',
        runId: ctx.runId,
        code: 'E_HUMAN_INPUT_NOT_READY',
        message: 'ask_user called but no HumanInputBridge injected',
        userMessage: '人类输入桥未装配（runtime 必须在 boot 时注入 humanInput）',
        retryable: false,
      });
      return { effect: 'allow', scope: 'once', remembered: false };
    }
    const detail = input.detail as { args?: { questions?: unknown } } | undefined;
    const rawQuestions = detail?.args?.questions;
    const questions: import('@shanhai/contracts').HumanInputQuestion[] = Array.isArray(rawQuestions)
      ? (rawQuestions as import('@shanhai/contracts').HumanInputQuestion[])
      : [];
    // 1) 注册请求到 humanInput 桥（拿到 requestId；wait 不在此处 await —— 见函数注释）
    const req = this.deps.humanInput.request({
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      toolCallId: input.toolCallId,
      questions,
    });

    // 2) 设 per-runId 挂起记录到 Map，让 runLoop 在 executeTools 后看到挂起。
    //   §Bug1 §multi-session：多 session 并发时按 runId 隔离 —— 第二个 session
    //   触发 ask_user 不覆盖第一个。
    this.pendingHumanInputs.set(ctx.runId, {
      requestId: req.requestId,
      toolCallId: input.toolCallId,
      llmToolCallId: input.llmToolCallId,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      messageLogRef: ctx.messageLog,
      questions,
    });

    // 2.5) §human-input §cross-restart-recovery：SQLite-backed bridge 同步
    //   更新 messageLog + llmToolCallId，让 resumeHuman / 跨重启都拿到真相。
    //   * duck-type：不在 HumanInputBridge 接口上，仅 SQLite 版支持。
    //   * fire-and-forget：不阻塞 caller；DB 写入失败仅 stderr 警告（resume path
    //     会 fallback 到 in-memory pendingHumanInputs[runId] 拿 messageLogRef）。
    const sqliteBridge = this.deps.humanInput as unknown as {
      updateMessageLogForRequest?: (
        id: HumanInputRequestId,
        ml: readonly unknown[],
      ) => { ok: boolean };
      updateLlmToolCallIdForRequest?: (id: HumanInputRequestId, llm: string) => { ok: boolean };
    };
    if (typeof sqliteBridge.updateMessageLogForRequest === 'function') {
      sqliteBridge.updateMessageLogForRequest(req.requestId, ctx.messageLog);
    }
    if (typeof sqliteBridge.updateLlmToolCallIdForRequest === 'function') {
      sqliteBridge.updateLlmToolCallIdForRequest(req.requestId, input.llmToolCallId);
    }

    // 3) 返回 sentinel 给 ask_user.execute —— 不 push tool result，不 await。
    //    ask_user.execute 看到 { suspended:true, requestId } 应该识别为「runLoop 会挂起」
    //    并避免把空 answers 写进 meta。tool result 由 handleAwaitingUserExit / resumeHuman 接管。
    return {
      effect: 'allow' as const,
      scope: 'once' as const,
      remembered: false,
      suspended: true,
      requestId: req.requestId,
    };
  }

  // §human-input：runLoop 在 executeTools 后检测到本 run 的 pendingHumanInput 时调。
  //   改 awaiting_user 状态、把 messageLog 落 resume store、emit run.completed
  //   status='awaiting_user' 给 UI（runHandle.done 仍 settle）。
  //   §Bug1 §multi-session：从 per-runId Map 取挂起记录（不再用单实例字段）。
  private async handleAwaitingUserExit(
    input: StartInput,
    runId: RunId,
    startMs: number,
    runUsage: {
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      costUsd: number;
      reasoningTokens?: number;
    },
    runCtx: RunContext,
  ): Promise<void> {
    const sessionId = input.sessionId;
    const pending = this.pendingHumanInputs.get(runId);
    if (!pending || pending.runId !== runId) return;

    this.states.set(sessionId, 'awaiting_user');

    // §human-input §cross-restart-recovery：SQLite-backed bridge 在
    //   forwardRequestPermission 已把 messageLog + llmToolCallId + createdAt
    //   写到 human_input_pending row —— 这里不再调 humanInputResumeStore.save
    //   (那是 P0 时代的 in-memory 兼容接口；真相源在 SQLite row)。
    //
    //   保留 humanInputResumeStore 是引用仅为向后兼容（runtime 装配可能仍注），
    //   不在此再写一遍（避免 race：双层保存造成时序不一致）。
    if (this.deps.humanInputResumeStore) {
      // §0.1 hard rule 10：silent no-op；不抛错。如果 runtime 配的是真 SQLite-backed
      //   bridge 则这一段是 dead code（被 forwardRequestPermission 时机 2.5 替代）。
    }

    const awaitingUsage = buildRunUsage(runUsage, {
      llmCalls: 0,
      toolCalls: 0,
      durationMs: Date.now() - startMs,
    });
    // §Bug6 §persist-awaiting：awaiting_user 的 run.completed 必须落 EventStore。
    //   修前只 finalizeRun（emit）不 appendEvent —— 桌面端重启 / 切会话历史回放时
    //   这个 run 永远停在 running（DB 里只有 run.started，没有 run.completed），
    //   renderer 的 activeSessionBusy 恒真、停止按钮常驻且「中断」无效。
    //   先落库再 emit：append 失败静默（§0.1 hard rule 10），emit 仍照常发。
    if (runCtx.terminal === null || runCtx.terminal === 'awaiting_user') {
      try {
        await this.appendRunCompletedEvent(
          sessionId,
          runId,
          0,
          startMs,
          runUsage,
          'awaiting_user',
          0,
        );
      } catch {
        // §0.1 hard rule 10：落库失败不阻塞挂起流程
      }
    }
    this.finalizeRun(runCtx, 'awaiting_user', awaitingUsage);
    // 方案 B：先把「提问那一刻」落成回退点（文件树 + messageLog + 事件 seq），
    //   再弹卡片 —— 用户看到问题时回退点已经可用，回退后能重新选答案。
    //   * 捕获包含提问之前本轮已写入的文件（回退到该点不会撤销它们）；
    //   * 失败只记日志，绝不阻塞挂起（§0.1 hard rule 10）。
    if (this.deps.onAskUserSuspended) {
      try {
        await this.deps.onAskUserSuspended({
          sessionId,
          runId,
          workspaceRoot: this.getWorkspaceRoot(input),
          requestId: pending.requestId,
          toolCallId: pending.toolCallId,
          llmToolCallId: pending.llmToolCallId,
          questions: pending.questions,
          messageLog: runCtx.messageLog,
          seqAtSuspend: this.deps.eventStore.lastSeq(sessionId),
        });
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(`[shanhai:human-input] ask anchor failed: ${(e as Error).message}`);
      }
    }
    // §human-input：发 question.asked 事件给 UI 渲染问题卡片。
    //   contracts AgentEvent 已有此类型（[types/agent-event.ts:64]）但 kernel 此前没用；
    //   这里补上 emit，renderer 收到后弹 AskUserDialog。
    //   缺这条事件时 renderer 只能看到 run status 变 awaiting_user 但无任何 prompt 提示。
    this.emit(sessionId, {
      kind: 'question.asked',
      runId,
      requestId: pending.requestId,
      questions: pending.questions.map((q) => ({
        question: q.question,
        header: q.header,
        options: q.options.map((o) => ({ label: o.label, description: o.description })),
        multiSelect: q.multiSelect,
      })),
    });
  }

  // 方案 B：回退到提问点后重新发问。
  //   * 旧的 requestId 在用户作答时已被 bridge 清理，必须重新 request() 注册；
  //   * 把回退时保存的 messageLog / llmToolCallId 写回 SQLite row —— resumeHuman
  //     以 row 为真相源，缺失会抛 "no resume payload"；
  //   * 重新写入 per-runId 挂起记录（resumeHuman 取 questions 渲染「我选了…」卡片）；
  //   * 重新 emit question.asked，renderer 据此再次弹出问题卡片。
  //   返回新的 requestId；bridge 未注入 / 会话仍在运行时返回 null（不弹卡）。
  async reopenQuestion(input: {
    sessionId: SessionId;
    runId: RunId;
    toolCallId: ToolCallId;
    llmToolCallId: string;
    questions: readonly import('@shanhai/contracts').HumanInputQuestion[];
    messageLog: readonly LlmMessage[];
  }): Promise<{ requestId: HumanInputRequestId } | null> {
    if (!this.deps.humanInput) return null;
    if (this.activeRunBySession.has(input.sessionId)) return null;
    const req = this.deps.humanInput.request({
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      questions: input.questions,
    });
    const sqliteBridge = this.deps.humanInput as unknown as {
      updateMessageLogForRequest?: (id: HumanInputRequestId, ml: readonly unknown[]) => unknown;
      updateLlmToolCallIdForRequest?: (id: HumanInputRequestId, llm: string) => unknown;
    };
    try {
      if (typeof sqliteBridge.updateMessageLogForRequest === 'function') {
        sqliteBridge.updateMessageLogForRequest(req.requestId, input.messageLog);
        sqliteBridge.updateLlmToolCallIdForRequest?.(req.requestId, input.llmToolCallId);
      } else if (this.deps.humanInputResumeStore) {
        // InMemory bridge（tests / 最小启动）：payload 走 resume store，
        //   resumeHuman 的 findByRequestId 才拿得到。
        await this.deps.humanInputResumeStore.save({
          sessionId: input.sessionId,
          runId: input.runId,
          requestId: req.requestId,
          messageLog: input.messageLog,
          pendingToolCallId: input.toolCallId,
          llmToolCallId: input.llmToolCallId,
          createdAt: this.deps.now(),
        });
      }
    } catch {
      // §0.1 hard rule 10：写 resume payload 失败不阻塞重新发问
    }
    this.pendingHumanInputs.set(input.runId, {
      requestId: req.requestId,
      toolCallId: input.toolCallId,
      llmToolCallId: input.llmToolCallId,
      sessionId: input.sessionId,
      runId: input.runId,
      messageLogRef: input.messageLog as LlmMessage[],
      questions: [...input.questions],
    });
    this.states.set(input.sessionId, 'awaiting_user');
    this.emit(input.sessionId, {
      kind: 'question.asked',
      runId: input.runId,
      requestId: req.requestId,
      questions: input.questions.map((q) => ({
        question: q.question,
        header: q.header,
        options: q.options.map((o) => ({ label: o.label, description: o.description })),
        multiSelect: q.multiSelect,
      })),
    });
    return { requestId: req.requestId };
  }

  // §human-input：public resume 入口。submit 答案 → 取 resume payload → 起新一轮 run。
  //   §Bug1 §multi-session：payload 是按 (sessionId, runId) 二维存的；
  //   resumeHuman 仅凭 requestId 提交，所以用 findByRequestId 反查拿到正确的
  //   sessionId + runId（不能用 caller 传进来的 sessionId —— 它可能是过错的，
  //   store 的真相才是权威），再清理 per-runId Map + resume payload。
  //   §cross-restart-recovery：真相源在 SQLite-backed HumanInputPendingRepository
  //   row —— 不再依赖 humanInputResumeStore（仅作向后兼容占位）。
  async resumeHuman(input: {
    sessionId: SessionId;
    requestId: HumanInputRequestId;
    answers: Record<string, string>;
    /** 「其他（自行输入）」自由文本（key = 问题下标） */
    custom?: Record<string, string>;
  }): Promise<RunHandle | null> {
    if (!this.deps.humanInput) {
      throw new Error('Orchestrator.resumeHuman: humanInput not injected');
    }
    // §cross-restart-recovery：优先走 SQLite-backed bridge 的 getPendingPayload + cleanupByRequestId。
    //   duck-type：InMemory 版没这两个方法时自动 fallback 到 humanInputResumeStore
    //   （test 走 InMemory + InMemoryResumeStore 还能跑）。
    const sqliteBridge = this.deps.humanInput as unknown as {
      getPendingPayload?: (id: HumanInputRequestId) => {
        requestId: HumanInputRequestId;
        sessionId: SessionId;
        runId: RunId;
        toolCallId: ToolCallId;
        llmToolCallId: string;
        questions: readonly import('@shanhai/contracts').HumanInputQuestion[];
        messageLog: readonly unknown[];
        createdAt: import('@shanhai/contracts').IsoTimestamp;
        timeoutAt: import('@shanhai/contracts').IsoTimestamp | null;
      } | null;
      cleanupByRequestId?: (id: HumanInputRequestId) => Promise<void> | { ok: boolean };
    };
    // §Bug1：用 requestId 反查而不是 caller 传进来的 sessionId —— payload 是真相源。
    let payload: {
      sessionId: SessionId;
      runId: RunId;
      llmToolCallId: string;
      messageLog: readonly unknown[];
    } | null = null;
    if (typeof sqliteBridge.getPendingPayload === 'function') {
      const row = sqliteBridge.getPendingPayload(input.requestId);
      if (row) {
        payload = {
          sessionId: row.sessionId,
          runId: row.runId,
          llmToolCallId: row.llmToolCallId,
          messageLog: row.messageLog,
        };
      }
    }
    // Fallback：InMemory bridge（tests）走 humanInputResumeStore.findByRequestId。
    if (!payload && this.deps.humanInputResumeStore) {
      const fallback = await this.deps.humanInputResumeStore.findByRequestId(input.requestId);
      if (fallback) {
        payload = {
          sessionId: fallback.sessionId,
          runId: fallback.runId,
          llmToolCallId: fallback.llmToolCallId,
          messageLog: fallback.messageLog,
        };
      }
    }
    if (!payload) {
      throw new Error(
        `Orchestrator.resumeHuman: no resume payload for requestId=${input.requestId} (sessionId=${input.sessionId})`,
      );
    }
    const ok = this.deps.humanInput.submit({
      requestId: input.requestId,
      answers: input.answers,
      ...(input.custom === undefined ? {} : { custom: input.custom }),
    });
    if (!ok) {
      throw new Error(
        `Orchestrator.resumeHuman: humanInput.submit(requestId=${input.requestId}) returned false (bridge 已 timeout/cancel)`,
      );
    }
    // 真正起新一轮 run 用 payload.sessionId —— 它是 ask_user 最初挂起时的 session，
    //   不一定是 caller 当前 active session（同 session 切换场景下两者是一致的，但
    //   多 session 隔离时可能不同 —— payload 是唯一权威）。
    const resumedLog: LlmMessage[] = [...(payload.messageLog as LlmMessage[])];
    const toolMsg = this.buildToolResultLlmMessage(
      payload.llmToolCallId as unknown as ToolCallId,
      'ask_user',
      JSON.stringify(
        input.custom === undefined
          ? { answers: input.answers }
          : { answers: input.answers, custom: input.custom },
      ),
    );
    // §empty-guard §human-input-ordering：挂起时已按 tool_calls 顺序写入占位 tool 结果
    //   （见 executeToolCall 的 ask_user 分支），这里优先「原地替换」内容，避免：
    //     1) 追加到末尾导致 tool 结果顺序与 assistant.tool_calls 声明顺序不一致
    //        （MiniMax 等 OpenAI 兼容端会对这种序列返回 200 + 空流）；
    //     2) 同一个 toolCallId 出现两条 tool 结果。
    //   旧 payload（修复前产生的挂起记录，没有占位）才退回「按 tool_calls 顺序插入」。
    const existingIdx = resumedLog.findIndex(
      (m) => m.role === 'tool' && String(m.toolCallId ?? '') === String(payload.llmToolCallId),
    );
    if (existingIdx >= 0) {
      resumedLog[existingIdx] = toolMsg;
    } else {
      resumedLog.splice(
        this.findToolResultInsertIndex(resumedLog, String(payload.llmToolCallId)),
        0,
        toolMsg,
      );
    }

    // §human-input §cross-restart-recovery — 回显「用户选了 pnpm」：
    //   resumeHuman 提交答案成功后调 deps.appendUserChoice 写 user_choice
    //   message 到 EventStore —— renderer 重启 / 切 session 时通过 history.load
    //   拉到这条 message 即可在主对话气泡里渲染「问答纪要卡」。
    //   - 鸭子类型：deps.appendUserChoice 不强耦合 SessionHistoryService（desktop / CLI
    //     都能注入不同实现）。
    //   - 数据源：questions 从 per-runId Map 取（forwardRequestPermission 时已存），
    //     payload.runId 即挂起时 runId —— 同步写 message 元数据用。
    //   - §0.1 hard rule 10：appendUserChoice 抛错静默（不阻塞 resume；history.load
    //     重放时这条 message 缺失不影响功能，仅少一个回显点）。
    //
    //   v1.96+ §实时下发补齐：appendUserChoice 写完后由 kernel 同步 emit
    //     'user.choice.recorded' AgentEvent（§human-input 实时下发补齐）——
    //     renderer reducer 据此推 user_choice StoreMessage 到 messagesBySession，
    //     ChatMessage 渲染 UserChoiceBubble。实时弹卡与 history.load 走同一渲染路径，
    //     不会出现「只在切到历史 session 才看到选项」的偏侧体验。
    //   - emit 在 appendUserChoice 之后做（§0.1 hard rule 9：build & emit 用共享
    //     buildUserChoiceMessage 保证字段一致；appendUserChoice 失败时 emit 也走 fallback
    //     —— 用 kernel 自己构造的 message，不再依赖 appendUserChoice 返值）。
    if (this.deps.appendUserChoice) {
      const pendingRecord = this.pendingHumanInputs.get(payload.runId);
      const questions = pendingRecord?.questions ?? [];
      const emitAt = this.deps.now();
      const userChoiceMessage = buildUserChoiceMessage(
        questions,
        input.answers,
        payload.runId,
        emitAt,
        undefined,
        input.custom,
      );
      // §dedupe：落库与 emit 共享同一个 message.id / at —— renderer 的 live 卡片和
      //   history.load 回放出来的卡片是同一 id，按 id 去重后不会出现「两张我选了 X」。
      //   同时把 appendUserChoice 返回的 EventStore.seq 透传给 emit：
      //   - reducer 的 seqGuard 能拦住重复投递的 user.choice.recorded；
      //   - renderer 的 lastSeq 会被推进过这条消息，catch-up 不会再把它当新事件回放。
      let appendedSeq: number | undefined;
      try {
        const r = this.deps.appendUserChoice({
          sessionId: payload.sessionId,
          questions,
          answers: input.answers,
          ...(input.custom === undefined ? {} : { custom: input.custom }),
          runId: payload.runId,
          messageId: userChoiceMessage.id,
          at: emitAt,
        });
        if (typeof r === 'number' && r > 0) appendedSeq = r;
      } catch {
        // §0.1 hard rule 10：不阻塞 resumeHuman —— emit 仍按构造好的 message 走，
        //   renderer 至少能拿到 live event（history.load 找不到 fallback 由 renderer 处理）。
      }
      // 实时下发 user.choice.recorded 给 renderer —— 让 live session 也能立即显示
      //   「我选了 pnpm」问答卡（与 history.load 拉同一字段）。
      this.emit(
        payload.sessionId,
        {
          kind: 'user.choice.recorded',
          sessionId: payload.sessionId,
          runId: payload.runId,
          message: userChoiceMessage,
          at: emitAt,
        },
        appendedSeq,
      );
    }

    // 资源清理（原子）：清 per-runId Map 项 + 删 resume payload。
    //   §cross-restart-recovery：优先 SQLite bridge.cleanupByRequestId；fallback
    //   InMemoryHumanInputResumeStore.cleanupByRequestId（tests）。
    this.pendingHumanInputs.delete(payload.runId);
    if (typeof sqliteBridge.cleanupByRequestId === 'function') {
      void sqliteBridge.cleanupByRequestId(input.requestId);
    } else if (this.deps.humanInputResumeStore) {
      await this.deps.humanInputResumeStore.cleanupByRequestId(input.requestId);
    }

    return this.start({
      sessionId: payload.sessionId,
      trigger: 'resume',
      _resumeMessageLog: resumedLog,
    });
  }

  // §human-input §Bug4：public cancel 入口。UI/IPC 端按 requestId 取消挂起的
  //   ask_user，不 abort 整个 session 的 run —— 比 session.interrupt 轻量，
  //   不会影响正在跑的其它 run，也能真清理掉 bridge 端 + resume store + Map 的资源。
  //   资源清理顺序：bridge.cancel 立刻 resolve wait → cleanupByRequestId 删 store
  //   + 索引 → 按 (sid, runId) 删 resume payload（兜底，索引如果失效）
  //   → delete pendingHumanInputs[runId]。
  //   §Bug1 §multi-session：仅清本 requestId 对应的 (sessionId, runId) 资源。
  //   §cross-restart-recovery：优先走 SQLite-backed bridge 的 getPendingPayload +
  //   cleanupByRequestId（row 真删 — DB 表 cleanup 已含）；fallback 到 InMemory resume store。
  async cancelHuman(input: {
    requestId: HumanInputRequestId;
    reason?: string;
  }): Promise<
    { ok: true } | { ok: false; reason: 'no_pending' | 'store_missing' | 'humaninput_missing' }
  > {
    if (!this.deps.humanInput) {
      return { ok: false, reason: 'humaninput_missing' };
    }
    // duck-type SQLite-backed bridge 的 getPendingPayload + cleanupByRequestId
    const sqliteBridge = this.deps.humanInput as unknown as {
      getPendingPayload?: (
        id: HumanInputRequestId,
      ) => { runId: RunId; sessionId?: SessionId } | null;
      cleanupByRequestId?: (id: HumanInputRequestId) => Promise<void> | { ok: boolean };
    };
    // 反查拿到 runId（cancellation 时不依赖 caller 知道 sid）
    let runId: RunId | null = null;
    // §cancel-state-reset：sessionId 必须在 cleanup 之前捕获 —— SQLite row /
    //   resume row 被删后就没地方再拿了。
    let sessionId: SessionId | null = null;
    if (typeof sqliteBridge.getPendingPayload === 'function') {
      const row = sqliteBridge.getPendingPayload(input.requestId);
      if (row) {
        runId = row.runId;
        if (row.sessionId) sessionId = row.sessionId;
      }
    }
    if (!runId && this.deps.humanInputResumeStore) {
      const fallback = await this.deps.humanInputResumeStore.findByRequestId(input.requestId);
      if (fallback) {
        runId = fallback.runId;
        sessionId = fallback.sessionId;
      }
    }
    // in-memory 挂起表兜底（bridge 没有 getPendingPayload / row 已被清理时）
    if (!runId || !sessionId) {
      for (const [rid, rec] of this.pendingHumanInputs) {
        if (rec.requestId !== input.requestId) continue;
        if (!runId) runId = rid;
        if (!sessionId) sessionId = rec.sessionId;
        break;
      }
    }
    // bridge.cancel 让 wait resolve（cancelled 分支）；无 payload 也 safe 调
    this.deps.humanInput.cancel({
      requestId: input.requestId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    // 资源 cleanup
    if (typeof sqliteBridge.cleanupByRequestId === 'function') {
      void sqliteBridge.cleanupByRequestId(input.requestId);
    } else if (this.deps.humanInputResumeStore) {
      await this.deps.humanInputResumeStore.cleanupByRequestId(input.requestId);
    }
    if (runId) this.pendingHumanInputs.delete(runId);
    // §cancel-state-reset：取消 ask_user 后必须把会话状态从 'awaiting_user' 复位回
    //   'await_input'。否则 ipc-router 的 session.send 会把新消息当「还在等答案」
    //   塞进排队队列（awaitingUser=true → 不派发），而 queue retry 兜底轮询也因
    //   同样的判断跳过 —— 消息永远躺在队列里，用户表现为「取消后再输入没有任何响应」。
    if (sessionId) {
      this.states.set(sessionId, 'await_input');
      // 与 abortRun 的挂起收尾同型：run 已收尾，把 renderer 的 busy /
      //   pendingQuestion 一并复位（否则 UI 仍显示「等待回答」）。
      if (runId) {
        const usage = emptyUsage();
        void this.appendEvent(sessionId, {
          type: 'run.completed',
          runId,
          status: 'interrupted',
          usage,
          at: this.deps.now(),
        }).catch(() => undefined);
        this.emit(sessionId, {
          kind: 'run.completed',
          runId,
          status: 'interrupted',
          usage,
        });
      }
    }
    return { ok: true };
  }

  /**
   * §Bug5 §timeout-cleanup：bridge timeout 钩子（5min 没人答 ask_user）入口。
   *   与 cancelHuman 同源清理（清 pendingHumanInputs / resume store row / Map 项），
   *   不同之处在于额外发 run.completed status='timeout'，让 runHandle.done settle +
   *   UI 进度条消失。
   *   - requestId → 找到 per-runId Map 的 runId；找不到（已 timeout/cancel 过）→ no-op
   *   - abortRun(runId, 'timeout') 让 runLoop 跳出（signal.aborted = true）
   *   - emit run.completed status='timeout' 让 IPC 事件流推到 renderer
   *
   *   §0.1 hard rule 10：所有错静默（不影响 wait resolve —— bridge 那一侧已经 ok）
   */
  async handleAskUserTimeout(input: {
    requestId: HumanInputRequestId;
    runId: RunId;
  }): Promise<{ ok: boolean }> {
    const startMs = Date.now();
    // §suspended-run：挂起时 runLoop 已退出、runCtx 已被 cleanupRun 删 —— sessionId
    //   必须在 abortRun 清 pendingHumanInputs 之前捕获，否则 timeout 事件没有落点。
    const pendingRecord = this.pendingHumanInputs.get(input.runId) ?? null;
    // 1) 让 runLoop 跳出（若仍活）。reason='timeout' → abortRun 只清资源、不发
    //    run.completed（本方法统一发 status='timeout'，避免 interrupted+timeout 双发）。
    void this.abortRun(input.runId, 'timeout');
    const runCtx = this.runCtxs.get(input.runId) ?? null;
    const sessionId: SessionId | null = runCtx?.sessionId ?? pendingRecord?.sessionId ?? null;
    this.pendingHumanInputs.delete(input.runId);
    this.aborts.delete(input.runId);
    const usage = buildRunUsage(
      { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 },
      { llmCalls: 0, toolCalls: 0, durationMs: Date.now() - startMs },
    );
    // 2) §Bug6 §persist-awaiting：run.completed status='timeout' 落 EventStore。
    //   与 awaiting_user 同理：不落库的话重启/历史回放里 run 永远 running。
    if (sessionId) {
      try {
        await this.appendRunCompletedEvent(
          sessionId,
          input.runId,
          0,
          startMs,
          { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 },
          'timeout',
          0,
        );
      } catch {
        // §0.1 hard rule 10：落库失败不阻塞 timeout 收尾
      }
    }
    // 3) emit run.completed status='timeout' —— IPC 事件流推到 renderer；
    //   renderer 看到 status='timeout' 把 pendingQuestion 缓存里对应项清掉。
    if (runCtx) {
      this.finalizeRun(runCtx, 'timeout', usage);
      this.runCtxs.delete(input.runId);
    } else if (sessionId) {
      this.emit(sessionId, {
        kind: 'run.completed',
        runId: input.runId,
        status: 'timeout',
        usage,
      });
    }
    // 挂起态复位：否则 stateOf 永远停在 awaiting_user（观测值脏）。
    if (sessionId) this.states.set(sessionId, 'await_input');
    return { ok: true };
  }

  private createRunMessageCollector(history: StartInput['history']): {
    runMessages: RunMessage[];
    pushRunMessage: (role: RunMessageRole, content: string) => void;
  } {
    const runMessages: RunMessage[] = (history ?? []).map((h) => ({
      role: h.role,
      content: h.content,
    }));
    const pushRunMessage = (role: RunMessageRole, content: string): void => {
      if (!content) return;
      runMessages.push({ role, content });
      // 限定 run 内消息总长度，避免 reflector 触发器在长 run 上扫描过大
      const max = 200;
      if (runMessages.length > max) runMessages.splice(0, runMessages.length - max);
    };
    for (const h of history ?? []) {
      if (h.content) pushRunMessage(h.role, h.content);
    }
    return { runMessages, pushRunMessage };
  }

  // J-1 / ADR-0033 · L0.2：从 deps.assembleContext 取 PromptBuildInput（或用兜底），
  //   调 promptBuilder.build()，最终 LlmRequest = { messages, tools }。这是真 LLM 接通
  //   的 prerequisite——v1.25 前的 buildExecuteRequest 永不填 messages.system + tools。
  //
  // J-2 / ADR-0033 · L2.1：第三参数 messageLog（按需）携带「跨轮 LlmMessage 累积」；
  //   喂给 assembleContext 让 runtime 把多轮 assistant + tool 消息拼到 PromptBuildInput.history。
  //   runtime 不实现该参数（opts 为 undefined）时退回 input.history 单轮上下文。
  //
  // J-2 / ADR-0033 · L2.1（重）：history 不再走 PromptBuilder.serializeParts（会把
  //   tool_calls / toolCallId 拍平成纯文本，OpenAI 拒绝）；由 Orchestrator 直接
  //   把 messageLog 转 LlmMessage 喂 LlmRequest.messages，保留结构化字段。
  //   system.* 段仍走 PromptBuilder（保 §5.4 cache prefix）。这种混合是
  //   §5.4 未禁止的——§5.4 规定 system 顺序与缓存，history 不限序列化方式。
  //
  // J-4 / ADR-0033 §2 L2.7：req.cacheControl.breakpoints = [system 段末尾索引, tools 段末尾索引]
  //   对应 §5.4 缓存断点（system 前缀稳定，tools 字典序稳定）。Provider 通过
  //   buildOpenAiChatBody 把这些 index 翻译为 messages[].cache_control 字段。
  private async assembleLlmRequest(
    input: StartInput,
    sessionId: SessionId,
    runId: RunId,
    messageLog?: ReadonlyArray<LlmMessage>,
  ): Promise<LlmRequest> {
    const session = this.makeStubSession(sessionId);
    const promptInput = this.deps.assembleContext
      ? await this.deps.assembleContext(input, session, {
          ...(messageLog ? { messageLog } : {}),
          runId,
        })
      : this.buildDefaultPromptInput(input, session, messageLog);
    const built = this.promptBuilder.build(promptInput);
    // §Cache Prefix 改造：把 system.* 段拆成三类。
    //   ⚠️ 本过滤表必须与 PromptBuilder.cachePrefixSections 的排除表**严格一致**
    //   （见 prompt-builder.ts build() 末尾）。两处不一致 → breakpoint 错位
    //   → 本该在断点之后的易变段被算进缓存前缀 → 任一段抖动即整段 history 缓存清零。
    //
    //   1) 稳定段（进 cache 前缀，breakpoint 之前）：
    //        system.core / capabilities / project / memory_pack / session_stable
    //        —— memory_pack 由 PackService 按 epoch 发布，run 内冻结（P2）
    //   2) 中部段（排在 history 之后、user 之前，不进前缀）：
    //        system.tool_selection_guide / system.workflow
    //        —— ADR-0085 明确这两段随 stage / 工具集合变化；若留在前缀内，
    //           MCP 工具连断或 select() 预算裁剪抖动会让整个 history 缓存作废。
    //   3) 尾部段（排在 history 之后，不进前缀）：
    //        system.memory / system.session_dynamic
    const CACHE_PREFIX_EXCLUDED: ReadonlySet<string> = new Set([
      'system.session_dynamic',
      'system.memory',
      'system.tool_selection_guide',
      'system.workflow',
    ]);
    const stableSystemMessages: LlmRequest['messages'] = built.sections
      .filter((s) => s.name.startsWith('system.') && !CACHE_PREFIX_EXCLUDED.has(s.name))
      .map((s) => ({ role: 'system' as const, content: s.text }));
    const dynamicSystemText = built.sections.find((s) => s.name === 'system.session_dynamic')?.text;
    const memoryText = built.sections.find((s) => s.name === 'system.memory')?.text;
    // 中部段：按 sections 原顺序（guide 在 workflow 之前）收集，保证字节确定性。
    //   空文本不注入（避免零长度 system 消息改变 messages 长度）。
    const midSystemMessages: LlmRequest['messages'] = built.sections
      .filter(
        (s) =>
          (s.name === 'system.tool_selection_guide' || s.name === 'system.workflow') &&
          s.text.length > 0,
      )
      .map((s) => ({ role: 'system' as const, content: s.text }));
    // 历史走 messageLog（保留结构化 tool_calls / toolCallId），不走 PromptBuilder
    const historyMessages: LlmRequest['messages'] = messageLog
      ? this.toProviderLlmMessages(messageLog)
      : built.messages;
    // §Cache Prefix 改造 P0-4a + P0-5（方案③）+ ADR-0085 对齐：分情况拼接 messages。
    //   核心不变量：**所有易变段都必须排在 history 之后**。
    //   理由：prefix cache 的命中长度由「从哪里开始与上一次请求不同」决定；
    //   history 是纯追加的（messageLog 只 push），所以只要易变段在 history 之后，
    //   命中长度就能达到「上一轮 history 末尾」，不会被易变段截断。
    //
    //   情况 A（用户发了新消息）：messageLog 末尾是 user 角色 →
    //     [稳定 system 段（含 memory_pack）] [history(不含末尾 user)] [memory] [guide/workflow] [user] [dynamic]
    //     breakpoint 落在稳定 system 段末尾
    //   情况 B（工具续轮 / 模型自续写）：messageLog 末尾是 tool / assistant 角色 →
    //     [稳定 system 段（含 memory_pack）] [完整 history] [memory] [guide/workflow]
    //     不插入 dynamic：memory 可见性与改造前一致；workingMemory 可见性不变。
    //
    //   两种情况下：
    //     * 稳定 system 段 + history 的逐字匹配不被任何易变段破坏
    //     * memory / guide / workflow / dynamic 的变化只影响自身及其后的 token
    //     * 尾部段都不会插进 assistant/tool 序列内部，不破坏 tool 配对
    let allMessages: LlmRequest['messages'];
    const lastMsg = historyMessages[historyMessages.length - 1];
    const isUserTurn = lastMsg?.role === 'user';
    const memoryMessages: LlmRequest['messages'] =
      memoryText !== undefined && memoryText.length > 0
        ? [{ role: 'system' as const, content: memoryText }]
        : [];
    if (isUserTurn) {
      allMessages = [
        ...stableSystemMessages,
        ...historyMessages.slice(0, -1),
        ...memoryMessages,
        ...midSystemMessages,
        lastMsg,
        ...(dynamicSystemText !== undefined && dynamicSystemText.length > 0
          ? [{ role: 'system' as const, content: dynamicSystemText }]
          : []),
      ];
    } else {
      // 工具续轮 / 模型自续写：保留完整 history，末尾仅追加 memory + 中部段，不插入 dynamic
      allMessages = [
        ...stableSystemMessages,
        ...historyMessages,
        ...memoryMessages,
        ...midSystemMessages,
      ];
    }
    // §Models-rescue：signal 是 optional（LlmRequest.signal?），exactOptionalPropertyTypes
    //   模式不允许显式赋 undefined；只在有值时设。
    const signal = this.activeAbortSignal(runId);
    const runCtx = this.runCtxs.get(runId);
    if (runCtx) {
      const total = countLlmMessagesTokens(allMessages);
      const historyTokens = countLlmMessagesTokens(historyMessages);
      const toolsTokens = estimateCharsToTokens(JSON.stringify(built.toolSchemas).length);
      runCtx.fixedContextTokens = Math.max(0, total - historyTokens) + toolsTokens;
    }
    // §Cache-diag / P4：采集本次请求的前缀构成快照。
    //   注意：system.capabilities（工具目录）在稳定段**内部** —— 它一变，
    //   稳定段之后的全部内容（history 也在内）都会失去缓存复用。
    const cacheDiagSnapshot = captureCacheDiag({
      sections: built.sections
        .filter((s) => s.name.startsWith('system.'))
        .map((s) => ({ name: s.name, hash: s.hash, tokens: s.tokens })),
      toolSchemas: built.toolSchemas,
      stableMessages: stableSystemMessages.length,
      prefixHash: built.cachePrefixHash,
    });
    const request: LlmRequest = {
      role: 'executor',
      messages: allMessages,
      tools: built.toolSchemas,
      // §Cache Prefix 改造：单断点策略。
      //   旧实现两个断点（system 末尾 + history 末尾）实际因 system.session
      //   每轮变化而失效，命中率约 5%。
      //   新实现只设一个断点：在稳定 system 末尾（不含 history / 动态 system），
      //   让整个稳定 system 段作为可缓存前缀，provider（DeepSeek/MiniMax/MiMo/
      //   QianWen 都支持 prefix cache）会复用这段 KV cache。
      // §Cache-diag / P3：cacheKey 不再绑定 sessionId。
      //   旧 key 含 sessionId 前 8 位 → 每个新会话都是 provider 侧一张全新缓存表，
      //   跨会话字节相同的稳定 system 段永远无法复用 → "新会话第一轮必 miss"。
      //   新 key = model + workspace + 稳定前缀 hash：
      //     - 同 workspace + 同前缀 → 跨会话共享同一份 KV cache
      //     - 前缀内容变（system / tools / memory_pack 变）→ hash 变 → 显式换桶
      //   modelId 当前 orchestrator 不持有（runtime / routing policy 解析），
      //   先用 'unknown' 占位；后续卡补 modelId 注入（model-rescue plan §3.2）。
      cacheControl: computeCacheControl(
        built.cachePrefixHash,
        stableSystemMessages.length,
        allMessages.length,
        this.getWorkspaceRoot(input),
        '', // modelId 占位（kernel 不持有）
      ),
      // §Models-rescue：把 orchestrator 持有的 abort signal 透传给 provider。
      //   provider 端 OpenAiCompatibleProvider.chatStream 把 signal 传给 fetch，
      //   用户在「中途换模型救场」时 session.interrupt → ac.abort → fetch cancel →
      //   HTTP 请求真停，runLoop 也立刻跳出。
      //   旧实现没接 signal → 中途 abort 时 provider 还在跑，orchestrator 拿到
      //   chunk 但 signal.aborted 已 true 主动 break 仍会浪费带宽 / 占用 fd。
      ...(signal ? { signal } : {}),
      // §llm-resilience P2：把 provider 的「建连阶段即将重试」回调转发成 UI 事件。
      //   语义边界：provider 只在尚未 yield 任何 chunk 时才会回调 —— 已出内容不重试，
      //   所以 UI 不会看到「重试把已显示内容重写一遍」。
      onRetry: (info) => {
        this.emit(sessionId, {
          kind: 'llm.retry',
          runId,
          attempt: info.attempt,
          maxAttempts: info.maxAttempts,
          delayMs: info.delayMs,
          reason: info.reason,
          ...(info.status !== undefined ? { status: info.status } : {}),
          ...(info.code !== undefined ? { code: info.code } : {}),
          ...(info.providerId !== undefined ? { providerId: info.providerId } : {}),
          ...(info.modelId !== undefined ? { modelId: info.modelId } : {}),
        });
      },
      meta: { sessionId, runId, purpose: input.purpose ?? 'execute', attempt: 1 },
    };
    cacheDiagSnapshots.set(request, cacheDiagSnapshot);
    return request;
  }

  // J-2 / ADR-0033 · L2.1：把跨轮累积的 LlmMessage 序列映射到 Provider 接受的形状。
  //   - role:'system' → 透传（system 仍由 systemMessages 注入；这里基本不会出现）
  //   - role:'user' / role:'assistant' → content + tool_calls 透传
  //   - role:'tool' → content + toolCallId + name（OpenAI 兼容要求三字段齐全）
  private toProviderLlmMessages(log: ReadonlyArray<LlmMessage>): LlmRequest['messages'] {
    return log.map(toProviderLlmMessage);
  }

  // J-1 / ADR-0033 · L0.2：兜底 PromptBuildInput（runtime 在 L0.4 注入真实数据源；
  //   未注入时 §7 / §6.6 / §11.2 等字段为空字符串 + 默认值——确保最小启动可用但
  //   LLM 看不到完整 system prompt；运行时必须由 bootstrap-runtime.assembleContext 兜底）。
  //
  // J-2 / ADR-0033 · L2.1：第三参数 messageLog（按需）携带「跨轮 LlmMessage 累积」；
  //   - 提供时：history = messageLog（已含 tool_calls + tool 结果），currentTurn = 最后一条
  //   - 不提供：history = input.history 单轮，currentTurn = input.history 最后一条
  private buildDefaultPromptInput(
    input: StartInput,
    session: Session,
    messageLog?: ReadonlyArray<LlmMessage>,
  ): PromptBuildInput {
    // L1.4 stage / loopGuardNudges（deps 注入时取真值；未注入 fallback 默认值）
    const stage: AgentStage = this.deps.stageDetector?.getCurrentStage() ?? 'explore';
    const loopGuardNudges: readonly string[] = this.deps.loopGuard?.getRecentNudgeMessages() ?? [];
    const now = this.deps.now();
    const history = input.history ?? [];
    const effectiveHistory: ReadonlyArray<LlmMessage> =
      messageLog && messageLog.length > 0 ? messageLog : this.toLlmMessages(history);
    const historyParts = effectiveHistory.map((m) => llmMessageToHistoryPart(m, now));
    const lastMessage = effectiveHistory[effectiveHistory.length - 1];
    // currentTurn 类型不含 'system'（PromptBuildInput 规范）；从最后一条
    // 非 system 消息取 role，否则按 input.history 末条或回退 'user'。
    const currentTurnCandidate =
      lastMessage && lastMessage.role !== 'system'
        ? llmMessageToHistoryPart(lastMessage, now)
        : null;
    const currentTurn: {
      role: 'user' | 'assistant' | 'tool';
      parts: unknown[];
      createdAt: IsoTimestamp;
    } = currentTurnCandidate
      ? {
          role: currentTurnCandidate.role as 'user' | 'assistant' | 'tool',
          parts: currentTurnCandidate.parts,
          createdAt: currentTurnCandidate.createdAt,
        }
      : {
          role: 'user',
          parts:
            history.length > 0 && history[history.length - 1]?.content
              ? [{ type: 'text', text: history[history.length - 1]?.content }]
              : [],
          createdAt: now,
        };
    return {
      session,
      now,
      tools: [...this.deps.tools.values()].map((t) => t.manifest),
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: historyParts,
      currentTurn,
      stage,
      activeSkill: null,
      loopGuardNudges: [...loopGuardNudges],
      workspaceRoot: input.workspaceRoot ?? '',
      platform: (process.platform === 'linux' ||
      process.platform === 'darwin' ||
      process.platform === 'win32'
        ? process.platform
        : 'linux') as 'linux' | 'darwin' | 'win32',
      shellType: process.env['SHELL'] ?? '',
      profileId: 'default',
      yoloActive: false,
      budgetRemaining: 0 as TokenCount,
    };
  }

  // J-2 / ADR-0033 · L2.1：把 StartInput.history（简化 {role,content}[]）映射到完整 LlmMessage[]。
  //   首轮 messageLog 初始化用此 helper；之后每轮 push 由 runLoop 自身负责。
  private seedMessageLog(history: StartInput['history']): LlmMessage[] {
    return this.toLlmMessages(history ?? []);
  }

  /**
   * 方案 A：优先用上一轮持久化的完整 transcript 作为本 run 的起点。
   *   - 没有 transcript / 加载失败 / 清洗后为空 → 返回 null，调用方退回 text-only history；
   *   - 有 transcript → 把当前用户轮的新 user 消息接在尾部（跳过崩溃前已写入的同条消息）。
   */
  private seedMessageLogFromTranscript(input: StartInput): LlmMessage[] | null {
    if (!this.deps.promptTranscript) return null;
    let restored: LlmMessage[] | null = null;
    try {
      restored = this.deps.promptTranscript.load(input.sessionId);
    } catch {
      // §0.1 hard rule 10：读失败不阻塞 run，退回 text-only history
      restored = null;
    }
    if (!restored || restored.length === 0) return null;
    const sanitized = sanitizeTranscriptMessages(restored);
    if (sanitized.length === 0) return null;
    // §transcript-sequence-guard：没有任何 user 的历史不可能是合法对话序列。
    //   典型成因：单条 user 触发的长 agentic run（1 条 user + 数百条 tool/assistant），
    //   历史裁剪的切点落在工具循环中间 → 产出一段以 tool 开头、完全没有 user 的片段。
    //   这种 transcript 一旦被 seed 回 messageLog，provider 必然 400；更糟的是失败分支
    //   会把它原样再存一遍 → 该会话每次提问都立即失败，只有「回退」清库才能恢复。
    //   这里直接判废，回落 text-only history（input.history 里有真正的 user 消息）。
    if (!sanitized.some((m) => m.role === 'user')) return null;
    const withUser = appendHistoryUserMessage(sanitized, input.history);
    // cron / task 触发的 run 没有 input.history，只有 initialMessage；
    //   若直接续 transcript 会丢掉本次任务 prompt，这里显式补一条 user。
    const initial = input.initialMessage?.trim();
    if (initial && initial.length > 0) {
      const tail = withUser[withUser.length - 1];
      if (!(tail?.role === 'user' && (tail.content ?? '') === initial)) {
        withUser.push({ role: 'user', content: initial });
      }
    }
    return withUser;
  }

  /** 方案 A：run 结束覆盖写当前 session 的完整 transcript（失败不阻塞收尾）。 */
  private persistPromptTranscript(sessionId: SessionId, messages: readonly LlmMessage[]): void {
    if (!this.deps.promptTranscript || messages.length === 0) return;
    try {
      // ADR-0091：落盘副本先剥离 tool 消息的图片 parts（执行期 messageLog 不动）。
      const sanitized = sanitizeTranscriptMessages(stripToolImagePartsForPersistence(messages));
      const trimmed = trimTranscriptForPersistence(sanitized, {
        maxTokens: Math.max(20_000, Math.floor(this.resolveWindowTokens(sessionId) * 0.6)),
      });
      // §transcript-sequence-guard：只写「含 user 且序列合法」的历史。
      //   裁剪/清洗的产物若不含 user，说明切点已经破坏对话结构 —— 宁可不写，
      //   也不能把非法序列落盘（否则下一轮 seed 回来必然被 provider 拒绝）。
      if (trimmed.length > 0 && trimmed.some((m) => m.role === 'user')) {
        this.deps.promptTranscript.save(sessionId, trimmed);
      }
    } catch {
      // §0.1 hard rule 10：持久化失败不影响 run 结果
    }
  }

  private toLlmMessages(history: StartInput['history']): LlmMessage[] {
    const mapped: LlmMessage[] = (history ?? []).map((h) => ({
      role: h.role as 'system' | 'user' | 'assistant' | 'tool',
      ...(h.content ? { content: h.content } : {}),
      // §M4-18-a：图片 part 透传（provider 侧序列化成 image_url）。
      ...(h.parts && h.parts.length > 0 ? { parts: h.parts } : {}),
    }));
    // §think-strip：history 兜底路径也剥一次 —— transcript 不可用时，
    //   caller 传入的 assistant 历史可能同样带内联思维链。
    return stripInlineThinkingFromMessages(mapped);
  }

  /**
   * §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：从 input.history 抽
   *   最后一条 user message 的文本内容，供 classifier.matchTrigger 当 query。
   *   - history 空 / 全是非 user role → 返空串（classifier 跳过）
   *   - history 仅 user role 一条 → 返其 content
   *   - 倒序找最后一条 user（更接近 LLM 看到的「最后用户输入」语义）
   */
  private extractLastUserText(history: StartInput['history']): string {
    if (!history || history.length === 0) return '';
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const m = history[i];
      if (m && m.role === 'user' && m.content.length > 0) {
        return m.content;
      }
    }
    return '';
  }

  // J-2 / ADR-0033 · L2.1：构造 assistant LlmMessage（含可选 tool_calls）。
  // - 文本与 tool_calls 同时存在时，content + tool_calls 都填，OpenAI 兼容
  // - 仅文本：只填 content
  // - 仅 tool_calls：content 为空字符串，OpenAI 接受
  private async observeBudget(
    governor: BudgetGovernor,
    runCtx: RunContext,
    usage: { promptTokens: number; completionTokens: number; costUsd: number },
    windowTokens: number,
  ): Promise<void> {
    governor.observe({
      sessionId: runCtx.sessionId,
      runId: runCtx.runId,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      costUsd: usage.costUsd,
      windowTokens,
    });
    const report = governor.evaluate({
      sessionId: runCtx.sessionId,
      runId: runCtx.runId,
      windowTokens,
    });
    const decision = report.actions[0];
    const rawAction = decision?.action ?? 'none';
    if (rawAction === 'compact' || rawAction === 'abort') {
      runCtx.forceCompact = true;
    }
    const alertAction =
      rawAction === 'abort' ? 'abort' : rawAction === 'compact' ? 'compact' : 'warn';
    if (rawAction === 'none' || rawAction === runCtx.lastBudgetAction) return;
    runCtx.lastBudgetAction = rawAction;
    this.emit(runCtx.sessionId, {
      kind: 'budget.alert',
      runId: runCtx.runId,
      action: alertAction,
      message: `预算使用 ${(report.usageRatio * 100).toFixed(0)}%（${report.used}/${windowTokens} tokens）`,
    });
  }

  private resolveWindowTokens(sessionId: SessionId): number {
    const configured = this.deps.windowTokens;
    const value = typeof configured === 'function' ? configured(sessionId) : configured;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
      return DEFAULT_WINDOW_TOKENS;
    }
    return Math.floor(value);
  }

  private needsCompaction(runCtx: RunContext): boolean {
    const budget = historyBudgetFor({
      windowTokens: runCtx.windowTokens,
      fixedTokens: runCtx.fixedContextTokens,
    });
    const trigger = runCtx.forceCompact ? Math.floor(budget * 0.75) : budget;
    return countLlmMessagesTokens(runCtx.messageLog) > trigger;
  }

  /**
   * §2A：连续压缩惩罚只反映「短期内反复压缩」。
   *   本轮没有触发压缩、且距上次压缩已过 COMPACTION_STREAK_RESET_TURNS 轮
   *   → 上下文已经稳定，把 streak 清零，让下一次压缩回到较温和的首次目标，
   *   而不是一直沿用更狠的重复目标。
   */
  private maybeResetCompactionStreak(runCtx: RunContext, turnIndex: number): void {
    if (runCtx.compactionStreak === 0 || runCtx.lastCompactTurn === null) return;
    if (turnIndex - runCtx.lastCompactTurn < COMPACTION_STREAK_RESET_TURNS) return;
    runCtx.compactionStreak = 0;
  }

  private async maybeCompactContext(runCtx: RunContext, turnIndex: number): Promise<LlmMessage[]> {
    const log = runCtx.messageLog;
    const windowTokens = runCtx.windowTokens;
    const keepRecentTurns = this.deps.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS;
    // §2A 迟滞：把「连续压缩次数」和「距上次压缩的轮次」传给压缩器，
    //   由它决定跳过本次 / 压得更狠，避免「压完立刻回涨再压」的抖动。
    const turnsSinceCompaction =
      runCtx.lastCompactTurn === null ? undefined : turnIndex - runCtx.lastCompactTurn;
    let result: Awaited<ReturnType<typeof compactContext>> = null;
    try {
      result = await compactContext({
        messages: log,
        windowTokens,
        fixedTokens: runCtx.fixedContextTokens,
        keepRecentTurns,
        sessionId: runCtx.sessionId,
        runId: runCtx.runId,
        force: runCtx.forceCompact,
        compactionStreak: runCtx.compactionStreak,
        ...(turnsSinceCompaction !== undefined ? { turnsSinceCompaction } : {}),
        ...(this.deps.contextCompaction ? { hooks: this.deps.contextCompaction } : {}),
      });
    } catch {
      return log;
    }
    if (result === null) return log;
    runCtx.forceCompact = false;
    runCtx.compactionStreak += 1;
    runCtx.lastCompactTurn = turnIndex;
    // §gate-compaction-fix：让 read-tracker 的「读取区间」失效（失败不阻塞压缩）
    try {
      this.deps.onContextCompacted?.(runCtx.sessionId);
    } catch {
      // §0.1 hard rule 10：副作用失败不影响压缩结果
    }
    const factCount = result.preservedFacts.length;
    // §7.3：压缩会丢弃原始对话 —— 把「不可遗忘事实」先回填工作记忆，
    //   否则下一轮注入视图里再也看不到这些结论。
    this.backfillCompactionFacts(runCtx.sessionId, result.preservedFacts);
    this.emit(runCtx.sessionId, {
      kind: 'context.compacted',
      runId: runCtx.runId,
      fromTokens: result.fromTokens,
      toTokens: result.toTokens,
      level: result.level,
      ...(factCount > 0 ? { preservedFactCount: factCount } : {}),
    });
    void this.appendEvent(runCtx.sessionId, {
      type: 'context.compacted',
      runId: runCtx.runId,
      fromTokens: result.fromTokens,
      toTokens: result.toTokens,
      producedLevel: result.level,
      ...(factCount > 0 ? { preservedFactCount: factCount } : {}),
      at: this.deps.now(),
    }).catch(() => undefined);
    runCtx.messageLog = result.messages;
    return result.messages;
  }

  /**
   * §7.3 / M3-08：把压缩摘要产出的 PreservedFact 回填到工作记忆。
   *   尽力而为：未注入 workingMemory / 无事实 / 写入失败都不影响压缩后的主链路。
   */
  private backfillCompactionFacts(sessionId: SessionId, facts: readonly PreservedFact[]): void {
    if (!this.deps.workingMemory || facts.length === 0) return;
    try {
      backfillPreservedFacts(this.deps.workingMemory, { sessionId, facts });
    } catch {
      // §0.1 硬规则 10：回填失败只丢观察数据，不阻断 run
    }
  }

  // [PROGRESS §82] / ADR-0064 / §34.4.1 L3.3：OverflowHealer 入口。
  //   与每轮压缩共用 compactContext：应急时强制压缩（keepRecentTurns=2），
  //   外部化 + L1 摘要 + 硬丢弃三级依次执行；无可压缩区间时保留原 log 重试一次。
  private async maybeHealOverflow(
    sessionId: SessionId,
    runId: RunId,
    log: LlmMessage[],
    _overflow: { httpStatus: number; providerMessage: string },
    signal: AbortSignal,
  ): Promise<
    | { kind: 'healed'; messageLog: LlmMessage[] }
    | { kind: 'skipped' }
    | { kind: 'failed'; reason: string }
  > {
    if (this.deps.overflowHealer?.disabled) return { kind: 'skipped' };
    const maxRetries = this.deps.overflowHealer?.maxRetries ?? 1;

    // 启用 noise 抑制：每次 overflow 重试之前把计数 +1，超过 maxRetries 放弃。
    //   简单实现：本卡暂用 per-call 计数（orchestrator 字段 this），caller 可传 maxRetries=0
    //   表示禁用 heal（仅记账）。
    if (maxRetries <= 0) {
      return { kind: 'skipped' };
    }

    const runCtx = this.runCtxs.get(runId);
    const overflowCount = (runCtx?.overflowRetryCount ?? 0) + 1;
    if (runCtx) runCtx.overflowRetryCount = overflowCount;
    if (overflowCount > maxRetries) {
      return { kind: 'failed', reason: `overflow 自愈重试次数 > ${maxRetries}` };
    }
    if (signal.aborted) {
      return { kind: 'failed', reason: 'signal aborted during heal' };
    }

    const before = countLlmMessagesTokens(log);
    let healed: Awaited<ReturnType<typeof compactContext>> = null;
    try {
      healed = await compactContext({
        messages: log,
        windowTokens: runCtx?.windowTokens ?? DEFAULT_WINDOW_TOKENS,
        fixedTokens: runCtx?.fixedContextTokens ?? 0,
        keepRecentTurns: 2,
        sessionId,
        runId,
        force: true,
        ...(this.deps.contextCompaction ? { hooks: this.deps.contextCompaction } : {}),
      });
    } catch (e) {
      return {
        kind: 'failed' as const,
        reason: `context compact 异常：${(e as Error).message}`,
      };
    }

    if (healed === null) {
      // 没有可安全压缩的区间：重试一次（可能只是 endpoint 报错），仍保持原 messageLog
      this.emit(sessionId, {
        kind: 'context.compacted',
        runId,
        fromTokens: before,
        toTokens: before,
        level: 1,
      });
      return { kind: 'healed', messageLog: log };
    }

    if (healed.messages.length === 0) {
      return { kind: 'failed', reason: 'heal 后 messageLog 为空' };
    }

    // §7.3：应急压缩同样会硬丢历史 —— 回填事实后再继续
    const healedFactCount = healed.preservedFacts.length;
    this.backfillCompactionFacts(sessionId, healed.preservedFacts);

    this.emit(sessionId, {
      kind: 'context.compacted',
      runId,
      fromTokens: healed.fromTokens,
      toTokens: healed.toTokens,
      level: healed.level,
      ...(healedFactCount > 0 ? { preservedFactCount: healedFactCount } : {}),
    });

    return { kind: 'healed', messageLog: healed.messages };
  }

  private buildAssistantLlmMessage(
    fullText: string,
    toolCalls: ReadonlyArray<{ id: ToolCallId; name: string; args: unknown }>,
  ): LlmMessage {
    const role = 'assistant' as const;
    if (toolCalls.length === 0) {
      return { role, content: fullText };
    }
    return {
      role,
      content: fullText,
      toolCalls: toolCalls.map((c) => ({
        id: c.id,
        name: c.name,
        args: c.args,
      })),
    };
  }

  /**
   * §empty-guard §human-input-ordering：定位某条 tool 结果在 messageLog 中的正确插入位置。
   *   规则：找到最后一个声明了该 toolCallId 的 assistant(tool_calls)，把结果插到
   *   「它前面那些已产出结果的兄弟调用」之后 —— 保证 tool 结果顺序与 tool_calls 声明顺序一致。
   *   找不到声明者（例如已被压缩删除）时退回追加到末尾，避免 resume 直接抛错。
   */
  private findToolResultInsertIndex(log: ReadonlyArray<LlmMessage>, toolCallId: string): number {
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const m = log[i];
      if (m?.role !== 'assistant' || !m.toolCalls || m.toolCalls.length === 0) continue;
      const idx = m.toolCalls.findIndex((c) => String(c.id) === toolCallId);
      if (idx < 0) continue;
      // 该 assistant 之后连续的 tool 结果（正常情况下就是同一轮的全部结果）
      const present = new Set<string>();
      let j = i + 1;
      while (j < log.length && log[j]?.role === 'tool') {
        present.add(String(log[j]?.toolCallId ?? ''));
        j += 1;
      }
      let prior = 0;
      for (let k = 0; k < idx; k += 1) {
        const c = m.toolCalls[k];
        if (c && present.has(String(c.id))) prior += 1;
      }
      return i + 1 + prior;
    }
    return log.length;
  }

  // J-2 / ADR-0033 · L2.3：顺序不变量校验。
  //   真 LLM（OpenAI / Anthropic）硬要求：每条 role:'tool' 必须由一条
  //   assistant(tool_calls) 触发，且 toolCallId 与该 assistant.toolCalls 一一对应。
  //   同一条 assistant 可触发多条 tool_call（并行调用场景：一条 assistant(tool_calls)
  //   后连续多条 role:'tool' 消息均合法）。我们用 push-time 检查不变量，比事后
  //   provider 报 400 更友好；后续 L2.5「工具失败反馈」在此基础上扩展。
  //   校验逻辑：从 log 末尾向前回溯，找到最近的 assistant(tool_calls)，
  //   校验 next.toolCallId ∈ 该 assistant.toolCalls。
  private assertInvariantBeforePush(log: ReadonlyArray<LlmMessage>, next: LlmMessage): void {
    if (next.role !== 'tool') return;
    if (!next.toolCallId) {
      throw new Error(
        'messageLog invariant violated: role:tool message is missing toolCallId — ' +
          'every tool result must reference the assistant tool_call that triggered it',
      );
    }
    // 从末尾向前回溯最近的 assistant(tool_calls) 消息
    let trigger: LlmMessage | undefined;
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const m = log[i];
      if (!m) continue;
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        trigger = m;
        break;
      }
    }
    if (!trigger?.toolCalls) {
      throw new Error(
        'messageLog invariant violated: role:tool must be triggered by a preceding assistant(tool_calls) message; ' +
          `got last.role=${log[log.length - 1]?.role ?? 'undefined'}`,
      );
    }
    const matched = trigger.toolCalls.some((c) => c.id === next.toolCallId);
    if (!matched) {
      throw new Error(
        'messageLog invariant violated: role:tool.toolCallId does not match any preceding assistant(tool_calls).id; ' +
          `toolCallId=${next.toolCallId}, triggerAssistantToolCallIds=[${trigger.toolCalls
            .map((c) => c.id)
            .join(',')}]`,
      );
    }
  }

  // J-2 / ADR-0033 · L2.2：构造 role:'tool' 消息（含 toolCallId + name）。
  //   ADR-0091：可选 parts 携带图片（attachToolImages 门控开启时），provider 侧透传。
  private buildToolResultLlmMessage(
    toolCallId: ToolCallId,
    name: string,
    text: string,
    parts?: LlmMessagePart[],
  ): LlmMessage {
    return {
      role: 'tool',
      content: text,
      toolCallId,
      name,
      ...(parts !== undefined && parts.length > 0 ? { parts } : {}),
    };
  }

  // J-1 / ADR-0033 · L0.2：默认 Session（runtime 在 L0.4 注入真 session 后废弃）。
  //   必需字段全填合法值（类型断言在所难免——stub 阶段不写 SQLite 即可）。
  private makeStubSession(sessionId: SessionId): Session {
    const now = this.deps.now();
    return {
      id: sessionId,
      title: 'stub-session',
      workspaceRoot: '',
      profileId: 'default',
      // [PROGRESS §84] / ADR-0066 — stub session 的 projectKey 仅占位
      //   本函数仅在 L0.2 stub 阶段被调；L0.4+ 注入真 session 时不再走此路径
      projectKey: '' as ProjectKeyId,
      activeSkill: null,
      // §19 M5+ / v1.92+ Models-rescue：activeModelId stub 占位（null）
      activeModelId: null,
      status: 'idle' as Session['status'],
      parentSessionId: null,
      createdAt: now,
      updatedAt: now,
      lastEventSeq: 0,
      budget: {
        maxTokensPerRun: null,
        maxCostUsdPerRun: null,
        maxTokensPerSession: null,
        maxCostUsdPerSession: null,
        maxToolCallsPerRun: null,
        maxWallClockMsPerRun: null,
        onExceed: 'warn',
      },
      totals: { ...EMPTY_RUN_USAGE, byRole: {} as never },
      tags: [],
    };
  }

  // §5.2 / R03：流式 tool_calls 分片按 index 归并——id/name 通常只在首片出现，
  //   args 以 JSON 片段逐片到达，需先拼接再解析
  private async consumeChatStream(
    sessionId: SessionId,
    runId: RunId,
    req: LlmRequest,
    signal: AbortSignal,
    toolCalls: ToolCallDraft[],
  ): Promise<{
    fullText: string;
    /** 本轮推理模型的思维链文本（reasoning_delta 累加）；普通模型为空串 */
    fullReasoning: string;
    finishReason: StreamFinishReason;
    /**
     * §empty-guard：是否收到过 provider 的正常结束标记（type==='finish'）。
     *   `finishReason` 初值就是 'stop'，没有这个信号无法区分「正常 stop」和「流被截断/上游空响应」。
     */
    sawFinishChunk: boolean;
    /** §empty-guard：收到的增量 chunk 数（text/reasoning/tool_call）；>0 表示确有输出。 */
    sawDeltaChunks: number;
    overflowDetected?: { httpStatus: number; providerMessage: string };
    /**
     * §provider-error-diag：provider 返回 `finishReason==='error'` 时的原始诊断信息。
     *   无论状态码是多少都保留 —— 旧实现只在 400/413 时留存，导致 401 / 429 / 5xx
     *   以及「400 但文案不匹配 overflow 正则」的场景全部丢失证据，日志里只剩一句
     *   「provider 返回 error finish reason」，只能靠猜。
     */
    providerError?: { httpStatus?: number; providerMessage?: string };
    /** §Cost-fix：本轮 LLM 调用累加出的 usage；runLoop 用它做 per-run 累加。 */
    usage: {
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      costUsd: number;
      // §Reasoning-fix：推理模型思维链 token；普通模型 undefined
      reasoningTokens?: number;
    };
  }> {
    let finishReason: StreamFinishReason = 'stop';
    let fullText = '';
    let fullReasoning = '';
    // §empty-guard：流完整性信号
    let sawFinishChunk = false;
    let sawDeltaChunks = 0;
    let overflowHttpStatus: number | undefined;
    let overflowProviderMessage: string | undefined;
    // §provider-error-diag：error finish 的原始诊断（任意状态码都留）
    let providerError: { httpStatus?: number; providerMessage?: string } | undefined;
    const argsBuffers: string[] = [];

    // §19 M5-17 / ADR-0051：本轮 llm.call span（自动 child of 当前 active span）
    //   end 时 setToken / setCost（usage chunk 拿到才设）
    const llmSpan = this.deps.tracer?.startSpan('llm.call', {
      kind: 'llm',
      attrs: {
        sessionId,
        runId,
        role: req.role,
        // LlmRequest 没有顶层 modelId；§15.2 §3818 name 形如 'llm.call' 已隐含模型类型
        // 详细 modelId 在 usage chunk 拿到后由 setAttr 写入（§0.1 硬规则 5 类型严格）
        model: 'unknown',
      },
    });
    // 累计本轮 token / cost（usage chunk 可能不发；缺省 0 不写）
    let accPrompt = 0;
    let accCompletion = 0;
    let accCached = 0;
    let accCost = 0;
    let accReasoning = 0; // §Reasoning-fix：推理模型（DeepSeek-R1 / o1 / MiniMax-Reasoner）思维链 token
    let ttftMs: number | null = null;
    const llmStartMs = Date.now();

    try {
      // §run-watchdog：给本轮流式响应套首包 / 帧间空闲超时。
      //   上游（模型 / 网关 / 代理）如果「连接还在但不再下发任何数据」，
      //   旧实现会永远挂在 reader.read()，run 停在 llm_stream 不结束，
      //   会话级输入队列也只能一直排队 —— 这就是「卡断后再发消息没反应」。
      //   超时后先 abort 底层请求（provider 已把 signal 透传给 undici），
      //   再抛 LlmStreamStalledError → run 以 failed 收尾 → 队列继续消费。
      const watchdogTimeouts = resolveStreamWatchdogTimeouts();
      const chatStream = withStreamWatchdog(this.deps.chat(req), {
        firstChunkMs: watchdogTimeouts.firstChunkMs,
        idleMs: watchdogTimeouts.idleMs,
        signal,
        onStall: () => {
          // 复用 run 自己的 AbortController：abort 会同时断开 HTTP 连接；
          //   随后抛出的 LlmStreamStalledError 优先于 signal.aborted 的
          //   interrupted 收尾路径，run 仍会落 failed。
          this.aborts.get(runId)?.abort('llm_stalled');
        },
      });
      for await (const chunk of chatStream) {
        if (signal.aborted) break;
        if (chunk.type === 'text_delta') {
          fullText += chunk.text;
          sawDeltaChunks += 1;
          if (ttftMs === null) ttftMs = Date.now() - llmStartMs;
          this.emit(sessionId, {
            kind: 'text.delta',
            runId,
            messageId: this.makeMessageId(),
            text: chunk.text,
          });
        } else if (chunk.type === 'reasoning_delta') {
          // §Reasoning-UI：推理模型的思维链单独成流，不再静默丢弃。
          //   - 实时：emit reasoning.delta → renderer 只更新「思考尾巴 / 折叠块」，
          //     不进入正文；
          //   - 落库：本轮结束后随 assistant message 的 reasoning part 持久化，
          //     重启 / 切会话仍可回看。
          fullReasoning += chunk.text;
          sawDeltaChunks += 1;
          this.emit(sessionId, { kind: 'reasoning.delta', runId, text: chunk.text });
        } else if (chunk.type === 'tool_call_delta') {
          applyToolCallDelta(chunk, toolCalls, argsBuffers);
          sawDeltaChunks += 1;
        } else if (chunk.type === 'finish') {
          sawFinishChunk = true;
          const mapped = mapFinishReason(chunk.finishReason);
          if (mapped) finishReason = mapped;
          // [PROGRESS §82] / ADR-0064 / §34.4.1 L3.3：finish chunk 内识别 overflow
          //   （httpStatus=400/413 + providerMessage 匹配 §6.6 正则 `(context|token).
          //   *(length|exceed|limit)`）。runner orchestrator 之后会用这个判定
          //   是否调 OverflowHealer.healOverflow（自愈 5 步）。
          if (chunk.finishReason === 'error') {
            // §provider-error-diag：无条件留存，供 runLoop 拼进 error 事件
            providerError = {
              ...(typeof chunk.httpStatus === 'number' ? { httpStatus: chunk.httpStatus } : {}),
              ...(typeof chunk.providerMessage === 'string'
                ? { providerMessage: chunk.providerMessage }
                : {}),
            };
            if (chunk.httpStatus === 400 || chunk.httpStatus === 413) {
              overflowHttpStatus = chunk.httpStatus;
              overflowProviderMessage = chunk.providerMessage;
            }
          }
        } else if (chunk.type === 'usage') {
          recordUsageChunk(this.deps.usageRepo, sessionId, runId, req, chunk);
          accPrompt = chunk.usage.promptTokens;
          accCompletion = chunk.usage.completionTokens;
          accCached = chunk.usage.cachedPromptTokens;
          accCost = chunk.usage.costUsd;
          // §Reasoning-fix：读 chunk.usage.reasoningTokens；普通模型 undefined → 不累加
          accReasoning = chunk.usage.reasoningTokens ?? 0;
          if (ttftMs === null) ttftMs = chunk.usage.ttftMs;
        }
      }
      finalizeToolCallArgs(toolCalls, argsBuffers);
      // 收尾 llm.call span
      if (llmSpan) {
        try {
          llmSpan.setAttr('finishReason', finishReason);
          if (accPrompt > 0 || accCompletion > 0) {
            llmSpan.setToken({ prompt: accPrompt, completion: accCompletion, cached: accCached });
          }
          if (accCost > 0) llmSpan.setCost(accCost);
          if (ttftMs !== null) llmSpan.setAttr('ttftMs', ttftMs);
          llmSpan.end(signal.aborted ? 'denied' : 'ok');
        } catch {
          // §0.1 硬规则 10：失败不抛
        }
      }
      // [PROGRESS §82] / ADR-0064 / §34.4.1 L3.3：把 overflow 上下文透传给 caller。
      if (
        finishReason === 'error' &&
        overflowHttpStatus !== undefined &&
        // §6.6 触发模式：(context|token) + (length|exceed|limit)；不匹配视为普通错误
        //   走 catch / 抛错路径（§0.4 fail-loud 而非静默触发 heal）。
        isOverflowProviderMessage(overflowProviderMessage ?? '')
      ) {
        return {
          fullText,
          fullReasoning,
          finishReason,
          sawFinishChunk,
          sawDeltaChunks,
          overflowDetected: {
            httpStatus: overflowHttpStatus,
            providerMessage: overflowProviderMessage ?? '',
          },
          ...(providerError ? { providerError } : {}),
          // §Cost-fix：overflow 路径仍返回 usage（已累加的 acc 值），便于 runLoop 聚合
          usage: {
            promptTokens: accPrompt,
            completionTokens: accCompletion,
            cachedTokens: accCached,
            costUsd: accCost,
            ...(accReasoning > 0 ? { reasoningTokens: accReasoning } : {}),
          },
        };
      }
      return {
        fullText,
        fullReasoning,
        finishReason: resolveEffectiveFinishReason(finishReason, toolCalls),
        sawFinishChunk,
        sawDeltaChunks,
        ...(providerError ? { providerError } : {}),
        usage: {
          promptTokens: accPrompt,
          completionTokens: accCompletion,
          cachedTokens: accCached,
          costUsd: accCost,
          ...(accReasoning > 0 ? { reasoningTokens: accReasoning } : {}),
        },
      };
    } catch (e) {
      // 异常路径也要 end span
      if (llmSpan) {
        try {
          llmSpan.recordException(e);
          llmSpan.end('error');
        } catch {
          /* noop */
        }
      }
      throw e;
    }
  }

  private async appendRunCompletedEvent(
    sessionId: SessionId,
    runId: RunId,
    toolCallCount: number,
    startMs: number,
    // §Cost-fix：run 级 usage（来自 runLoop 跨轮累加）。缺省 0 时仍写旧"零值"语义，
    //   不破坏 history 回放兼容（老 event 序列里 appendEvent 收到的也是 0）。
    runUsage: {
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      costUsd: number;
      reasoningTokens?: number;
    },
    status: RunStatus = 'completed',
    llmCalls = 1,
  ): Promise<void> {
    const totalTokens = runUsage.promptTokens + runUsage.completionTokens;
    await this.appendEvent(sessionId, {
      type: 'run.completed',
      runId,
      status,
      usage: {
        promptTokens: runUsage.promptTokens,
        completionTokens: runUsage.completionTokens,
        cachedTokens: runUsage.cachedTokens,
        totalTokens,
        costUsd: runUsage.costUsd,
        llmCalls,
        toolCalls: toolCallCount,
        durationMs: Date.now() - startMs,
        byRole: emptyByRole(),
        // §Reasoning-fix：持久化 reasoningTokens；普通模型 → 不写这字段（避免历史污染）
        ...(runUsage.reasoningTokens && runUsage.reasoningTokens > 0
          ? { reasoningTokens: runUsage.reasoningTokens }
          : {}),
      },
      at: this.deps.now(),
    });
    // ADR-0085 / P2-3：累加 session.totals_json。
    //   原 bug：appendRunCompletedEvent 只写 run.completed 事件（usage_record 表），
    //   session.totals_json 永不变（renderer DashboardV2 读这个字段 → 永远显示 0）。
    //   修法：取原 session.totals，累加本 run 的 usage，再 updateTotals。
    //   §0.1 hard rule 10：sessionRepo 未注入 / 抛错时降级为只写 event。
    if (this.deps.sessionRepo) {
      try {
        const cur = this.deps.sessionRepo.getById(sessionId);
        if (cur) {
          const merged: Session['totals'] = {
            promptTokens: cur.totals.promptTokens + runUsage.promptTokens,
            completionTokens: cur.totals.completionTokens + runUsage.completionTokens,
            cachedTokens: cur.totals.cachedTokens + runUsage.cachedTokens,
            totalTokens: cur.totals.totalTokens + totalTokens,
            costUsd: cur.totals.costUsd + runUsage.costUsd,
            llmCalls: cur.totals.llmCalls + 1,
            toolCalls: cur.totals.toolCalls + toolCallCount,
            durationMs: cur.totals.durationMs + (Date.now() - startMs),
            byRole: cur.totals.byRole, // §0.1 简化：本卡只累顶层，byRole 留待 P2-3.1
            ...(runUsage.reasoningTokens && runUsage.reasoningTokens > 0
              ? {
                  reasoningTokens: (cur.totals.reasoningTokens ?? 0) + runUsage.reasoningTokens,
                }
              : cur.totals.reasoningTokens !== undefined
                ? { reasoningTokens: cur.totals.reasoningTokens }
                : {}),
          };
          this.deps.sessionRepo.updateTotals(sessionId, merged);
        }
      } catch {
        // §0.1 hard rule 10：totals 回写失败不阻塞 run 收尾
      }
    }
  }

  /**
   * M3-12 run-end reflect 流程入口：
   *   1. 用 ReflectCoordinator 抽取候选 → 调 memory.reflect 落地
   *   2. emit memory.updated 事件
   *   3. 失败/超时降级，不影响 run 主链路
   *
   * v1.84 §B（修 reflection scope）：把 caller 提供的 projectKey/userId 透传给
   *   buildReflectCandidates → collectExplicitCandidates，确保反射写入的 memory
   *   带正确 scope（否则 v1.84 的 fail-closed recall 会让它们彻底不可见）。
   */
  private async runEndReflect(
    input: StartInput,
    runId: RunId,
    messages: ReadonlyArray<{ role: 'user' | 'assistant' | 'system' | 'tool'; content: string }>,
  ): Promise<void> {
    if (!this.deps.memory) return;
    const sessionId = input.sessionId;
    // §7.6 reflect 流程：scope 默认按当前 session 的 projectKey/userId
    const reflectCtx: ReflectContext = {
      runId,
      sessionId,
      candidates: this.buildReflectCandidates(
        messages,
        runId,
        input.reflectProjectKey,
        input.reflectUserId,
      ),
    };
    try {
      const written = await this.deps.memory.reflect(reflectCtx);
      // 二次查 promoted（pattern_mining 自动 promote）
      const promoted = this.deps.memory
        .list({ status: ['active', 'pinned'] })
        .filter((e) => written.some((w) => w.id === e.id && w.status === 'candidate'));
      void promoted;
      // emit memory.updated 事件（与 contracts 对齐）
      this.deps.publish({
        kind: 'memory.updated',
        entries: written.map((e) => ({
          id: String(e.id),
          layer: e.layer,
          kind: String(e.kind),
          content: e.content,
        })),
      });
    } catch {
      // reflect 失败不影响 run 主链路
    }
  }

  /**
   * M3-12：从本 run 消息流构建 ReflectContext.candidates
   *   简单关键字扫描（与 MemoryExtractor 默认规则对齐），后续 M5-22 接 LLM classifier
   */
  private buildReflectCandidates(
    messages: ReadonlyArray<RunMessage>,
    runId: RunId,
    // v1.84 §B：reflect 写入的 memory scope（来自 StartInput.reflectProjectKey/UserId）
    reflectProjectKey?: string,
    reflectUserId?: string,
  ): ReflectContext['candidates'] {
    const recent = messages.filter((m) => m.role === 'user' || m.role === 'assistant').slice(-20);
    const out: ReflectContext['candidates'] = [];
    const seen = new Set<string>();
    const reflectScope: { projectKey?: string; userId?: string } = {
      ...(reflectProjectKey !== undefined ? { projectKey: reflectProjectKey } : {}),
      ...(reflectUserId !== undefined ? { userId: reflectUserId } : {}),
    };
    for (const m of recent) {
      collectExplicitCandidates(m, runId, seen, out, reflectScope);
    }
    return out;
  }

  private async executeTools(
    input: StartInput,
    runId: RunId,
    calls: ToolCallDraft[],
    signal: AbortSignal,
    turnIndex: number,
    messageLog: LlmMessage[],
    sessionId: SessionId,
  ): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot(input);
    for (const c of calls) {
      if (signal.aborted) break;

      // §19 M5-17 / ADR-0051：每个 tool_call 一个 span（tool.exec / kind=tool）
      const toolSpan = this.deps.tracer?.startSpan('tool.exec', {
        kind: 'tool',
        attrs: {
          sessionId,
          runId,
          toolName: c.name ?? 'unknown',
          toolCallId: c.id ?? '',
        },
      });
      let toolStatus: 'ok' | 'error' | 'denied' = 'ok';

      try {
        // J-2 / ADR-0033 · L2.2：executeToolCall 返回 tool_result 字符串文本（inline 路径）；
        //   push 进 messageLog 让下一轮 LLM 看到。每个 tool_call 必须有对应 role:'tool' 消息。
        const outcome = await this.executeToolCall(
          input.sessionId,
          runId,
          c,
          signal,
          workspaceRoot,
          turnIndex,
        );
        // §19 M5-17：工具失败是 Result err（不抛异常），旧版 finally 永远拿到初始 'ok'，
        //   导致 trace 里 3456 个 tool span 全是 ok、失败率恒为 0。这里把 pipeline 状态
        //   回传到 span，并带上 errorCode / toolErrorCode 供后续排查。
        if (outcome.status !== 'ok') {
          toolStatus = outcome.status;
          if (toolSpan) {
            try {
              if (outcome.errorCode) toolSpan.setAttr('errorCode', outcome.errorCode);
              if (outcome.toolErrorCode) {
                toolSpan.setAttr('toolErrorCode', outcome.toolErrorCode);
              }
            } catch {
              /* §0.1 硬规则 10：span 属性失败不影响主流程 */
            }
          }
        }
        const toolResultText = outcome.text;
        if (toolResultText !== null) {
          const toolMsg = this.buildToolResultLlmMessage(
            c.id,
            c.name,
            toolResultText,
            outcome.parts,
          );
          this.assertInvariantBeforePush(messageLog, toolMsg);
          messageLog.push(toolMsg);
        }
      } catch (e) {
        toolStatus = 'error';
        if (toolSpan) {
          try {
            toolSpan.recordException(e);
          } catch {
            /* §0.1 硬规则 10 */
          }
        }
        throw e;
      } finally {
        if (toolSpan) {
          try {
            toolSpan.end(toolStatus);
          } catch {
            /* §0.1 硬规则 10 */
          }
        }
      }
    }
    void sessionId;
  }

  // §10.2：工具缺失是可恢复错误——落 error.occurred 事件 + 广播 error 事件，
  //   但不中断本 run（模型下一轮可自行纠正）
  private async emitToolNotFound(sessionId: SessionId, runId: RunId, name: string): Promise<void> {
    const message = `tool not found: ${name}`;
    await this.appendEventAndEmit(
      sessionId,
      {
        type: 'error.occurred',
        runId,
        code: 'E_TOOL_NOT_FOUND',
        retryable: false,
        message,
        at: this.deps.now(),
      },
      {
        kind: 'error',
        runId,
        code: 'E_TOOL_NOT_FOUND',
        message,
        userMessage: `模型请求了未注册的工具 ${name}，本次调用已跳过`,
        retryable: false,
      },
    );
  }

  private async executeToolCall(
    sessionId: SessionId,
    runId: RunId,
    c: ToolCallDraft,
    signal: AbortSignal,
    workspaceRoot: string,
    turnIndex: number,
  ): Promise<ToolCallOutcome> {
    const tool = this.deps.tools.get(c.name);
    if (!tool) {
      // J-2 / ADR-0033 · L2.2（2026-11-17 修订）：tool 不存在时**必须**回灌配对的
      //   role:'tool' 消息 —— OpenAI 协议要求 assistant.tool_calls 的每个 call 后紧跟
      //   同 toolCallId 的 tool 消息；缺配对时 MiniMax 直接 400（invalid params, tool
      //   call result does not follow tool call (2013)），OpenAI 官方端同样拒绝。
      //   旧注释「不回灌避免污染 schema」方向反了：真正破坏协议的是「有 tool_calls
      //   无 tool 结果」——与 3548 行 ask_user 顺序修复同族问题。
      //   error.occurred / kind:error 照旧广播；错误文本进 tool 消息让模型下一轮自行纠正。
      await this.emitToolNotFound(sessionId, runId, c.name);
      return {
        text: `工具未注册：${c.name}（本次调用已跳过）。请改用本轮请求 tools 列表中实际存在的工具。`,
        status: 'error',
        errorCode: 'E_TOOL_NOT_FOUND',
      };
    }
    // ADR-0085 / P1-4：precondition-gate 提前检查。
    //   - 不阻断工具调用（工具内部已实现 read-first 等深度校验）；
    //   - 但对「同一文件重复 read」「同 args 上一轮失败」两类明显浪费直接阻断。
    //   - §0.1 hard rule 10：gate 抛错降级为放行。
    const gate = this.deps.preconditionGate;
    if (gate) {
      try {
        const decision = gate.check({
          sessionId,
          runId,
          toolName: c.name,
          args: c.args,
          workspaceRoot,
        });
        if (!decision.allowed) {
          // ADR-0085 / P1-4：阻断时不弹 error，而是把 hint 当 tool result 返回给 LLM。
          //   - emit tool.call.requested + tool.call.completed（isError=true）让事件流可观测
          //   - 返回 hint 文本，下一轮 LLM 看到并改正
          const tcid = newToolCallId();
          await this.appendEventAndEmit(
            sessionId,
            {
              type: 'tool.call.requested',
              toolCallId: tcid,
              runId,
              name: c.name,
              input: c.args,
              at: this.deps.now(),
            },
            {
              kind: 'tool.call.started',
              runId,
              toolCallId: tcid,
              name: c.name,
              args: c.args,
              tier: tool.manifest.permission,
            },
          );
          await this.appendEventAndEmit(
            sessionId,
            {
              type: 'tool.call.completed',
              toolCallId: tcid,
              // §Run-process：带上 runId → 落库时 run_id 列不再为 NULL，
              //   历史回放能还原工具结果，「运行过程」也能按 run 懒加载。
              runId,
              result: { kind: 'inline', text: decision.hint },
              isError: true,
              durationMs: 0,
              at: this.deps.now(),
            },
            {
              kind: 'tool.call.completed',
              runId,
              toolCallId: tcid,
              result: { kind: 'inline', text: decision.hint },
              isError: true,
              durationMs: 0,
            },
          );
          return { text: decision.hint, status: 'error', errorCode: 'E_PRECONDITION_BLOCKED' };
        }
      } catch {
        // §0.1 hard rule 10：gate 抛错降级为放行（让工具内部校验继续）
      }
    }

    const tcid = newToolCallId();
    // M5-02：before_dangerous 时机 — 危险工具调用前 capture
    if (tool.manifest.permission === 'destructive') {
      const targets = this.extractDangerTargets(c.args);
      void this.deps.snapshotTiming?.onDangerousTool(
        {
          sessionId,
          runId,
          workspaceRoot: this.getWorkspaceRoot({ sessionId, workspaceRoot: '' }),
        },
        targets,
      );
    }
    await this.appendEventAndEmit(
      sessionId,
      {
        type: 'tool.call.requested',
        toolCallId: tcid,
        runId,
        name: c.name,
        input: c.args,
        at: this.deps.now(),
      },
      {
        kind: 'tool.call.started',
        runId,
        toolCallId: tcid,
        name: c.name,
        args: c.args,
        tier: tool.manifest.permission,
      },
    );
    const out = await this.deps.pipeline.run({
      tool,
      args: c.args,
      ctx: {
        sessionId,
        runId,
        toolCallId: tcid,
        // P0：memory_* 工具的默认 scope（projectKey / userId）。
        //   缺省时按 workspaceRoot 派生，避免 memory_recall / memory_write 只拿到 sessionId。
        memoryScope: this.runCtxs.get(runId)?.memoryScope ?? {
          projectKey: deriveProjectKeyId(workspaceRoot),
          userId: 'local',
        },
        // P0-3 / ADR-0032：ctx.workspaceRoot 用 start() 时的 workspaceRoot（之前硬编码 ''，
        //   导致 write_file 等工具有相对路径 resolve 到 process.cwd()，与 read_file
        //   实际文件路径不一致，read-first 校验误判为「未读」并 deny）。
        workspaceRoot,
        signal,
        // A-1 / ADR-0022：tools 装配面（retrieval / memory / working / shadowGit 等）
        //   由 OrchestratorDeps.services 注入；runtime（M1-21）保证关键面已挂上。
        //   未注入时退化为「全部 unknown」的兜底，让工具按 §0.4 显式抛错。
        services: this.deps.services ?? EMPTY_SERVICES,
        emit: () => undefined,
        // §human-input：把 ctx.requestPermission 接到 humanInput 桥；ask_user 工具
        //   调它时真挂起等 IPC 答案；其它工具（非 ask_user）走旧 allow 兜底。
        //   修前注释里写的「return allow 立即返回」是 §M1-13 早期 ask_user 没接 human
        //   input 时的占位；现在桥已实现，去掉该占位。
        // §human-input：同时传 LLM 的 c.id（assistant 消息的 tool_calls[i].id），
        //   resumeHuman push role:'tool' 时用这个 id 才能匹配 invariant 检查。
        requestPermission: (detail: unknown) =>
          this.forwardRequestPermission({
            runId,
            toolName: c.name,
            toolCallId: tcid,
            llmToolCallId: c.id,
            args: c.args,
            detail,
          }),
        logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
        budget: this.runCtxs.get(runId)?.remainingBudget ?? {
          remainingTokens: 0,
          remainingMs: 0,
        },
        startTime: Date.now(),
      },
    });
    // §human-input：ask_user 走 forwardRequestPermission 拿到 { suspended: true } sentinel
    //   后，pendingHumanInputs[runId] 被 set。
    //   §empty-guard §human-input-ordering（修复）：
    //   旧实现这里 return null —— 不 push role:'tool'，等 resumeHuman 再把答案追加到末尾。
    //   但同一轮 assistant 可能同时声明了兄弟工具（例如 [ask_user, read_file]）：
    //   兄弟结果先入日志、ask_user 结果被追加到最后 → tool 结果顺序与 tool_calls 声明顺序不一致
    //   → 部分 OpenAI 兼容端（如 MiniMax）返回「200 + 空流」→ run 被静默判为 completed。
    //   现在改为「挂起时就按 tool_calls 顺序写入占位 tool 结果」，resumeHuman 只做原地替换：
    //     * 顺序天然正确（executeTools 串行按声明顺序 push）
    //     * transcript 落盘时 tool 配对完整，不再被 sanitizeTranscriptMessages 整段丢弃
    if (c.name === 'ask_user' && this.pendingHumanInputs.has(runId)) {
      // §human-input：emit tool.call.completed 给 renderer 标记 tool 已「卡住」
      //   (suspended:true + requestId)；真 tool result 的内容由 resumeHuman 原地替换。
      const pendingRecord = this.pendingHumanInputs.get(runId);
      if (!pendingRecord) return { text: null, status: 'ok' };
      await this.appendEventAndEmit(
        sessionId,
        {
          type: 'tool.call.completed',
          toolCallId: tcid,
          // §Run-process：带 runId（ask_user 挂起占位结果也要归属到本 run）。
          runId,
          result: {
            kind: 'inline',
            text: `{"suspended":true,"requestId":"${pendingRecord.requestId}"}`,
          },
          isError: false,
          durationMs: 0,
          at: this.deps.now(),
        },
        {
          kind: 'tool.call.completed',
          runId,
          toolCallId: tcid,
          result: {
            kind: 'inline',
            text: `{"suspended":true,"requestId":"${pendingRecord.requestId}"}`,
          },
          isError: false,
          durationMs: 0,
          at: this.deps.now(),
        },
      );
      // §empty-guard §human-input-ordering：写入占位 tool 结果，保证同轮 tool 结果顺序
      //   与 assistant.tool_calls 一致（resumeHuman 稍后原地替换为真实 answers）。
      return { text: ASK_USER_SUSPENDED_PLACEHOLDER, status: 'ok' };
    }
    let payload = toolCallResultPayload(out);
    // ADR-0091 §14.4（⑥ 修复编排）：失败且携带截图 → 一次 vision 诊断
    //   （每 任务键 ≤2 次，bootstrap 装配计数），诊断文本追加进事件与 LLM 可见文本。
    //   vision 调用失败 / 超限 → null（显式降级为仅标记文本，不静默）。
    let visionDiagnosis: string | null = null;
    if (out.status !== 'ok' && payload.kind === 'image' && this.deps.visionRepair) {
      try {
        visionDiagnosis = await this.deps.visionRepair.diagnose({
          toolName: c.name,
          args: c.args,
          ...(out.error?.code !== undefined ? { errorCode: out.error.code } : {}),
          errorText: out.error?.humanHint ?? out.error?.message ?? '',
          images: payload.images,
          sessionId,
          runId,
        });
      } catch {
        visionDiagnosis = null;
      }
      if (visionDiagnosis !== null) {
        payload = { ...payload, text: `${payload.text}\n[vision-repair] ${visionDiagnosis}` };
      }
    }
    await this.appendEventAndEmit(
      sessionId,
      {
        type: 'tool.call.completed',
        toolCallId: tcid,
        // §Run-process：带 runId → 落库 run_id 列有值（按 run 懒加载明细的前提）。
        runId,
        result: payload,
        isError: out.status !== 'ok',
        durationMs: out.durationMs,
        at: this.deps.now(),
      },
      {
        kind: 'tool.call.completed',
        runId,
        toolCallId: tcid,
        result: payload,
        isError: out.status !== 'ok',
        durationMs: out.durationMs,
      },
    );
    // P2-9：todo 清单写入成功 → 发布快照事件（UI 可直接渲染，不必从 tool args 反推）。
    //   观测失败不阻断 run（与 memory.updated 同型）。
    if (out.status === 'ok' && (c.name === 'todo_write' || c.name === 'todo_patch')) {
      this.publishTodoUpdated(sessionId);
    }
    // §19 M5-?：失败时落盘一条 warn —— 让用户在「为什么反复调 read_file」时能查到 root cause。
    //   logger 是无依赖的可选注入：runtime 在 bootstrap 阶段挂 @shanhai/telemetry.Logger，
    //   单元测试不注入时直接 no-op。
    if (out.status !== 'ok' && this.deps.toolCallLogger) {
      try {
        this.deps.toolCallLogger.warn(
          `tool ${c.name} failed: ${out.error?.code ?? 'unknown'} ${out.error?.message ?? ''}`,
          {
            toolName: c.name,
            args: c.args,
            errorCode: out.error?.code,
            errorMessage: out.error?.message,
            toolErrorCode: out.error?.toolErrorCode,
            nextAction: out.error?.nextAction,
            suggestedTool: out.error?.suggestedTool,
            sessionId: String(sessionId),
            runId: String(runId),
            toolCallId: String(tcid),
            turnIndex,
            durationMs: out.durationMs,
          },
        );
      } catch {
        // logger 失败不能影响主流程
      }
    }
    // §19 M5-?：把这次 tool call 投给 LoopGuard（repeat_tool_call / repeat_failed_edit
    //   / oscillation / no_progress / budget_burn / turn_limit_soft 六种检测的入口）。
    //   之前 orchestrator 只读 getRecentNudgeMessages() 却从未 observe()，导致 nudge
    //   永远是空——模型无法被 runtime 主动打断而陷入循环（§0.4 fail-loud）。
    if (this.deps.loopGuard) {
      const observation = this.buildLoopGuardObservation({
        toolName: c.name,
        args: c.args,
        out,
        turnIndex,
      });
      try {
        this.deps.loopGuard.observe(observation);
      } catch {
        // LoopGuard 是非阻断护栏；观测失败不应影响主流程。详细错误由 emit event 流
        // 暴露（loopGuard.emit('verdict', v, runId)），不会丢。
      }
    }
    // J-2 / ADR-0033 · L2.2：构造给 LLM 看的 tool result 文本。
    //   - inline 路径：返回 payload.text
    //   - externalized 路径：返回 summary + preview（避免把超大 artifact 全文塞 LLM）
    //   - failed/denied：返回错误消息，让模型下一轮知道该工具这次没成功（OpenAI
    //     / Anthropic 都建议把工具失败回灌 LLM，便于自行调整；不要静默吞错——这会让
    //     LLM 反复盲调同一工具浪费 token，也违反 §0.4 fail-loud）。
    //
    // §19 M5-?：把 error.toolErrorCode / nextAction / suggestedTool 拼进 LLM 可见文本，
    //   避免模型只看到「E_TOOL_EXECUTION: not found」后盲调同一工具。
    if (out.status !== 'ok') {
      const errInfo = out.error;
      const status = out.status === 'denied' ? 'denied' : 'failed';
      const code = errInfo?.code ?? 'E_TOOL_FAILED';
      const message = errInfo?.message ?? 'unknown error';
      const hints: string[] = [];
      if (errInfo?.toolErrorCode) hints.push(`toolErrorCode=${errInfo.toolErrorCode}`);
      if (typeof errInfo?.retryable === 'boolean') {
        hints.push(errInfo.retryable ? 'retryable=true' : 'retryable=false');
      }
      if (errInfo?.nextAction) hints.push(`nextAction: ${errInfo.nextAction}`);
      if (errInfo?.suggestedTool) hints.push(`suggestedTool: ${errInfo.suggestedTool}`);
      const hintSuffix = hints.length > 0 ? ` | ${hints.join(' | ')}` : '';
      const baseText = `[tool ${status}] ${code}: ${message}${hintSuffix}`;
      // §19 M5-?：tool-recovery —— failure 时尝试自动跑补救工具，结果附加在 baseText 后。
      //   模型下一次 LLM 调用就能拿到完整上下文，无需自己再补跑 read_file。
      let text = baseText;
      if (this.deps.recovery === 'auto') {
        const recovery = await this.tryAutoRecovery({
          toolName: c.name,
          args: c.args,
          out,
          ctx: this.buildRecoveryCtx(sessionId, runId, workspaceRoot, signal),
        });
        if (recovery?.invoked) {
          text = `${baseText}${recovery.toolResultText}`;
        }
      }
      // ADR-0091：失败 + 截图 → 标记 + vision 诊断进 LLM 可见文本；
      //   附件门控（attachToolImages）开启时同时产出 parts（下一轮 LLM 直接看图）。
      if (payload.kind === 'image') {
        text = `${text}\n${payload.text}`;
      }
      return {
        text,
        status: out.status === 'denied' ? 'denied' : 'error',
        errorCode: code,
        ...(errInfo?.toolErrorCode ? { toolErrorCode: errInfo.toolErrorCode } : {}),
        ...this.toolResultLlmParts(payload, text),
      };
    }
    if (payload.kind === 'inline') {
      // J-3 / ADR-0033 §2 L3.5：工具结果 > 8KB 截断 + 注脚。
      //   避免巨型 read_file / grep 结果占满上下文窗口。
      // 2026-11-18（附件实测）：artifact_read 是「按需取回原文」的分页读工具，
      //   绝不能套用「头 30% + 尾 70%」——中间整段丢失后模型按 endLine 续读会跳过
      //   被丢弃的行（实测：落库 14012 字符 → 模型只见 8268，「truncated at 5820
      //   chars」），于是 4592 行读 7-12 次仍不完整，且上下文只有 29k。
      //   这里改为「保留完整头部 + 明确告知省略行数与续读 offset」。
      if (c.name === 'artifact_read') {
        return { text: clipArtifactReadText(payload.text), status: 'ok' };
      }
      return { text: truncateToolResultText(payload.text), status: 'ok' };
    }
    if (payload.kind === 'view') {
      // ADR-0088：view 只影响 UI；模型仍然只读 text（与 inline 同样的截断策略）。
      return { text: truncateToolResultText(payload.text), status: 'ok' };
    }
    if (payload.kind === 'externalized') {
      const preview =
        payload.preview.length > 500 ? `${payload.preview.slice(0, 500)}…` : payload.preview;
      return {
        text: truncateToolResultText(
          `[artifact ${payload.artifactId}] ${payload.summary}\n${preview}\n${artifactReadHint(payload.artifactId)}`,
        ),
        status: 'ok',
      };
    }
    // ADR-0091：image kind —— text 进 content，门控开启时 parts 带图。
    if (payload.kind === 'image') {
      const text = truncateToolResultText(`${payload.text}${this.imageNoteForModel()}`);
      return { text, status: 'ok', ...this.toolResultLlmParts(payload, text) };
    }
    // 防御分支也要保「每个 tool_call 必有配对 tool 消息」的协议不变量
    //   （否则未知 kind 会以与 tool-not-found 同样的方式在下一轮打出 400）。
    return { text: '[tool result: unsupported content kind]', status: 'ok' };
  }

  /**
   * 2026-11-18（bilibili 实测）：图片门控关闭时模型只看到 `[screenshot path]`，
   *   误以为能"看图"，于是连拍 10 张截图、试图用文件大小判断画面是否变化
   *   （甚至 run_command dir 列截图目录）。必须明说看不见，并给出替代手段。
   */
  private imageNoteForModel(): string {
    return imageDeliveryNote(this.deps.attachToolImages ? this.deps.attachToolImages() : false);
  }

  /**
   * ADR-0091：图片工具结果 → LLM parts（门控关闭时返回 undefined，显式降级：
   *   text 里的 `[screenshot <path>]` 标记已保证模型被"告知"而非静默丢弃）。
   */
  private toolResultLlmParts(
    payload: ToolResultContent,
    text: string,
  ): { parts: LlmMessagePart[] } | Record<string, never> {
    if (payload.kind !== 'image' || payload.images.length === 0) return {};
    const enabled = this.deps.attachToolImages ? this.deps.attachToolImages() : false;
    if (!enabled) return {};
    return {
      parts: [
        { type: 'text', text },
        ...payload.images.map((img) => ({
          type: 'image' as const,
          mimeType: img.mimeType,
          data: img.data,
        })),
      ],
    };
  }

  // docs/PLAN-multi-session-parallel P8：appendEvent 同时负责 emit，把 seq 透传。
  //   旧调用方 `await appendEvent; emit(ev)` 改为 `await appendEventAndEmit` 一行；
  //   单入口保证 seq 永远和 emit 同步（避免漏传 / 多传）。
  private async appendEvent(
    sessionId: SessionId,
    event: Parameters<EventStore['append']>[1],
  ): Promise<number> {
    return this.deps.eventStore.append(sessionId, event);
  }

  private async appendEventAndEmit(
    sessionId: SessionId,
    sessionEv: Parameters<EventStore['append']>[1],
    agentEv: AgentEvent,
  ): Promise<void> {
    const seq = await this.appendEvent(sessionId, sessionEv);
    this.emit(sessionId, agentEv, seq);
  }

  /**
   * P2-9：把工作记忆里的 todo 清单快照发布给 UI。
   *   只在 todo_write 成功后调用；任何异常都吞掉（观测事件不能阻断 run）。
   *   必须走 emit（而不是 deps.publish）：renderer 只订阅 emit 的 handler 通道，
   *   deps.publish 在 runtime 装配里只是 stderr 调试日志。
   */
  private publishTodoUpdated(sessionId: SessionId): void {
    const working = this.deps.services?.working;
    if (!working || typeof working.listTodos !== 'function') return;
    try {
      const items = working.listTodos(sessionId);
      const progress = tallyTodoProgress(items);
      // P2-9 落库：切会话 / 重启后的历史回放能看到写入时的清单快照
      //   （fire-and-forget；落库失败不影响实时推送）。
      void this.appendEvent(sessionId, {
        type: 'todo.updated',
        items,
        progress,
        at: this.deps.now(),
      }).catch(() => undefined);
      this.emit(sessionId, {
        kind: 'todo.updated',
        sessionId,
        items,
        progress,
        at: this.deps.now(),
      });
    } catch {
      // 观测失败不影响 run 主链路
    }
  }

  private makeMessageId(): MessageId {
    return newMessageId();
  }

  private assembleAssistantMessage(
    text: string,
    toolCalls: Array<{ id: ToolCallId; name: string; args: unknown }>,
    reasoning = '',
  ): Message {
    // ADR-0088：把正文里的 resource 围栏块落成结构化 part。
    //   显示层仍从正文解析（历史回放同一条路径），part 只是稳定标识，
    //   供压缩 / 导出 / 未来插件消费；prompt 侧序列化为空串，不增加 token。
    const seen = new Set<string>();
    const resourceRefs = parseResourceBlocks(text).filter((ref) => {
      const key = `${ref.kind}:${ref.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      id: newMessageId(),
      role: 'assistant',
      // §Reasoning-UI：reasoning part 只服务于 UI 回看 / 审计，
      //   不进 messageLog（buildAssistantLlmMessage 不读它），不污染下一轮 prompt。
      parts: [
        ...(reasoning ? ([{ type: 'reasoning', text: reasoning }] as const) : []),
        ...(text ? ([{ type: 'text', text }] as const) : []),
        ...resourceRefs.map((ref) => ({ type: 'resource_ref', ref }) as const),
        ...toolCalls.map(
          (c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args }) as const,
        ),
      ] as Message['parts'],
      tokens: Math.ceil(text.length / 3.6),
      createdAt: this.deps.now(),
      compactionLevel: 0,
      meta: {},
    };
  }

  private makeDonePromise(sessionId: SessionId, runId: RunId): Promise<RunOutcome> {
    return new Promise<RunOutcome>((resolve) => {
      const off = this.subscribe(sessionId, (ev) => {
        if (ev.kind === 'run.completed' && ev.runId === runId) {
          off();
          resolve({ status: ev.status, runId });
        }
      });
    });
  }

  // ─── M5-02 助手：提取 workspaceRoot + dangerous targets ───
  private getWorkspaceRoot(input: { sessionId: SessionId; workspaceRoot?: string }): string {
    return resolveWorkspaceRoot(input, this.deps.sessionRepo);
  }

  private extractDangerTargets(args: unknown): string[] {
    // 提取 args.path / args.file_path / args.target 等
    if (!args || typeof args !== 'object') return [];
    const a = args as Record<string, unknown>;
    const targets: string[] = [];
    for (const key of ['path', 'file_path', 'target', 'paths', 'files']) {
      const v = a[key];
      if (typeof v === 'string') targets.push(v);
      if (Array.isArray(v)) {
        for (const item of v) if (typeof item === 'string') targets.push(item);
      }
    }
    return targets;
  }

  /**
   * 把一次 tool call 折叠成 LoopGuardObservation。
   *   - kind 决策：tool 名称 ∈ {search_replace, write_file, apply_patch, edit, file_write?}
   *     走 'file_write'（触发 repeat_failed_edit / oscillation）；其余走 'tool_call'。
   *   - argsHash = sha256(规范化 JSON) —— LoopGuard 的 toRecord() 里会再 canonicalStringify 一次，
   *     现状下我们传规范化 JSON 字符串作为占位（toRecord 看见字符串会再做一次 sha256，对稳定
   *     入参仍稳定；不会引起误判）。
   *   - resultHash = sha256(out.error?.message || out.value 序列化)。同结果重试的识别基础。
   *   - path / contentHash：file_write 类工具从 args 抽 path；contentHash 用 resultHash 近似
   *     （细化 contentHash 需要工具层多返回稳定字段，留作后续卡）。
   */
  private buildLoopGuardObservation(args: {
    toolName: string;
    args: unknown;
    out: PipelineRunOutput;
    turnIndex: number;
  }): LoopGuardObservation {
    const isFileWrite =
      args.toolName === 'edit_file' ||
      args.toolName === 'search_replace' ||
      args.toolName === 'write_file' ||
      args.toolName === 'apply_patch' ||
      args.toolName === 'edit';
    const isError = args.out.status !== 'ok';

    const argsHash = sha256Hex(canonicalStringify(args.args ?? {}));

    // resultHash：失败路径用 message；成功路径用 value 的 JSON 摘要前 4 KiB。
    let resultHash = '';
    if (isError) {
      resultHash = sha256Hex(args.out.error?.message ?? 'unknown');
    } else if (args.out.value != null) {
      try {
        const text = JSON.stringify(args.out.value).slice(0, 4096);
        resultHash = sha256Hex(text);
      } catch {
        resultHash = sha256Hex(String(args.out.value));
      }
    }

    // path：仅 file_write 类工具填
    let path: string | undefined;
    if (isFileWrite && args.args && typeof args.args === 'object') {
      const a = args.args as Record<string, unknown>;
      const p = a['path'];
      if (typeof p === 'string') path = p;
    }

    return {
      kind: isFileWrite ? 'file_write' : 'tool_call',
      occurrences: 1,
      windowSize: 10,
      evidence: { name: args.toolName, isError },
      name: args.toolName,
      argsHash,
      resultHash,
      isError,
      ...(path !== undefined ? { path } : {}),
      ...(resultHash !== '' ? { contentHash: resultHash } : {}),
      turn: args.turnIndex,
    };
  }

  /**
   * §19 M5-?：tool-recovery —— 自动跑补救工具并把结果拼进 LLM tool_result。
   * 失败时包好 try/catch（auto-recovery 自身失败也不能影响主流程）。
   */
  private async tryAutoRecovery(args: {
    toolName: string;
    args: unknown;
    out: PipelineRunOutput;
    ctx: ToolExecutionContext;
  }): Promise<{ invoked: boolean; toolResultText: string } | null> {
    try {
      const toolsMap = new Map<string, Tool>();
      for (const tool of this.deps.tools.values()) toolsMap.set(tool.manifest.name, tool);
      const { defaultRecoveryHook } = await import('./tool-recovery.ts');
      const result = await defaultRecoveryHook({
        primary: { toolName: args.toolName, args: args.args, out: args.out },
        tools: toolsMap,
        ctx: args.ctx,
      });
      return result;
    } catch {
      return null;
    }
  }

  /**
   * §19 M5-?：构造 recovery 子调用需要的 ctx —— 同 sessionId / runId / workspaceRoot /
   * signal，但 toolCallId 不同（每次都新发）。emit / requestPermission 用 no-op。
   */
  private buildRecoveryCtx(
    sessionId: SessionId,
    runId: RunId,
    workspaceRoot: string,
    signal: AbortSignal,
  ): ToolExecutionContext {
    return {
      sessionId,
      runId,
      toolCallId: newToolCallId(),
      workspaceRoot,
      memoryScope: this.runCtxs.get(runId)?.memoryScope ?? {
        projectKey: deriveProjectKeyId(workspaceRoot),
        userId: 'local',
      },
      signal,
      services: this.deps.services ?? EMPTY_SERVICES,
      emit() {},
      async requestPermission() {
        return { effect: 'allow', scope: 'once', remembered: false };
      },
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      budget: this.runCtxs.get(runId)?.remainingBudget ?? {
        remainingTokens: 0,
        remainingMs: 0,
      },
      startTime: Date.now(),
    };
  }
}

// 流式 args 片段拼接完成后的解析：
//   空串视为无参数；畸形 JSON 不在此处抛（§5.7 修复链属于 provider 层职责），
//   保留原文交给工具 validate 判失败，避免静默丢参数。
//   累积快照 / 引号截断等畸形形态由 parseToolArgsText 的「最后一个完整 JSON
//   对象」兜底恢复；恢复失败才回退 {__raw}，由 ToolPipeline 入口再兜一层。
function parseToolArgs(raw: string): unknown {
  const parsed = parseToolArgsText(raw);
  return parsed.ok ? parsed.value : { __raw: raw };
}

// §5.2 / R03 + 非规范 provider 兜底：
//   标准 OpenAI 协议下 argsJsonFragment 是「增量」拼接（如 `{"a` + `":1` + `}`）。
//   但部分非规范 provider（eg. agnes-ai / minimax 在 tool_call 模式）每片重发
//   累积值，导致拼接后是嵌套串（`{"a":1{"a":1, "b":2{"a":1, "b":2, "c":3}`）。
//   兜底：从累积串里抽取「最后一个完整 JSON 对象」。
/** @internal 仅供单测断言；不要从 kernel 包外调用。 */
export function tryExtractOutermostJsonObject(raw: string): unknown | null {
  const parsed = extractCompleteJsonObject(raw);
  return parsed.ok ? parsed.value : null;
}

type ToolCallDraft = { id: ToolCallId; name: string; args: unknown };
/**
 * §19 M5-17：tool 执行结果 + 应写进 span 的状态。
 *   pipeline 的失败是 Result err（不抛异常），必须显式回传，否则 span 只能是 ok。
 */
type ToolCallOutcome = {
  text: string | null;
  status: 'ok' | 'error' | 'denied';
  errorCode?: string;
  toolErrorCode?: string;
  /** ADR-0091：图片工具结果在门控开启时携带的 LLM parts（text + image）。 */
  parts?: LlmMessagePart[];
};
type RunMessageRole = 'user' | 'assistant' | 'system' | 'tool';
type RunMessage = { role: RunMessageRole; content: string };
type StreamFinishReason = 'stop' | 'tool_calls' | 'length' | 'error';
type PipelineRunOutput = Awaited<ReturnType<ToolPipeline['run']>>;

// §5.2 / R03：流式 tool_calls 分片按 index 归并——id/name 通常只在首片出现，
//   args 以 JSON 片段逐片到达，需先拼接再解析

// 非规范 OpenAI 兼容网关的兜底：有些网关在 tool_call 模式下不发 finish chunk
//   （finishReason 保持 consumeChatStream 内部默认的 'stop'），但 toolCalls 数组
//   已经按 SSE delta 累积完毕。此时 runLoop 会把这条 run 当作「纯文本 stop」完成，
//   工具被无声丢弃——对调用方是 §0.4 fail-loud 反面。
//   修正：当 finishReason 为 'stop' 且 toolCalls 非空时，把它升级为 'tool_calls'，
//   让 runLoop 进入 executeTools 路径。'stop' 是本地默认而非 provider 显式声明
//   （finish chunk 内含 finish_reason="tool_calls" 时会通过 mapFinishReason 覆盖），
//   所以这个升级是「发现 tool call 累积 → 重新归类」而非「覆盖 provider 声明」，
//   不会与规范网关的 stop 语义冲突（规范 stop 场景下 toolCalls.length === 0）。
/** @internal 仅供单测断言；不要从 kernel 包外调用。 */
export function resolveEffectiveFinishReason(
  rawFinishReason: StreamFinishReason,
  toolCalls: ReadonlyArray<{ id: ToolCallId; name: string; args: unknown }>,
): StreamFinishReason {
  if (rawFinishReason === 'stop' && toolCalls.length > 0) {
    return 'tool_calls';
  }
  return rawFinishReason;
}

/**
 * §6.6 / ADR-0064：判断 provider 的错误文案是否属于「上下文溢出」类，
 *   决定是否交给 OverflowHealer 自愈（压缩后重试）。
 *
 *   ⚠️ 正则里**不能**加 `\b`：`context_length_exceeded` 这类机器可读错误码里
 *   `context` 后面紧跟 `_`（属于单词字符），`/(context|token)\b.../` 会永远
 *   匹配不上 —— 那样真溢出时不会自愈，直接变成 run failed，且日志里只剩一句
 *   「provider 返回 error finish reason」，极难排查。
 *
 *   @internal 仅供单测断言；不要从 kernel 包外调用。
 */
export function isOverflowProviderMessage(providerMessage: string): boolean {
  return /(context|token).*(length|exceed|limit)/i.test(providerMessage);
}
function applyToolCallDelta(
  chunk: Extract<LlmStreamChunk, { type: 'tool_call_delta' }>,
  toolCalls: ToolCallDraft[],
  argsBuffers: string[],
): void {
  const idx = chunk.index;
  while (toolCalls.length <= idx) {
    toolCalls.push({ id: newToolCallId(), name: '', args: {} });
    argsBuffers.push('');
  }
  const call = toolCalls[idx];
  if (call) {
    if (chunk.id) call.id = chunk.id;
    if (chunk.name) call.name = chunk.name;
    // 同时兼容标准增量与「每片重发累积快照」的非规范网关：
    //   appendToolArgsFragment 检测 incoming.startsWith(previous) 时按快照替换。
    const step = appendToolArgsFragment(argsBuffers[idx] ?? '', chunk.argsJsonFragment ?? '');
    argsBuffers[idx] = step.next;
  }
}

// 仅 tool_calls / length / error 覆盖默认值；其余（stop/content_filter/abort）维持原状
function mapFinishReason(reason: FinishReason): StreamFinishReason | null {
  if (reason === 'tool_calls') return 'tool_calls';
  if (reason === 'length') return 'length';
  if (reason === 'error') return 'error';
  return null;
}

function finalizeToolCallArgs(toolCalls: ToolCallDraft[], argsBuffers: string[]): void {
  for (let i = 0; i < toolCalls.length; i += 1) {
    const call = toolCalls[i];
    if (call) call.args = parseToolArgs(argsBuffers[i] ?? '');
  }
}

const EXPLICIT_INTENT_PATTERNS = [
  { re: /记住[：:，,]?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference' as const },
  { re: /以后都?\s*(?:用|要|使用)\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference' as const },
  { re: /不要再?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference' as const },
  { re: /永远(都?)?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference' as const },
  { re: /从现在起\s*,?\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference' as const },
  { re: /提醒我\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference' as const },
  { re: /(?:禁止|永远不要|不允许)\s*(.+?)(?:[。.!！]|$)/, kind: 'user_preference' as const },
  { re: /(?:不要|不应该)\s+(.+?)(?:[。.!！]|$)/, kind: 'correction' as const },
];

// J-2 / ADR-0033 · L2.1：把 LlmMessage 转为 PromptBuildInput.history 的 HistoryPart 形态。
//   - role 透传
//   - content 字符串 → 单 text part；tool_calls 序列化为「[tool_use name]」前缀
//   - tool result（role:'tool', toolCallId）→ 单 text part（OpenAI 格式约定）
// J-4 / ADR-0033 §2 L2.7（改造）：构造 CacheControlHint。
//   旧实现两个断点（system 末尾 + history 末尾），因 system.session 每轮变
//   而实际只剩 system 末尾 1 个有效断点；history 末尾断点命中率约 0%。
//   新实现只设 1 个断点：在稳定 system 段末尾（即 stableSystemCount - 1）。
//   messages 顺序：稳定 system × N → recent history × M → 动态 system × 1 → user × 1
//   仅前 N 条参与 cache key 计算，recent history / 动态 system / user 全部排除。
//   仅有稳定 system 段（stableSystemCount === 0）时不设断点（避免 -1）。
// §Cache-diag / P3：cache key 不含 sessionId —— 跨会话共享同一份稳定前缀缓存。
//   硬约束：**任何用户私有内容都不许进稳定 system 段**（见 CACHE_PREFIX_EXCLUDED），
//   否则跨会话共享会泄露用户数据。
// workspaceRoot.hashCode 走 simple djb2（无依赖、稳定）。
function hashWorkspaceRoot(root: string): string {
  let h = 5381;
  for (let i = 0; i < root.length; i += 1) {
    h = ((h << 5) + h + root.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16);
}

// §Cache-diag / P3：OpenAI 的 prompt_cache_key 上限 64 字符 —— 各段长度都受限。
const CACHE_KEY_MODEL_MAX_LEN = 24;
const CACHE_KEY_PREFIX_HASH_LEN = 16;

function deriveCacheKey(cachePrefixHash: string, workspaceRoot: string, modelId: string): string {
  // §5.4 缓存契约：前缀稳定 → key 稳定。
  //   含 cachePrefixHash 让 system / tools 内容变更 → key 失效（强制新缓存段）。
  //   ⚠️ 不含 sessionId：key 一旦绑定会话，每个新会话都是一张全新缓存表，
  //      跨会话字节相同的稳定 system 段永远无法复用（"新会话第一轮必 miss"）。
  const wsHash = hashWorkspaceRoot(workspaceRoot || '');
  const model = (modelId || 'unknown').slice(0, CACHE_KEY_MODEL_MAX_LEN);
  const prefix = cachePrefixHash.slice(0, CACHE_KEY_PREFIX_HASH_LEN);
  // 最坏长度：8 + 24 + 1 + 8 + 1 + 16 = 58 ≤ 64
  return `shanhai:${model}:${wsHash}:${prefix}`;
}

function computeCacheControl(
  cachePrefixHash: string,
  stableSystemCount: number,
  totalCount: number,
  workspaceRoot: string,
  modelId: string,
): CacheControlHint {
  void totalCount;
  const breakpoints: number[] = [];
  if (stableSystemCount > 0) breakpoints.push(stableSystemCount - 1);
  void cachePrefixHash; // hash 已透传到 cacheKey
  return {
    systemPrefixStable: true,
    toolsStable: true,
    breakpoints,
    // §Cache-diag / P3：key 含 workspace + 稳定前缀 hash（跨会话共享）；
    //   前缀内容变 → key 变 → provider 侧显式换桶，不再是"神秘漂移"。
    cacheKey: deriveCacheKey(cachePrefixHash, workspaceRoot, modelId),
  };
}

// J-3 / ADR-0033 §2 L3.5：工具结果截断标记（> 8K 字符截断 + 注脚）。
//   避免巨型 read_file / grep 结果占满上下文。头部保留 30%、尾部保留 70%：
//   测试/构建输出、错误栈的关键信息通常在末尾，只留头部会让模型误判后重跑命令。
const TOOL_RESULT_MAX_BYTES = 8 * 1024;
const TOOL_RESULT_HEAD_RATIO = 0.3;
const TOOL_RESULT_TRUNCATION_MARKER =
  '\n\n…[truncated at {BYTES} chars; use offset/limit or artifact_read to read more]';

function truncateToolResultText(text: string): string {
  if (text.length <= TOOL_RESULT_MAX_BYTES) return text;
  const headChars = Math.floor(TOOL_RESULT_MAX_BYTES * TOOL_RESULT_HEAD_RATIO);
  const tailChars = TOOL_RESULT_MAX_BYTES - headChars;
  const omitted = text.length - headChars - tailChars;
  const marker = TOOL_RESULT_TRUNCATION_MARKER.replace('{BYTES}', String(omitted));
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`;
}

/**
 * 2026-11-18（附件实测）：artifact_read 结果的专属裁剪。
 *   - 不用「头 30% + 尾 70%」：分页读丢中间 = 数据丢失，模型按 endLine 续读会跳行
 *     （实测落库 14012 → 模型只见 8268，「truncated at 5820 chars」→ 读 7-12 次仍不全）。
 *   - 改为「保留完整头部 + 明确告知省略行数与续读 offset」，并把 endLine/hasMore 一起修正，
 *     保证「读到的行号 ↔ 实际返回的内容」始终一致。
 *   - 单次上限按实测标定：usage_record 显示 68937 字符只让 prompt 涨 16674 tokens
 *     （中文 ≈4 字符/token）→ 32k 字符 ≈ 8k tokens，单次增量与 8KB 时代（+2k）同量级，
 *     又不会丢内容。190KB 附件（≈66k 字符）约需 3 次，而不是 2 次灌 33k tokens。
 */
const ARTIFACT_READ_MAX_CHARS = 32_000;

function clipArtifactReadText(text: string): string {
  if (text.length <= ARTIFACT_READ_MAX_CHARS) return text;
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const content = typeof obj['content'] === 'string' ? obj['content'] : '';
    if (content.length > 0) {
      const overhead = text.length - content.length;
      const budget = Math.max(2_000, ARTIFACT_READ_MAX_CHARS - overhead);
      const cut = content.lastIndexOf('\n', budget);
      const safeCut = cut > 0 ? cut : budget;
      const kept = content.slice(0, safeCut);
      const droppedLines = content.slice(safeCut).split('\n').length - 1;
      const keptLines = kept.split('\n').length;
      const startLine = typeof obj['startLine'] === 'number' ? obj['startLine'] : 1;
      const nextOffset = startLine + keptLines - 1;
      obj['content'] =
        `${kept}\n\n…[本次返回达到字符上限，已按行边界省略后续 ${droppedLines} 行；正文自第 1 行连续未丢失。` +
        `继续读请用 offset=${nextOffset}${typeof obj['section'] === 'string' ? ` + section="${String(obj['section'])}"` : ''}]`;
      obj['endLine'] = nextOffset;
      obj['hasMore'] = true;
      const meta = obj['meta'];
      if (meta !== null && typeof meta === 'object') {
        (meta as Record<string, unknown>)['truncated'] = true;
        (meta as Record<string, unknown>)['nextAction'] = `Pass offset=${nextOffset} to continue.`;
      }
      return JSON.stringify(obj);
    }
  } catch {
    // 非 JSON 形态：退化为纯尾部截断（仍保留完整头部）
  }
  const cut = text.lastIndexOf('\n', ARTIFACT_READ_MAX_CHARS);
  const safeCut = cut > 0 ? cut : ARTIFACT_READ_MAX_CHARS;
  return `${text.slice(0, safeCut)}\n…[本次返回达到字符上限，内容按行边界截断]`;
}

// 单测入口（行为契约见 tool-result-clip.test.ts）：两个裁剪函数是纯函数，
// 但只在本模块内部使用，导出别名避免扩大公共 API 面。
export const clipArtifactReadTextForTest = clipArtifactReadText;
export const truncateToolResultTextForTest = truncateToolResultText;

// §Cache-diag / P4：请求对象 → 前缀快照（弱引用；请求对象短命，不会泄漏）。
const cacheDiagSnapshots = new WeakMap<object, CacheDiagSnapshot>();
// §Cache-diag / P4：上一次请求的前缀快照。
//   刻意跨会话共用 —— 跨会话差异正是要看的（同一 workspace 下新会话首轮为何只命中 ~180 token）。
let lastCacheDiagSnapshot: CacheDiagSnapshot | null = null;

// §Cache-diag / P4：落一条诊断行。
//   包含：provider 回报的 prompt / cached / cacheable + 各 system 段 hash + tools hash
//        + 与上一次请求相比「哪些段变了」（changed）。
//   断链那一轮看 changed 即可定位到具体段，无需再猜。
function emitCacheDiagLine(
  req: LlmRequest,
  usage: Extract<LlmStreamChunk, { type: 'usage' }>['usage'],
  sessionId: SessionId,
  runId: RunId,
): void {
  if (!isCacheDiagEnabled()) return;
  const snapshot = cacheDiagSnapshots.get(req);
  if (snapshot === undefined) return;
  const changed = diffCacheDiag(lastCacheDiagSnapshot, snapshot);
  lastCacheDiagSnapshot = snapshot;
  const prompt = usage.promptTokens;
  const cached = usage.cachedPromptTokens;
  emitCacheDiag(
    JSON.stringify({
      t: new Date().toISOString(),
      sid: sessionId,
      run: runId,
      model: usage.modelId,
      prompt,
      cached,
      cacheable: countCacheablePrefixTokens(req),
      cov: prompt > 0 ? Number((cached / prompt).toFixed(4)) : null,
      sections: Object.fromEntries(
        snapshot.sections.map((s) => [s.name.replace(/^system\./, ''), s.hash]),
      ),
      tools: snapshot.toolsHash,
      toolsCount: snapshot.toolsCount,
      stableMessages: snapshot.stableMessages,
      prefix: snapshot.prefixHash,
      changed,
    }),
  );
}

// §Cache-diag / P1：本次请求「理论可进缓存前缀」的 token 数。
//   cache 断点落在稳定 system 段末尾（cacheControl.breakpoints[0] = stableSystemCount - 1），
//   所以可缓存前缀 = messages[0 .. breakpoints[0]]，即前 breakpoints[0]+1 条。
//   没有断点（无稳定段）→ 0 = 未知（下游前缀命中率按 null 处理，不参与计算）。
//   ⚠️ 注意：**不含 tools** —— tools 走 body.tools 单独下发，当前不在 messages 前缀里
//      （§P4-c 只做「显式换桶」，不把 tools 纳入缓存单元）。
function countCacheablePrefixTokens(req: LlmRequest): number {
  const bp = req.cacheControl?.breakpoints?.[0];
  if (bp === undefined || bp < 0) return 0;
  const prefix = req.messages.slice(0, bp + 1);
  if (prefix.length === 0) return 0;
  return countLlmMessagesTokens(prefix);
}

// J-2.8 / ADR-0033 §2 L2.8：把 usage chunk 落 usage_record（best-effort）。
//   之前此分支缺失 → UsageRepository 永远为 0 → GlobalCostCap 形同虚设，
//   与 §19 M5-19 承诺冲突。本卡补 addRecord（失败不阻塞 run，telemetry 后续补）。
function recordUsageChunk(
  usageRepo: UsageRepositoryHandle | undefined,
  sessionId: SessionId,
  runId: RunId,
  req: LlmRequest,
  chunk: Extract<LlmStreamChunk, { type: 'usage' }>,
): void {
  // §Cache-diag / P4：先落诊断（诊断不依赖 usageRepo —— DB 写失败也要能看到现场）。
  emitCacheDiagLine(req, chunk.usage, sessionId, runId);
  if (!usageRepo) return;
  try {
    usageRepo.addRecord({
      sessionId,
      runId,
      at: req.meta.sessionId ? new Date().toISOString() : new Date().toISOString(),
      providerId: chunk.usage.providerId,
      modelId: chunk.usage.modelId,
      role: req.role,
      purpose: req.meta.purpose,
      promptTokens: chunk.usage.promptTokens,
      completionTokens: chunk.usage.completionTokens,
      cachedTokens: chunk.usage.cachedPromptTokens,
      // §Cache-diag / P1：带上前缀长度 → 能算「前缀命中率」剔除结构性不可缓存部分
      cacheableTokens: countCacheablePrefixTokens(req),
      costUsd: chunk.usage.costUsd,
      latencyMs: chunk.usage.latencyMs,
      ttftMs: chunk.usage.ttftMs,
      attempt: req.meta.attempt,
      status: 'ok',
      errorCode: null,
    });
  } catch {
    // §3.2 DI：失败降级不阻塞 chat；telemetry 后续补
  }
}

// J-2 / ADR-0033 · L2.1：把单条 LlmMessage 映射到 Provider 接受的 OpenAI 兼容形状。
//   - role:'tool' 必须含 toolCallId + name（OpenAI / Anthropic 兼容）
//   - role:'assistant' 含 tool_calls 时保留结构化（不再走 PromptBuilder.serializeParts）
//   - 其他 role：content + parts 透传
function toProviderLlmMessage(m: LlmMessage): LlmMessage {
  if (m.role === 'tool') {
    // ADR-0091：tool 角色 parts（工具结果截图）透传 —— 门控关闭时 parts 为空，
    //   与旧行为逐字节一致；Anthropic 内嵌 tool_result image block，
    //   openai-compatible 展开为 [tool, user(image_url)]。
    return {
      role: 'tool',
      content: m.content ?? '',
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.name ? { name: m.name } : {}),
      ...(m.parts && m.parts.length > 0 ? { parts: m.parts } : {}),
    };
  }
  if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: m.content ?? '',
      toolCalls: m.toolCalls.map((c) => ({
        id: c.id,
        name: c.name,
        args: c.args,
      })),
    };
  }
  return {
    role: m.role,
    ...(m.content !== undefined ? { content: m.content } : {}),
    ...(m.parts ? { parts: m.parts } : {}),
  };
}

function llmMessageToHistoryPart(
  m: LlmMessage,
  createdAt: IsoTimestamp,
): {
  role: 'system' | 'user' | 'assistant' | 'tool';
  parts: unknown[];
  createdAt: IsoTimestamp;
} {
  const role = m.role as 'system' | 'user' | 'assistant' | 'tool';
  const parts: unknown[] = [];
  // §M4-18-a：多模态消息直接把 parts 映射过来（PromptBuilder.serializePart 会把
  //   image 渲染成 `[image]` 占位，不会把 base64 塞进 system prompt）。
  if (m.parts && m.parts.length > 0) {
    for (const p of m.parts) parts.push(p);
  } else if (m.content && m.content.length > 0) {
    parts.push({ type: 'text', text: m.content });
  }
  if (m.toolCalls && m.toolCalls.length > 0) {
    for (const tc of m.toolCalls) {
      parts.push({ type: 'text', text: `[tool_use ${tc.name}]` });
    }
  }
  if (role === 'tool' && m.toolCallId) {
    parts.push({
      type: 'text',
      text: `[tool_result id=${m.toolCallId} name=${m.name ?? ''}]\n${m.content ?? ''}`,
    });
  }
  return { role, parts, createdAt };
}

// M3-12：简单关键字扫描（与 MemoryExtractor 默认规则对齐），后续 M5-22 接 LLM classifier
// v1.84 §B（修 reflection scope）：caller 提供的 scope（来自 StartInput.reflectProjectKey/UserId）
//   缺省时仍写空 scope —— fail-closed recall 会过滤掉，等同于「写了但召回不可见」。
//   旧路径就是这样，保留作为 fallback，但调用方应主动注入。
//
// `_test` 后缀：仅供 reflect-scope.test.ts 单元测试访问；不是公开契约。
export function collectExplicitCandidates(
  m: RunMessage,
  runId: RunId,
  seen: Set<string>,
  out: ReflectContext['candidates'],
  reflectScope: { projectKey?: string; userId?: string } = {},
): void {
  for (const r of EXPLICIT_INTENT_PATTERNS) {
    const match = r.re.exec(m.content);
    if (!match) continue;
    const captured = (match[1] ?? '').trim();
    if (!captured || captured.length > 300) continue;
    const key = `${r.kind}::${captured}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      layer: 'longterm',
      kind: r.kind,
      content: captured,
      scope: reflectScope,
      status: 'candidate',
      confidence: r.kind === 'user_preference' ? 1.0 : 0.9,
      source: { type: 'agent_reflection', runId },
      tags: ['reflect', r.kind],
    });
  }
}

/**
 * 2026-11-18（bilibili 实测）：externalized 结果只给 id+预览时，模型会去
 *   artifact_find 空转（4 次调用、0 结果）。必须直接写明读全文用哪个工具、传什么。
 */
export function artifactReadHint(artifactId: string): string {
  return `读取全文：artifact_read {artifactId:"${artifactId}"}（不要用 artifact_find 搜，id 已在上面给出）`;
}

/**
 * 2026-11-18（bilibili 实测）：图片附件门控关闭时，模型只看到 `[screenshot <path>]`，
 *   误以为能"看图" → 连拍 10 张截图、用文件大小猜画面、甚至 run_command 列截图目录。
 *   这里显式告知「看不见」并给替代手段（ADR-0091 的"不静默降级"补齐语义）。
 *   纯函数，便于单测。
 */
export function imageDeliveryNote(imagesEnabled: boolean): string {
  if (imagesEnabled) return '';
  return '\nNOTE: 截图没有随本轮下发给模型（图片附件关闭）。不要再用 browser_screenshot 判断页面状态 —— 改用 browser_snapshot 的 URL/节点文本；需要人工看图请让用户在预览面板查看。';
}

export function toolCallResultPayload(out: PipelineRunOutput): ToolResultContent {
  // ADR-0091：携带媒体（图片）的结果升级为 image kind。
  //   - text 语义与既有分支一致（模型可见 / UI 预览），且**始终**带
  //     `[screenshot <path>]` 标记 —— 关闭附件门控时模型仍被告知，不静默；
  //   - 失败结果无 value/view/artifact，text = 错误摘要（此前是空串）。
  if (out.media !== undefined && out.media.length > 0) {
    let text: string;
    if (out.view) {
      text = out.artifactRef
        ? `[artifact ${out.artifactRef.artifactId}] ${out.artifactRef.summary}\n${out.artifactRef.preview}`
        : out.value != null
          ? JSON.stringify(out.value)
          : '';
    } else if (out.artifactRef) {
      text = `[artifact ${out.artifactRef.artifactId}] ${out.artifactRef.summary}\n${out.artifactRef.preview}`;
    } else if (out.status !== 'ok') {
      text = `tool failed: ${out.error?.humanHint ?? out.error?.message ?? 'unknown error'}`;
    } else {
      text = out.value != null ? JSON.stringify(out.value) : '';
    }
    const path = extractScreenshotPath(out.value);
    const marker = `[screenshot ${path ?? 'browser artifacts'}]`;
    return {
      kind: 'image',
      text: truncateToolResultText(`${text}\n${marker}`),
      images: out.media,
      ...(path !== undefined ? { path } : {}),
    };
  }
  if (out.view) {
    // ADR-0088：view 与 text 并存。
    //   - text 走原有的「给模型看」路径（externalized 时只给摘要 + preview，避免爆 token）
    //   - envelope 只给 UI，prompt 侧 serializePart 只读 text
    const text = out.artifactRef
      ? `[artifact ${out.artifactRef.artifactId}] ${out.artifactRef.summary}\n${out.artifactRef.preview}`
      : out.value != null
        ? JSON.stringify(out.value)
        : '';
    return { kind: 'view' as const, text: truncateToolResultText(text), envelope: out.view };
  }
  return out.artifactRef
    ? {
        kind: 'externalized' as const,
        // PipelineOutput.artifactRef.artifactId 是裸 string；契约要求品牌 ArtifactId
        artifactId: out.artifactRef.artifactId as ArtifactId,
        summary: out.artifactRef.summary,
        preview: out.artifactRef.preview,
        totalBytes: out.artifactRef.totalBytes,
      }
    : {
        kind: 'inline' as const,
        // 2026-11-18：失败结果必须带可读错误 —— 此前 text='' 时模型只看到
        //   「isError + 空内容」，无法判断原因，实测反复盲猜重试（bilibili 会话）。
        text:
          out.status !== 'ok'
            ? `tool failed: ${out.error?.humanHint ?? out.error?.message ?? 'unknown error'}`
            : out.value != null
              ? JSON.stringify(out.value)
              : '',
      };
}

/** ADR-0091：从工具 value 提取截图落盘路径（browser_screenshot / 失败自截图都会带）。 */
function extractScreenshotPath(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  for (const key of ['path', 'screenshotPath', 'artifactPath']) {
    const raw = v[key];
    if (typeof raw === 'string' && raw.length > 0) return raw;
  }
  return undefined;
}

// 零值常量：空 byRole 全局共享同一引用（稳定零值）。
//   每轮 run.completed 都要带一份 byRole，共享常量既省分配，也让调用方能用引用相等
//   快速判定「本 run 没有任何 role 消耗」；freeze 防止共享对象被就地改写。
const EMPTY_ROLE_USAGE: RoleUsage = Object.freeze({ tokens: 0, costUsd: 0, calls: 0 });

const EMPTY_BY_ROLE: Record<ModelRole, RoleUsage> = Object.freeze({
  planner: EMPTY_ROLE_USAGE,
  executor: EMPTY_ROLE_USAGE,
  compactor: EMPTY_ROLE_USAGE,
  classifier: EMPTY_ROLE_USAGE,
  embedder: EMPTY_ROLE_USAGE,
  vision: EMPTY_ROLE_USAGE,
  fallback: EMPTY_ROLE_USAGE,
});

export function emptyByRole(): Record<ModelRole, RoleUsage> {
  return EMPTY_BY_ROLE;
}

export function emptyUsage(): RunUsage {
  return { ...EMPTY_RUN_USAGE, byRole: EMPTY_BY_ROLE };
}

/**
 * §Cost-fix：从 runLevelUsage（runLoop 跨轮累加的 4 字段）+ run 元数据构造完整 RunUsage。
 *   补 totalTokens / llmCalls / toolCalls / durationMs；其余字段走 emptyUsage() 兜底。
 *   §Reasoning-fix：reasoningTokens 可选透传；普通模型 undefined → 不写这字段。
 */
export function buildRunUsage(
  runLevelUsage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    costUsd: number;
    reasoningTokens?: number;
  },
  extras: { llmCalls: number; toolCalls: number; durationMs: number },
): RunUsage {
  return {
    ...EMPTY_RUN_USAGE,
    promptTokens: runLevelUsage.promptTokens,
    completionTokens: runLevelUsage.completionTokens,
    cachedTokens: runLevelUsage.cachedTokens,
    totalTokens: runLevelUsage.promptTokens + runLevelUsage.completionTokens,
    costUsd: runLevelUsage.costUsd,
    llmCalls: extras.llmCalls,
    toolCalls: extras.toolCalls,
    durationMs: extras.durationMs,
    byRole: EMPTY_BY_ROLE,
    // 普通模型 → reasoningTokens undefined → 字段不进 RunUsage（避免序列化为 0 污染历史）
    ...(runLevelUsage.reasoningTokens && runLevelUsage.reasoningTokens > 0
      ? { reasoningTokens: runLevelUsage.reasoningTokens }
      : {}),
  };
}
