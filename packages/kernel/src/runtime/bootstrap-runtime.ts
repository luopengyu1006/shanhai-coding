// M1-21：Runtime bootstrap —— 在 utilityProcess 中组装内核。
// boot/heartbeat/shutdown 状态机。
//
// M5-03.1：接入 SnapshotSelector（§11.5 / §19 M5-03）：
//   1) 把 ToolPipeline / Orchestrator 的 noop snapshot 替换为 SnapshotSelector.select().port
//   2) 默认配置走 FileBackup（ShadowGit 未启用，避免 L3 stub 在生产触发）
//   3) 提供 adapterToKernelSnapshotPort 把 contracts.SnapshotPort（带 list/diff/meta）桥接为
//      kernel 内嵌的 SnapshotPort（仅 capture/isReady/restore 三方法）
//   4) SnapshotSelector 抛错时回落 makeNoopSnapshot() —— 不阻塞内核启动（§11.5 规则 4）
//
// M5-19.1：接入 GlobalCostCap + UsageRepository（§16.2 / §19 M5-19）：
//   Orchestrator.start 在 run 启动前先 check cap；超限拒收并发 cost.cap.exceeded 事件。
//
// M3-12.2：完整装配 MemoryService（§7.1-7.8 / §19 M3-06 / M3-12）：
//   MemoryStore(repo, writer, {root}) + WorkingMemoryService(workingRepo) + createMemoryService({...})。
//   OrchestratorDeps.memory 仅需 {reflect, list}，从 MemoryService 取对应方法。
//
// M5-02.1：接入 SnapshotTimingScheduler（§11.5 / §19 M5-02）：
//   接管 run_start / periodic / before_dangerous / manual 四时机；fire-and-forget。
//   Orchestrator.runLoop 已调 onRunStart / onTurnComplete / onDangerousTool；本卡确保 deps 注入链路通。
//
// M5-05.1：接入 RecoveryService（§10.4 / §19 M5-05）：
//   bootstrap 启动时调 selfHealOnBoot() 扫描 running/awaiting_permission 会话并合成 danglingToolCall。
//   异常不阻塞内核启动。
//
// M5-07.1：接入 SessionLockRepository（§10.4 / §12.4 / §19 M5-07）：
//   启动期 sweepExpired（heartbeat 早于 now-TTL 视为崩溃遗留）；与 selfHealOnBoot 闭环。
//
// M5-08.1：接入 RuntimePool（§19 M5-08 / ADR-0042 Step 1）：
//   * 在 boot 完成、orchestrator/handlers 全部就绪后构造 RuntimePool，sessionLockRepo + poolMax 可配置。
//   * RuntimeHandle 暴露 pool 字段 + attachSession/detachSession 薄壳（直接走 pool.acquire/release）。
//   * shutdown 阶段先 pool.shutdown() 再走原路径。toolPath 顺序：boot → pool 就绪 → heartbeat.
//   * Step 2（v1.49+）：MultiInstancePool 接 utilityProcess 层级；接口不变。

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  ChannelStatus,
  SnapshotPort as ContractsSnapshotPort,
  EmbeddingBackend,
  EmbeddingModelSpec,
  LlmStreamChunk,
  MemoryEntry,
  MemoryInjectionLike,
  MemoryServiceHandle,
  PermissionDecision,
  PermissionDetail,
  PreservedFact,
  ProjectKeyId,
  ReflectContext,
  SemanticSearchService,
  Session,
  SessionId,
  SkillCatalogEntry,
  SkillServiceHandle,
  SnapshotConfig,
  TerminalsServiceHandle,
  TodoListItem,
  TodoStatus,
  ToolManifest,
  ToolServices,
  Tracer,
  VectorBackend,
  VectorIndexSpec,
  WorkingMemoryServiceHandle,
} from '@shanhai/contracts';
import {
  availableServiceCapabilities,
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  EMPTY_RUN_USAGE,
  EmbeddingConsentMissingError,
  newToolCallId,
} from '@shanhai/contracts';
import { deriveProjectKeyId } from '@shanhai/contracts/utils/project-key';
import {
  createSnapshotSelector,
  deriveRuleMatch,
  FilePermissionRuleStore,
  Guard,
  HeuristicPermissionClassifier,
  type PermissionClassifier,
  resolveTrustedSystemRoots,
  type SnapshotSelector,
} from '@shanhai/guard';
import {
  EmbeddingDownloader,
  MockLocalEmbeddingAdapter,
  OnnxLocalEmbeddingAdapter,
} from '@shanhai/providers';
import {
  CosineFallbackBackend,
  IndexBuilder,
  InMemoryIndexWriter,
  SqliteIndexSink,
  SymbolIndexer,
  selectVectorBackend,
} from '@shanhai/retrieval';
import type { DbHandle } from '@shanhai/storage';
import {
  ArtifactStore,
  closeDb,
  EventStore,
  externalizationDecision,
  HumanInputPendingRepository,
  MemoryGovernanceRepository,
  MemoryPackRepository,
  MemoryRepository,
  MemorySearchRepository,
  openDb,
  PendingInputRepository,
  PromptTranscriptRepository,
  RemoteRepository,
  runMigrations,
  ScheduledTaskRepository,
  ScheduledTaskRunRepository,
  SessionLockRepository,
  SessionRepository,
  SkinRepository,
  TraceRepository,
  TurnCheckpointRepository,
  UsageRepository,
  VectorIndexRepository,
  WorkingMemoryRepository,
} from '@shanhai/storage';
import { TracerImpl } from '@shanhai/telemetry';
import {
  ALL_M1_TOOLS,
  ALL_M3_TOOLS,
  ALL_SCHEDULE_TOOLS,
  ALL_SKILL_TOOLS,
  ALL_SKIN_TOOLS as ALL_SKIN_TOOLS_BUNDLED,
  // §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：§34.4.2 L5.1
  //   writeFileReadTracker LRU 在 session 关闭时显式清（详见 ADR-0065 §6）
  clearReadTracker,
  createRipgrepSearchService,
  createSemanticSearchService,
  // ADR-0085 / P1-4：precondition-gate 需要 read-tracker 视图
  getReadState,
  // §gate-compaction-fix：压缩后让 read-tracker 的读取区间失效
  invalidateReadSlices,
  // ADR-0094：持久终端会话服务（PTY 优先 / 子进程 fallback）—— 实例化后注入
  //   ctx.services.terminals（terminal_* 工具消费）并暴露到 RuntimeHandle（desktop 面板订阅）
  TerminalService,
  // ADR-0019 / P0-5：工具侧与 kernel 侧的 TodoStatus 契约桥接（completed ↔ done）只保留一份实现
  toCanonicalTodoStatus,
} from '@shanhai/tools-builtin';
import { parsePreservedFacts } from '../compactor/preserved-facts.ts';
import {
  type AssembleContextFn,
  type AuthorizeAdapter,
  createDefaultMemoryPolicy,
  createMemoryService,
  DefaultMarkdownWriter,
  GlobalCostCap,
  InMemoryHumanInputResumeStore,
  type SnapshotPort as KernelSnapshotPort,
  MemoryConsolidationService,
  type MemoryEmbeddingPort,
  MemoryPackService,
  type MemoryPackSnapshot,
  type MemoryService,
  MemoryStore,
  makeNoopSnapshot,
  NodeFileSystem,
  Orchestrator,
  RecoveryService,
  SessionBranchService,
  SessionHistoryService,
  SnapshotTimingScheduler,
  SQLiteHumanInputBridge,
  ToolPipeline,
  type ToolPipelineHooks,
  ToolRegistry,
  TurnCheckpointService,
  WorkingMemoryService,
} from '../index.ts';
import { renderWorkingMemoryForInjection } from '../memory/working-memory-injector.ts';
import { LoopGuard } from '../orchestrator/loop-guard.ts';
import { StageDetector } from '../orchestrator/stage-detector.ts';
// §compaction-watchdog：压缩摘要调用复用 run 主链路的流式看门狗
import {
  resolveStreamWatchdogTimeouts,
  withStreamWatchdog,
} from '../orchestrator/stream-watchdog.ts';
import { loadProjectKnowledge } from '../prompt/project-knowledge-loader.ts';
import { createLlmPermissionClassifier } from '../security/llm-permission-classifier.ts';
import { PermissionAuditLog } from '../security/permission-audit.ts';
import { createScheduleService, type KernelScheduleService } from '../task/index.ts';
import { createVisionRepair } from '../tools/vision-repair.ts';
import { type PoolSessionHandle, RuntimePool, type RuntimePoolOptions } from './runtime-pool.ts';

export type RuntimeState = 'init' | 'boot' | 'ready' | 'shutdown' | 'exited';

export interface RuntimeHandle {
  state: () => RuntimeState;
  // v1.84 §B：当前 runtime 的 projectKey / userId（来自 RuntimeBootstrapOptions）
  //   装配层（CLI / desktop）在 orchestrator.start({ ... }) 时透传给 StartInput.reflectProjectKey/UserId
  //   —— 这样 reflect 写入的 memory 才会带正确 scope，fail-closed recall 才能命中。
  //   缺省 undefined：CLI 单用户场景透传 projectKey；desktop 多用户场景补 userId。
  projectKey: string | undefined;
  userId: string | undefined;
  // §10.4 / §19 M5-07 — session_lock 句柄（desktop/CLI 用于 acquire/heartbeat/release）
  sessionLockRepo: SessionLockRepository;
  sessionRepo: SessionRepository;
  eventStore: EventStore;
  /** 附件 ingest 复用 runtime 的 ArtifactStore（与工具外部化同一实例，别名不重复）。 */
  artifacts: ArtifactStore;
  /** 附件原件落盘根目录（<dataDir>/attachments/...）。 */
  dataDir: string;
  toolRegistry: ToolRegistry;
  pipeline: ToolPipeline;
  orchestrator: Orchestrator;
  snapshotSelector: SnapshotSelector;
  // §human-input §cross-restart-recovery：进程内人类输入桥（SQLite-backed），
  //   暴露给 desktop IPC router 用于 listPending / submit / cancel。
  humanInput: SQLiteHumanInputBridge;
  // §human-input：SQLite-backed 的 human_input_pending 行 repo，给 IPC 路由直接读。
  humanInputRepo: HumanInputPendingRepository;
  // ADR-0094：持久终端会话服务（desktop 面板经 onOutput/onState 订阅输出流与状态；
  //   terminal.control 窄通道直调；session released 时 releaseSession 回收全部终端）。
  terminals: TerminalsServiceHandle;
  // §remote-v1：飞书远程控制层（绑定 / 待办映射 / 事件幂等）持久化句柄。
  remoteRepo: RemoteRepository;
  // 皮肤系统：SkinRepository 句柄（IPC router + 工具消费）
  skinRepo: SkinRepository;
  // P2：运行中排队消息持久化 repo（desktop IPC 队列的落盘适配器）
  pendingInputRepo: PendingInputRepository;
  // M5-02.1：快照时机调度器（构造完成待 orchestrator 接入）
  snapshotTiming: SnapshotTimingScheduler;
  // 「一键回退到某次输入之前」：轮次回退点服务（文件 + 提示词）
  //   * ToolPipeline 通过 preWriteBarrier 在首次写操作前懒捕获
  //   * IPC 层通过 beginTurn / finalizeTurn 维护事件锚点
  turnCheckpoints: TurnCheckpointService;
  // M5-19.1：费用熔断 + UsageRepository
  costCap: GlobalCostCap;
  usageRepo: UsageRepository;
  // §10.6 v2：多规则定时任务服务（schedule_* 工具 / 桌面面板消费）
  //   v1 TaskQueue / TaskScheduler 已随 §10.6 v1 下线移除。
  scheduleService: KernelScheduleService;
  // M3-12.2：完整 MemoryService
  memoryService: MemoryService;
  /**
   * P2：手动刷新稳定记忆包（设置面板「整理记忆」入口）。
   *   - 忽略 delta 门槛，立即编译
   *   - 内容与当前 published 完全一致时 no-op（不 bump version、不改 cache 前缀）
   *   - 注入关闭时仍可手动调用；是否注入由 memoryInjectionEnabled 控制
   */
  refreshMemoryPack: () => MemoryPackSnapshot | null;
  // P4：Pack 预览 / 版本列表 / 回滚（设置面板）
  memoryPackService: MemoryPackService;
  // P4：待确认队列 + 固化（设置面板 / CLI）
  memoryGovernanceRepo: MemoryGovernanceRepository;
  memoryConsolidation: MemoryConsolidationService;
  // M3-04 + M5-04 §19 验收：vector 索引存储 + 重建 hook（restore 后清理索引）
  vectorIndexRepo: VectorIndexRepository;
  /**
   * §19 M5-04 验收「回滚后索引失效重建」：
   *   工具侧 `checkpoint_restore.executed=true` 后由 CLI/desktop 上层（监听
   *   `tool.call.completed` + toolName='checkpoint_restore'）调用本 hook：
   *     * 内部调 `vectorIndexRepo.deleteChunksByPaths(projectKey, paths ?? [])`
   *       → 部分恢复：paths 指定 → 仅删这些路径的 chunks；全量：paths=[] → 清空 + chunk_count=0
   *     * 返回 `deletedPaths + remainingChunks` 给上层决策是否触发 IndexBuilder.rebuild
   *
   *   §3.2 DI：本 hook 不依赖具体 embedding 实现 / file scanner；上层（CLI/desktop / Phase 4
   *   desktop）可拼装 `IndexBuilder + scanner` 在 `onCheckpointRestore` 之后调 rebuild。
   */
  onCheckpointRestore: (
    projectKey: string,
    paths?: readonly string[],
  ) => Promise<{ deletedPaths: number; remainingChunks: number }>;
  /**
   * §19 M5-22 性能轮：全量索引重建
   *   内部调 `indexBuilder.fullRebuild(workspaceRoot, projectKey, embeddingBackend)`：
   *     * scanner 扫 workspace → FileEntry[] → chunks → buildAll
   *     * 默认 ignore = DEFAULT_INDEX_IGNORE（node_modules / .git / dist 等）
   *     * 单文件 > 2MB 跳过
   *     * maxDepth = 8
   *   返回 `{ totalFiles, totalChunks, succeeded, failed, lastError, scannedFiles, skippedFiles, scanDurationMs }`
   *
   *   §3.2 DI：依赖 runtime 已装配的 `embeddingBackend`（A-2 / M6-04）；
   *   不依赖具体 file scanner —— `IndexBuilder.scanWorkspace` 自闭环。
   *   §0.1 硬规则 10：失败不抛（吞错 + 记录到 result.lastError）。
   *
   *   典型用法：
   *     1) 用户「checkpoint_restore.executed=true」触发 onCheckpointRestore
   *     2) 装配层（CLI / desktop）监听 → 调 rt.fullRebuild(workspaceRoot, projectKey)
   *     3) IndexBuilder 重新扫描 + 重建索引
   */
  fullRebuild: (
    workspaceRoot: string,
    projectKey: string,
  ) => Promise<{
    totalFiles: number;
    totalChunks: number;
    succeeded: number;
    failed: number;
    lastError: string | null;
    scannedFiles: number;
    skippedFiles: number;
    scanDurationMs: number;
  }>;
  // M5-05.1：RecoveryService（已在 boot 阶段自愈）
  recoveryService: RecoveryService;
  // §19 M5-17 / ADR-0051：trace 持久化（v1 = process 内 TracerImpl + sink 落 §12.1 trace 表）
  traceRepository: TraceRepository | null;
  // §19 M5-17 / ADR-0051：tracer 进程内 handle（缺省 = 自建 TracerImpl + sink → traceRepository）
  tracer: Tracer;
  // §10.4 规则 3 / §47：probeUncommittedSnapshot — 检测 SIGKILL 残留的 pending capture
  probeUncommittedSnapshot: () => Promise<{
    hasUncommitted: boolean;
    checkpointId?: string;
    reason?: string;
  }>;
  // §10.4 规则 3 / §47：clearUncommittedSnapshot — 用户决定保留/回滚 后调
  clearUncommittedSnapshot: () => Promise<void>;
  // M5-15.1：Guard（权限决策 + YOLO 三要素 + 不可豁免项）
  guard: Guard;
  // 权限决策审计（JSONL + 内存聚合；summary() 给出候选规则）
  permissionAudit: PermissionAuditLog;
  // A-2 / ADR-0023：语义通道（mock embedding + cosine-js 后端）。可被上层 / 测试访问
  semanticService: SemanticSearchService;
  // A-2 / ADR-0023：vector 后端（cosine-js）；semantic indexer 装配（M5-22）时直接写入
  vectorBackend: VectorBackend;
  // A-2 / ADR-0023：embedding 后端（mock）；M6-04 接真后替换
  embeddingBackend: EmbeddingBackend;
  // §19 M3-01 / ADR-0056：channel 实际启用状态（embedding / vector / semantic）+ 降级原因
  //   用途：renderer 状态栏可见「向量检索已降级为 cosine-js」等提示；
  //   v1 字段：embeddingKind / vectorKind / semanticEnabled / degraded / reason
  //   后续：M3-01 sqlite-vec 装配卡把 vectorKind 接入 selectVectorBackend 的 actualKind 透传
  channelStatus: ChannelStatus;
  // §19 M5-08 / ADR-0042 Step 1：RuntimePool（多 session 并行）
  pool: RuntimePool;
  /**
   * §19 M5-09 / ADR-0046 — 会话历史管理（搜索 / 标签 / 归档 / 导出）
   *   list / setTags / setArchived / exportJson / search 五方法；
   *   注入到 ctx.services.history（RuntimeHandle.historyService）。
   *   IpcRouter RouterOptions.history 显式 bind 后 5 channel 路由可用。
   */
  historyService: SessionHistoryService;
  /**
   * §branch — 会话分支服务：把「截至某个 run 结论」的上下文完整复刻到新会话。
   *   注入到 IpcRouter（RouterOptions.sessionBranch）后 shanhai.session.branch 可用。
   */
  sessionBranchService: SessionBranchService;
  /** pool.acquire(sessionId) 的薄壳，方便 caller 不必直接 import pool。 */
  attachSession: (sessionId: SessionId) => PoolSessionHandle;
  /** pool.release(sessionId) 的薄壳。 */
  detachSession: (sessionId: SessionId) => boolean;
  shutdown: () => Promise<void>;
}

export interface RuntimeBootstrapOptions {
  dataDir: string;
  // M5-03.1：当前工作区根（影响 SnapshotSelector 的 isReady/capture/restore）
  // 缺省 = process.cwd()
  workspaceRoot?: string;
  // M5-03.1：快照配置；缺省仅启用 fileBackup
  snapshotConfig?: SnapshotConfig;
  // M5-19.1：全局日 / 月费用上限（Usd；null = 不限制）
  dailyCostUsdCap?: number | null;
  monthlyCostUsdCap?: number | null;
  // A-2 / ADR-0023：embedding 配置（spec 决定 MockLocalEmbeddingAdapter 的 prefix / dims）；
  //   缺省 = DEFAULT_LOCAL_EMBEDDING_SPEC（multilingual-e5-small，384 dim）
  embeddingSpec?: EmbeddingModelSpec;
  // A-2：项目键（semantic channel 索引键）；缺省 = 'default'
  projectKey?: string;
  // v1.84 §B / §7.1：用户级 longterm 记忆的 userId（缺省不投递 user 级 longterm）
  userId?: string;
  // M5-记忆注入开关（v1.87）：默认关。开启时 recallMemoryBlock 才会产出非空 block。
  //   desktop 主进程读 ~/.shanhai/config.json 的 memory.injectionEnabled；
  //   未注入时回退到环境变量 SHANHAI_MEMORY_INJECTION；都没有则 false。
  //
  // v1.92+：改成「getter 形式」让运行时热生效。options 接受两种形态：
  //   * boolean：旧 API，自动包成 `() => boolean` 闭包（CLI / 测试不动）
  //   * () => boolean：每次 assembleContext 都现取最新值（desktop 用可变变量驱动）
  // 运行时切值后，**下一个 run 的下一条 LLM 调用**即按新开关走；
  // 当前正在跑的 run 沿用旧值（中途切上下文会让 LLM 困惑）。
  memoryInjectionEnabled?: boolean | (() => boolean);
  providers?: {
    chat(req: {
      role: string;
      messages: unknown[];
      tools?: unknown[];
      meta: { sessionId: string; runId: string; purpose: string; attempt: number };
    }): AsyncIterable<unknown>;
  };
  // §9.5 接线：H-1 / ADR-0028；MCP 工具经由外部 McpBridge.attachToRegistry() 注入。
  //   kernel 不依赖 @shanhai/plugins（保持 §3.2 分层），由 CLI/desktop 拿到
  //   RuntimeHandle.toolRegistry 后自行连 MCP。这里只保留一个晚于 boot 的 hook：
  //   runtime 已经 ready、toolRegistry 已注册 builtin，但 orchestrator 还没消费任何事件，
  //   此时挂上 MCP 工具会让后续 select()/orchestrator 立即看到。
  onAfterBoot?: (rt: ToolRegistry) => void | Promise<void>;
  // P0-1 / ADR-0032：headless YOLO 模式（§11.2 规则 5 + §19 M5-15）
  //   true 即在 Guard 上 setYolo(true, confirmation)；
  //   destructive 永远 ask，workspaceRoot 不匹配永远 ask，TTL 默认 24h。
  yolo?: {
    enabled: boolean;
    understoodRisks: string[];
    expiresAt?: string;
    // 提示语（stderr 警告）：让用户能审计自己开 yolo 时同意了什么
    notice?: string;
  };
  // P0-2：headless 审批策略——ask 分支默认走 allow_once（不退化为 deny）。
  //   本卡新增 I-2 完全实装：让模型在写文件 / run_command 时不被卡死。
  //   true 时 ask 分支静默放行并 stderr 警告；false 时 ask 分支按 deny 处理
  //   （旧行为，留给未来接 IPC 审批 UI 时使用）。
  headlessAutoApprove?: boolean;
  /**
   * 交互式审批回调（desktop 注入）。
   *   注入后 ask 分支不再静默放行，而是 await 本回调 —— 由 UI 决定 allow / deny。
   *   未注入时退回 headlessAutoApprove 行为（CLI / 测试不变）。
   *   ctx 提供 sessionId / workspaceRoot，供 UI 展示「哪个项目、哪个会话」并要求人工审核。
   */
  requestPermissionDecision?: (
    detail: import('@shanhai/contracts').PermissionDetail,
    ctx: import('@shanhai/contracts').ToolExecutionContext,
  ) => Promise<import('@shanhai/contracts').PermissionDecision>;
  /**
   * P1.5：控制面（AgentHub）全量审批。
   *   true 时 promptLevel=notice 也不在本地放行，而是走 requestPermissionDecision，
   *   让工作区内的常规写入/执行同样经过审批网关。默认 false（交互式 UI 不被打断）。
   */
  forcePermissionPrompt?: boolean;
  /**
   * 权限规则表增删时回调（装载恢复不触发）。
   *   desktop 装配层用它向 renderer 推 `shanhai.permission.changed`，
   *   让设置页在审批沉淀规则后实时刷新，而不必重新打开面板。
   */
  onPermissionRulesChanged?: () => void;
  /**
   * 审批模式（三档）：strict / balanced / open。缺省 balanced。
   *   strict  = 规则判不了就人工；balanced = 灰色区交给分类器；open = 除毁灭级全放行。
   */
  permissionMode?: import('@shanhai/contracts').PermissionMode;
  /**
   * 是否把系统临时目录 / 常见构建缓存目录视为常规可写范围。
   *   桌面端开启后，%TEMP%、.m2、.gradle、.npm 等不再因「工作区外」弹窗；
   *   缺省 false（CLI / 测试保持严格的越界语义）。
   */
  trustedSystemRoots?: boolean;
  /**
   * 额外的受信任根（绝对路径）—— 读 + 写都豁免越界判定。
   *   与 trustedSystemRoots 的关系：trustedSystemRoots=true 时自动加上系统临时目录
   *   / 构建缓存；本字段在此基础上追加（如用户级技能目录 ~/.dsh/skills）。
   *   合并后传入 Guard.additionalRoots，binder.contains() 对这些路径返回 true。
   */
  additionalRoots?: string[];
  /**
   * 受信任写根（技能 / 用户级配置目录，绝对路径）。
   *   仅对声明了 effects 的写入生效：create_skill(scope=user) 写 ~/.dsh/skills
   *   不再被判越界弹窗；run_command / write_file 仍按工作区边界审核。
   */
  trustedWriteRoots?: string[];
  /**
   * 灰色区分类器实现：'llm'（默认，需 providers.chat）/ 'heuristic' / 'off'。
   *   没有 provider 时 llm 自动降级为 heuristic（仍不会放行不确定操作）。
   */
  permissionClassifier?: 'llm' | 'heuristic' | 'off';
  /** 分类器单次调用超时（毫秒，默认 8000） */
  permissionClassifierTimeoutMs?: number;
  /**
   * §remote-v1：ask_user 挂起默认超时（毫秒）。
   *   缺省 = SQLiteHumanInputBridge 的 24 小时（手机远程审核场景）。
   *   desktop / daemon 可用 config.remote.askUserTimeoutMs 覆盖。
   */
  humanInputTimeoutMs?: number;
  // M3-02：测试旁路开关。当为 true 时 bootstrapRuntime 用 MockLocalEmbeddingAdapter
  //   替代 OnnxLocalEmbeddingAdapter（避免测试环境必须下载真实 ONNX 模型）。
  //   生产代码路径不应设置此标志（QQ-0006/ADR-0018：禁止静默占位）。
  forceMockEmbedding?: boolean;
  // §19 M5-17 / ADR-0051：trace 注入（缺省 = new TracerImpl() 内部栈；v1 无落盘）
  tracer?: Tracer;
  // M6-04：本地 embedding 模型自动下载（§5.6.5）。当 OnnxLocalEmbeddingAdapter
  //   构造失败（ConfigInvalidError + 缺模型）且本字段非 null 时，bootstrapRuntime
  //   会先用 EmbeddingDownloader 拉取 spec.artifacts → 再重试构造。
  //   默认 true：用户体验优先；测试可设 false 维持历史行为。
  //   必须与 transformProviderHub 上的 allowedHosts 配套（§15.5 隐私红线）。
  embeddingDownloader?: {
    downloader: import('@shanhai/providers').Downloader;
    onProgress?: (e: import('@shanhai/providers').EmbeddingDownloadProgress) => void;
  } | null;
  allowAutoEmbeddingDownload?: boolean;
  // §0.1 hard rule 10：默认允许 ONNX 模型缺失时降级到 MockLocalEmbeddingAdapter
  //   （stderr 警告）。CLI / desktop 默认 true（让 shanhai run / 桌面启动可用）；
  //   测试可显式 opt-out 以验证「模型缺失即抛错」分支。
  disableMockEmbeddingFallback?: boolean;
  // M5-10 / §10.6 v1 下线：taskPollIntervalMs 已随 TaskScheduler 一并移除
  // M5-10：测试旁路（确定性时间 + ID）
  now?: () => Date;
  idFactory?: () => string;
  // §19 M5-08 / ADR-0042 Step 1：RuntimePool 容量上限（≥1）。缺省 = 4
  //   （DESK 验收「4 个会话并行不串流」；CLI 路径不变）。
  poolMax?: number;
  // §19 M5-08：可选注入 pool 装配 hooks（test 走 fake timers / 自定义 now）
  poolOptions?: Omit<RuntimePoolOptions, 'sessionLockRepo' | 'poolMax' | 'ownerPid' | 'now'> & {
    ownerPid?: number;
    now?: () => string;
  };
  // §19 M4-10 / ADR-0055：Skill 自动激活 classifier（duck-type，plugins / SkillsLoaderRuntime 实现）
  //   缺省 = undefined → PromptBuilder 不跑 classifier（CLI headless 场景）；
  //   desktop / 测试可注入已 scan 完的 SkillsLoaderRuntime 实例。
  skillClassifier?: import('../prompt/skill-classifier.ts').SkillClassifierLike;
  skillClassifierConfig?: import('../prompt/skill-classifier.ts').ClassifierConfig;
  /**
   * DeepSeek Harness 式 Skills：
   *   - skillCatalog：每轮注入 system `<available_skills>` 的轻量目录（name + description）
   *   - skills：挂到 ctx.services.skills，供模型调用 `skill` 工具加载正文
   * 缺省 → 不注入目录、skill 工具显式报 service_unavailable。
   */
  skillCatalog?: () => readonly SkillCatalogEntry[];
  skills?: SkillServiceHandle;
  // §19 M3-01 / P1-B：vector 后端配置（与 §5.6.4 三向校验落库 embedding_backend/model/dims 对齐）
  //   - vectorSpec 缺省 = { backend: 'sqlite-vec', model: embeddingSpec.id, dims: embeddingSpec.dimensions }
  //   - sqliteVecExtensionPath 缺省 = <dataDir>/native/<platform>-<arch>/vec0.<dll|so|dylib>
  //     路径不存在 → selectVectorBackend 自动降级 cosine-js + reason 透传
  //   - sqliteVecEntryPoint 缺省 = 'sqlite3_vec_init'（selectVectorBackend 内部）
  vectorSpec?: VectorIndexSpec;
  sqliteVecExtensionPath?: string;
  sqliteVecEntryPoint?: string;
  // §19 M3-02 验收第 5 条 / P1-A：API embedding 显式声明（§15.5 隐私断言）
  //   - embeddingBackendKind 缺省 = 'local-onnx'（不主动走 API；§0.4 显式失败）
  //   - caller 显式声明 'api' 才触发 consent 检查（避免误触发）
  //   - embeddingConsentChecker 钩子：返 false → 抛 EmbeddingConsentMissingError
  //   - 缺省 = undefined → 不检查（向后兼容，CLI 显式声明才会触发）
  embeddingBackendKind?: 'api' | 'local-onnx' | 'mock';
  embeddingConsentChecker?: (dataDir: string) => Promise<boolean>;
  // ADR-0085 / P1-4：precondition-gate 开关。
  //   缺省 = { disabled: false }（开启：阻断重复 read / 同 args 失败重试）
  //   disabled = true 时 gate 整体放行（保留旧行为）
  preconditionGate?: { disabled?: boolean };
  runLimits?: import('../orchestrator/orchestrator.ts').RunLimits;
  // J-3 / P1：上下文窗口（tokens）。数字=固定；函数=按 session 现取
  //   （切模型后下一次 run 生效）。缺省 120000。
  windowTokens?: number | ((sessionId: SessionId) => number | undefined);
}

// §12.4 / §19 M5-07：session_lock TTL（heartbeat_at 早于 now-TTL 即视为崩溃遗留）
const SESSION_LOCK_TTL_MS = 30000;

/**
 * pid 对应进程是否仍存在（用于清理「进程已退出但锁还在」的残留）。
 *   - process.kill(pid, 0) 只做存在性探测，不投递真实信号
 *   - EPERM = 进程存在但当前进程无权限 → 视为存活（不能误删别人的锁）
 *   - 非法 pid（≤0 / 非整数）→ 视为死亡
 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function bootstrapRuntime(opts: RuntimeBootstrapOptions): Promise<RuntimeHandle> {
  let state: RuntimeState = 'init';
  // §Cache-diag / P4：缓存前缀诊断日志落 <dataDir>/cache-diag.log。
  //   env 优先（排障时可指到别处）；SHANHAI_CACHE_DIAG=0 可整体关闭。
  if (process.env['SHANHAI_CACHE_DIAG_FILE'] === undefined) {
    process.env['SHANHAI_CACHE_DIAG_FILE'] = path.join(opts.dataDir, 'cache-diag.log');
  }
  // §19 M3-02 / P1-A / ADR-0058：API embedding 启用前检查用户授权
  //   - 缺省 embeddingBackendKind = 'local-onnx'（与 buildSearchChannels 里的 wantedEmbeddingKind 一致）
  //     即 caller 不显式声明 'api' → 不走 consent 检查（向后兼容）
  //   - caller 显式声明 'api' 但 embeddingConsentChecker 返 false → 抛 EmbeddingConsentMissingError
  //     （§0.4 显式失败 + §15.5 隐私断言）
  const embeddingBackendKind: 'api' | 'local-onnx' | 'mock' =
    opts.embeddingBackendKind ?? (opts.forceMockEmbedding === true ? 'mock' : 'local-onnx');
  if (embeddingBackendKind === 'api' && opts.embeddingConsentChecker) {
    const granted = await opts.embeddingConsentChecker(opts.dataDir);
    if (!granted) {
      throw new EmbeddingConsentMissingError({
        message: `API embedding requires user consent; write a 'api-embedding' consent record to <dataDir>/embeddings/consent.json first (run PrivacyConsentDialog or call writeConsent() directly).`,
        details: { dataDir: opts.dataDir, backendKind: 'api' },
      });
    }
  }
  const db = openDb({ readonly: false, filePath: `${opts.dataDir}/shanhai.db` });
  runMigrations(db);

  const sessionRepo = new SessionRepository(db);
  const eventStore = new EventStore(db);
  // 方案 A：跨轮完整 prompt transcript（每个 session 最近一次 run 的 LlmMessage[]）
  const promptTranscriptRepo = new PromptTranscriptRepository(db);
  // P2：运行中排队消息持久化（崩溃 / 重启后恢复）
  const pendingInputRepo = new PendingInputRepository(db);
  const sessionLockRepo = new SessionLockRepository(db);
  // 皮肤系统：SkinRepository（save_skin / list_skins / delete_skin 工具 + IPC 消费）
  const skinRepo = new SkinRepository(db);
  // 适配 SkinRepository → SkinServiceHandle（工具侧消费接口）
  const skinService: import('@shanhai/contracts').SkinServiceHandle = {
    list: () =>
      skinRepo.list().map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        source: s.source,
        tokens: s.tokens,
      })),
    get: (id) => {
      const s = skinRepo.getById(id);
      return s ? { id: s.id, name: s.name, tokens: s.tokens } : null;
    },
    save: (input) => {
      const s = skinRepo.create({
        id: input.id ?? `skin-${Date.now()}`,
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        source: (input.source ?? 'user') as never,
        tokens: input.tokens,
      });
      return { id: s.id, name: s.name, source: s.source, tokens: s.tokens };
    },
    delete: (id) => skinRepo.delete(id),
  };
  // §19 M5-09 / ADR-0046：构造 SessionHistoryService（鸭子类型依赖 repo / eventStore）
  const historyService = new SessionHistoryService({ repo: sessionRepo, events: eventStore });
  // §branch：会话分支服务（复制事件前缀 + 从事件重建 LLM 上下文到新会话）
  const sessionBranchService = new SessionBranchService({
    sessions: sessionRepo,
    events: eventStore,
    transcript: promptTranscriptRepo,
  });
  const toolRegistry = buildBuiltinToolRegistry(opts.skills !== undefined);

  // 「一键回退到某次输入之前」：轮次回退点服务（文件快照 + 事件锚点）
  //   - 懒捕获：只有本轮发生写操作时才落盘快照（只读轮次零成本）
  //   - 崩溃恢复：启动时处理上次残留的 rollback journal
  const turnCheckpoints = new TurnCheckpointService({
    dataDir: opts.dataDir,
    repo: new TurnCheckpointRepository(db),
    events: eventStore,
    sessions: sessionRepo,
    // 方案 A：checkpoint 回退会截断事件流，必须同步清掉旧 transcript
    transcript: promptTranscriptRepo,
  });
  try {
    await turnCheckpoints.recoverIfNeeded();
  } catch (e) {
    // §0.1 硬规则 10：恢复失败不阻塞内核启动
    process.stderr.write(`[turn-checkpoint] recovery skipped: ${(e as Error).message}\n`);
  }
  // 启动后延迟做一次快照仓库维护（孤儿仓库清理 + 显式 gc），不阻塞启动：
  //   gc.auto=0 关闭了自动回收，长期只删 ref 会让影子仓库持续膨胀。
  try {
    const timer = setTimeout(() => {
      void turnCheckpoints.maintainStorage();
    }, 10_000);
    timer.unref();
  } catch {
    /* ignore */
  }

  // M5-03.1：解析 workspaceRoot + snapshotConfig 缺省值
  const workspaceRoot = opts.workspaceRoot ?? process.cwd();
  const { kernelSnapshotPort, snapshotSelector } = await selectSnapshotPort(workspaceRoot, opts);

  // M5-19.1：UsageRepository（聚合查询）+ GlobalCostCap（决策）
  const usageRepo = new UsageRepository(db);
  // §10.6 v2：多规则定时任务存储
  const scheduledTaskRepo = new ScheduledTaskRepository(db);
  const scheduledTaskRunRepo = new ScheduledTaskRunRepository(db);
  // §19 M4-11 / ADR-0054：注入 usageRepo 让 costCap.snapshot() 返真实数据
  //   （slash /budget 命令读取）
  const costCap = new GlobalCostCap({
    dailyCapUsd: (opts.dailyCostUsdCap ?? null) as never,
    monthlyCapUsd: (opts.monthlyCostUsdCap ?? null) as never,
    ...(usageRepo ? { usageRepo } : {}),
  });

  // M3-12.2：完整装配 MemoryService（MemoryStore + MarkdownWriter + WorkingMemoryService）
  //   拆出 helper 以让主函数 cognitive complexity ≤ 15
  //
  // P1：embedding 后端在 buildSearchChannels（下方 await）才就绪；这里用 getter 延迟注入，
  //   recall 发生在 run 期间，那时端口已赋值。未就绪时 hybrid recall 自动只用 FTS + 先验。
  let memoryEmbeddingPort: MemoryEmbeddingPort | null = null;
  const {
    memoryService,
    memoryServiceHandle,
    workingMemory,
    workingMemoryHandle,
    memorySearchRepo,
    memoryGovernanceRepo,
    memoryConsolidation,
  } = buildMemoryHandles(db, opts.dataDir, () => memoryEmbeddingPort);

  // P2：Stable Memory Pack —— 编译 / epoch 发布 / run 内冻结由 buildAssembleContext 负责，
  //   本服务只做「编译 + 发布决策 + 持久化」。
  const memoryPackService = new MemoryPackService({
    repo: new MemoryPackRepository(db),
    search: memorySearchRepo,
    ...(opts.now ? { now: opts.now } : {}),
  });

  // A-3 / ADR-0024：把 @shanhai/kernel 的 WorkingMemoryService 包成 contracts 同步接口
  //   WorkingMemoryServiceHandle。工具层只消费 contracts 接口（todo_writeTool /
  //   scratchpadWriteTool 经 ctx.services.working 拿到此 handle）；runtime 装配时把
  //   kernel 工作记忆四组件中的两个（S scratchpad + T todo）暴露为 replaceTodos /
  //   upsertScratchpad —— FileTouchSet / OpenQuestions 由 kernel 内部维护，工具不直接调用。
  //   拆出 buildMemoryHandles helper（含两个 handle；workingRepo 在 helper 内构造）。

  // M5-15.1：构造 Guard（§11.2 权限决策 + YOLO 完整流程 + 不可豁免项）
  //   YOLO 三要素：风险清单（understoodRisks[]）+ 路径（workspaceRoot）+ TTL（expiresAt）
  //   不可豁免项：destructive 类工具永远 ask，即使 YOLO（§11.2 规则 4）
  //   工作区外：永远 ask（§11.2 规则 3）
  //   集成：runtime-bootstrap 暴露 guard 字段给上层调用 setYolo / revoke / 添加规则
  const permissionAudit = new PermissionAuditLog(`${opts.dataDir}/permission-audit.jsonl`);
  const guard = await buildGuardAndYolo(workspaceRoot, opts, permissionAudit);

  // J-1 / ADR-0033 · L1.4：StageDetector + LoopGuard 实例化（heuristic 默认；classifier 关闭）
  //   这两个对象随 run 推进持续更新 state；assembleContext 闭包直接 close over 它们读最新值
  const stageDetector = new StageDetector({
    mode: 'heuristic',
    classifierEnabled: false,
    stickyTurns: 3,
  });
  const loopGuard = new LoopGuard({
    windowSize: 10,
    repeatThresholdNudge: 3,
    repeatThresholdStrategy: 4,
    repeatThresholdAsk: 5,
    failedEditThreshold: 3,
    failedEditAskThreshold: 5,
    noProgressThreshold: 8,
    budgetBurnMultiplier: 3,
    budgetBurnWindow: 5,
    turnLimitMax: 60,
  });

  // A-1 / ADR-0022 + A-2 / ADR-0023 + M6-04-2：retrieval + semantic 通道装配（拆出 helper）
  //   异步：buildSearchChannels 现在 await auto-download（§5.6.5）；缺模型 + 配置了
  //   embeddingDownloader → EmbeddingDownloader.downloadModel() → 拉完再重试构造 OnnxLocal。
  const { retrievalService, semanticService, embeddingBackend, vectorBackend, channelStatus } =
    await buildSearchChannels(workspaceRoot, db, opts);

  // P1：把 embeddingBackend 包成 MemoryEmbeddingPort（记忆侧 passage / query 前缀由
  //   backend 内部按 purpose 处理，这里只做「失败返回 null」的降级）。
  memoryEmbeddingPort = {
    get model() {
      return embeddingBackend.spec.id;
    },
    get dimensions() {
      return embeddingBackend.dimensions;
    },
    async embed(text, purpose) {
      try {
        const [vec] = await embeddingBackend.embed({
          inputs: [text],
          model: embeddingBackend.spec.id,
          purpose,
        });
        return vec ?? null;
      } catch {
        return null;
      }
    },
  };

  // P1：启动对账 + 后台补向量（不阻塞 boot；失败静默）
  try {
    memorySearchRepo.ensureFtsIndexed();
  } catch {
    // 索引可重建
  }
  // 曝光/归因日志只保留最近 30 天（每次启动清一批，避免无限增长）
  try {
    memoryService.pruneTelemetry();
  } catch {
    // 清理失败不影响启动
  }
  void memoryService.backfillVectors(200).catch(() => undefined);

  // codeintel_symbols / definition / impact 的符号索引服务。
  //   之前这里恒为 undefined，工具永远返回 "symbol indexer not provided"。
  //   真实日志：codeintel_symbols 全部失败。现在装配 in-memory writer，并由工具在
  //   调用时按 path 惰性索引（indexPath），避免 bootstrap 阶段扫穿整个 workspace。
  const symbolIndexer = new SymbolIndexer({
    projectKey: opts.projectKey ?? 'default',
    workspaceRoot,
    writer: new InMemoryIndexWriter(),
  });

  // §19 M5-04 + M3-04：vector index 装配（SqliteIndexSink + 占位 IndexBuilder + onCheckpointRestore hook）
  const { vectorIndexRepo, indexBuilder, onCheckpointRestore } = buildVectorIndexHooks(db);
  void indexBuilder; // 占位：M5-22 性能轮接入 scanner；当前仅暴露接口

  // M5-02.1：SnapshotTimingScheduler（接管 run_start / periodic / before_dangerous / manual）
  //  duck-type：kernelSnapshotPort 暴露 capture(reason, targets) 接口，结构上兼容 SnapshotPortLike。
  const snapshotTiming = new SnapshotTimingScheduler(kernelSnapshotPort as never);

  // 工具结果外部化（§6.3）：原文落盘 + 会话内元数据 sidecar（manifest L0/L1）。
  //   工具结果超阈值时由 pipeline 写入这里，上下文只留 artifact id / 摘要。
  const artifactStore = new ArtifactStore({
    baseDir: `${opts.dataDir}/artifacts`,
    inlineThreshold: 8 * 1024,
    maxBytesPerSession: 500 * 1024 * 1024,
  });

  // M5-03.1 + P0-2 / ADR-0032：构造 ToolPipeline + orchestrator。
  //   拆出 helper 以让 bootstrapRuntime 的 cognitive complexity ≤ 15。
  const headlessAutoApprove = opts.headlessAutoApprove ?? true;
  // 写前回退点可用 → 工作区内删除可降级为 notice（仍由快照兜底）。
  //   barrier 恒存在，真正决定「能不能兜底」的是 git 是否可用：
  //   无 git 时文件快照缺失，删除必须回到需审批，不能按可回滚放行。
  guard.setReversibleDeletes(await turnCheckpoints.isFileSnapshotAvailable());
  const pipeline = buildHeadlessToolPipeline(
    guard,
    kernelSnapshotPort,
    headlessAutoApprove,
    artifactStore,
    opts.requestPermissionDecision,
    turnCheckpoints.barrier,
    opts.forcePermissionPrompt ?? false,
    permissionAudit,
  );

  // §19 M5-17 / ADR-0051：tracer 缺省自建 TracerImpl（进程内）；通过 onSpanEnd sink
  //   把 end 后的 span 推到 TraceRepository（§12.1 trace 表）落盘。
  //   CLI / desktop 后续通过 RuntimeHandle.traceRepository.queryByRun 拉数据。
  const traceRepository = opts.dataDir ? new TraceRepository(db) : null;
  const tracer =
    opts.tracer ??
    new TracerImpl(
      traceRepository
        ? {
            onSpanEnd: (span) => {
              // §0.1 硬规则 10：失败不抛（TraceRepository.append 自己已 try/catch）
              traceRepository.append({
                id: span.id,
                parentId: span.parentId,
                traceId: span.traceId,
                name: span.name,
                kind: span.kind,
                startedAt: span.startedAt,
                durationMs: span.durationMs,
                status: span.status === 'running' ? 'ok' : span.status, // v1 不持久化 running 态
                attrs: span.attrs,
                ...(span.tokens ? { tokens: span.tokens } : {}),
                ...(span.costUsd !== undefined ? { costUsd: span.costUsd } : {}),
                events: span.events,
                sessionId: span.sessionId,
                runId: span.runId,
              });
            },
          }
        : {},
    );

  // §19 M5-?：tool-call logger —— 把工具失败落盘到 <dataDir>/tool-calls.log，
  //   路径 / args / errorCode / nextAction 全部记录，方便事后追溯为什么 read_file
  //   反复失败。Logger 用 rotation + redact，已在 @shanhai/telemetry 实现好。
  const { Logger: TelemetryLogger } = await import('@shanhai/telemetry');
  const toolCallLogger = new TelemetryLogger({
    filePath: `${opts.dataDir}/tool-calls.log`,
    redactKeys: ['apiKey', 'token', 'secret', 'password', 'authorization', 'cookie'],
    retentionDays: 7,
    minLevel: 'warn',
  });

  // §human-input §cross-restart-recovery：构造 SQLite-backed 人类输入桥 + repo。
  //   SQLiteHumanInputBridge 同时承担 HumanInputBridge + HumanInputResumeStore 两件事
  //   —— messageLog 存在 pending row.message_log_json 里，resumeHuman 直接读。
  //   process startup 时 sweepExpired 把上次进程没 resolve 的僵尸 row 清掉。
  const humanInputRepo = new HumanInputPendingRepository(db);
  // §remote-v1：远程控制层持久化（migration 018）
  const remoteRepo = new RemoteRepository(db);
  const humanInput = new SQLiteHumanInputBridge({
    repo: humanInputRepo,
    ...(opts.humanInputTimeoutMs !== undefined
      ? { defaultTimeoutMs: opts.humanInputTimeoutMs }
      : {}),
  });
  // process startup sweep：清理上次进程的 timeout 残留，避免重启后弹卡全是僵尸。
  humanInput.sweepExpired();
  // §human-input 兼容：保留 InMemoryResumeStore 引用避免 runtime 类型破坏，但实际
  //   SQL 真相源都在 SQLite repo。kernel 弃用 resumeStore（接下来 kernel 改造用
  //   SQLite bridge 自身能力，不依赖 humanInputResumeStore）。
  const humanInputResumeStore = new InMemoryHumanInputResumeStore();

  // §human-input §cross-restart-recovery — resumeHuman 提交答案成功后调此 appender
  //   写 user_choice message 到 EventStore。注入到 OrchestratorDeps.appendUserChoice：
  //   kernel 不强耦合 SessionHistoryService 类型（鸭子类型）—— 未来换实现零成本。
  //   historyService 已在同文件第 410 行构造，本闭包内可见。
  const appendUserChoiceForRuntime: import('../orchestrator/orchestrator.ts').OrchestratorDeps['appendUserChoice'] =
    (input) =>
      historyService.appendUserChoice(
        input.sessionId,
        input.questions,
        input.answers,
        input.runId,
        input.at ?? (new Date().toISOString() as import('@shanhai/contracts').IsoTimestamp),
        // §dedupe：把 emit 用的 message.id 透传进落库路径 —— live 卡片与 history
        //   回放卡片同 id，renderer 按 id 去重（不会「我选了 X」重复两张）。
        //   同时透传「其他（自行输入）」自由文本（custom）。
        {
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
          ...(input.custom === undefined ? {} : { custom: input.custom }),
        },
      );

  // P4：自动固化触发器（每 20 个成功 run，或 candidate 超过 200 条）
  //   * 与 Pack epoch 解耦：固化只改记忆库，下一次 Pack epoch 才会反映到前缀
  //   * 串行执行，避免两次 run 同时固化产生竞争
  const consolidationScopeKey = opts.projectKey ?? deriveProjectKeyId(workspaceRoot);
  const consolidationScope = {
    projectKey: consolidationScopeKey,
    userId: opts.userId ?? 'local',
  };
  let runsSinceConsolidation = 0;
  let consolidationRunning = false;
  const maybeAutoConsolidate = (): void => {
    runsSinceConsolidation += 1;
    if (consolidationRunning) return;
    let candidateCount = 0;
    try {
      candidateCount = memoryService.list({ status: ['candidate'], limit: 201 }).length;
    } catch {
      // 读失败不触发自动固化
    }
    if (runsSinceConsolidation < 20 && candidateCount <= 200) return;
    runsSinceConsolidation = 0;
    consolidationRunning = true;
    void memoryConsolidation
      .consolidate({ scopeKey: consolidationScopeKey, scope: consolidationScope })
      .catch(() => undefined)
      .finally(() => {
        consolidationRunning = false;
      });
  };

  // A-1 / ADR-0022：把 ctx.services.retrieval 注入；A-2 / ADR-0023 加 semantic；
  //   后续（A-3）会再扩 working / memory / guard 等面的类型。
  // P1-8：同一份对象既交给 Orchestrator，也用于工具目录的能力门禁
  //   （availableServiceCapabilities 只统计非 undefined 的键）。
  // ADR-0094：持久终端会话服务 —— PTY（node-pty/ConPTY）优先，加载失败自动降级子进程；
  //   生命周期随 session released 回收（见 onSessionReleased）。
  const terminalService = new TerminalService();
  const toolServices: ToolServices = {
    guard,
    artifacts: artifactStore,
    events: eventStore,
    retrieval: retrievalService,
    semantic: semanticService,
    indexer: symbolIndexer,
    // A-3 / ADR-0024：用 contracts 桥接 handle 取代 kernel 类直传；类型守门收口
    memory: memoryServiceHandle,
    working: workingMemoryHandle,
    // DeepSeek Harness 式 Skills：模型可调用 `skill` 工具按需加载正文
    ...(opts.skills ? { skills: opts.skills } : {}),
    // ADR-0094：持久终端会话（terminal_* 工具经此访问；未注入时工具回退模块级实例，
    //   但那样生命周期不随 session released 回收 —— runtime 装配后以本实例为准）
    terminals: terminalService,
    // 皮肤系统：save_skin / list_skins / delete_skin 工具消费
    skin: skinService,
    shadowGit: undefined,
    snapshot: kernelSnapshotPort,
    shell: undefined,
    browser: undefined,
    config: undefined,
    metrics: undefined,
  };

  // ADR-0091 §14.4：vision 修复诊断（默认关；SHANHAI_VISION_REPAIR=1 且配置了
  //   providers 时装配；每任务键 ≤2 次，失败/超限 → null 降级为仅标记文本）。
  const visionRepair = createVisionRepair({
    enabled: process.env['SHANHAI_VISION_REPAIR'] === '1',
    chat: opts.providers?.chat,
  });

  const orchestrator = new Orchestrator({
    eventStore,
    // OrchestratorDeps.tools 契约（2026-11-17 修订）：**活视图** —— get/values 直接
    //   委托 toolRegistry，绝不能做快照拷贝。旧实现 `new Map(toolRegistry.all().map(...))`
    //   是构造时刻的静态副本：MCP 工具在 bootstrap 之后才 attachToRegistry（desktop
    //   main.ts 装配顺序决定），执行期 deps.tools.get() 永远查不到 → 请求工具表
    //   （活注册表 select()）与执行查找（冻结 Map）分裂 → 真实会话模型按目录调用
    //   browser 工具全部 E_TOOL_NOT_FOUND，且无配对 tool 消息触发 MiniMax 400 (2013)。
    tools: {
      get: (name: string) => toolRegistry.get(name),
      values: () => toolRegistry.all()[Symbol.iterator](),
    },
    pipeline,
    snapshot: kernelSnapshotPort,
    // ADR-0091：图片工具结果附件门控（默认关；SHANHAI_TOOL_IMAGES=1 开启）。
    //   关闭时 text 里的 [screenshot <path>] 标记保留 —— 显式降级，不静默。
    attachToolImages: () => process.env['SHANHAI_TOOL_IMAGES'] === '1',
    ...(visionRepair !== undefined ? { visionRepair } : {}),
    // §human-input：注入桥 + resume store；ask_user 真挂起等 UI 提交，
    //   resumeHuman() 把答案回灌新一轮 run。未注入时 §0.4 fail-loud 记 error 并按 allow 兜底。
    humanInput,
    humanInputResumeStore,
    // 方案 B：ask_user 挂起时落「提问点回退点」（含提问前的写入 + messageLog）。
    //   回退到该点后由 desktop 调 orchestrator.reopenQuestion 重新发问。
    onAskUserSuspended: async (ask) => {
      try {
        await turnCheckpoints.recordAskAnchor(ask);
      } catch (e) {
        // §0.1 hard rule 10：备份失败不阻塞挂起
        process.stderr.write(`[turn-checkpoint] ask anchor failed: ${(e as Error).message}\n`);
      }
    },
    // 方案 A：跨轮完整 prompt transcript（修 text-only history 丢 tool 消息）
    promptTranscript: promptTranscriptRepo,
    // M5-02.1
    snapshotTiming,
    // M5-19.1
    costCap,
    usageRepo,
    // §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：activeSkill 数据源
    //   - duck-type skillClassifier 注入到 Orchestrator（与 prompt builder 路径同源；
    //     runtime 不在 deps.assembleContext 内跑 classifier，而是额外跑一次拿 name
    //     写 Session.activeSkill）
    //   - sessionRepo 注入 setActiveSkill duck-type（避免 kernel 强依赖 storage 包）
    ...(opts.skillClassifier ? { activeSkillClassifier: opts.skillClassifier } : {}),
    ...(opts.runLimits !== undefined ? { runLimits: opts.runLimits } : {}),
    ...(opts.windowTokens !== undefined ? { windowTokens: opts.windowTokens } : {}),
    // P1 压缩治理：旧工具结果外部化到 ArtifactStore；摘要优先走 LLM（role=compactor），
    //   未配置 provider 或调用失败时由 compactor 退回确定性摘要。
    contextCompaction: {
      externalize: async (input) => {
        if (!input.sessionId || !input.runId) return null;
        const put = await artifactStore.put(
          {
            sessionId: input.sessionId,
            runId: input.runId,
            toolCallId: input.toolCallId ? (input.toolCallId as never) : newToolCallId(),
            toolName: input.toolName,
            content: input.content,
            mimeType: 'text/plain',
          },
          { source: `${input.toolName} (compacted)` },
        );
        return {
          artifactId: put.handle.artifactId,
          summary: put.handle.summary,
          bytes: put.handle.totalBytes,
        };
      },
      summarize: async ({ messages, goal, previousSummary, sessionId, runId }) => {
        if (!opts.providers) return null;
        // §2A 分块增量摘要：取代旧实现「只取前 24,000 字符」的单次摘要。
        //   旧做法下，超出截断点的内容没被摘要模型看到，却被整段替换掉 —— 信息直接蒸发。
        //   现在：
        //     1) 按 24K 字符切块（保持消息边界），最多处理 MAX_CHUNKS 块；
        //     2) 超出时保留**最近**的若干块（更早的内容由 previousSummary 承载）；
        //     3) 逐块把「上一版摘要 + 新增片段」合并，避免对摘要再摘要。
        const CHUNK_CHARS = 24_000;
        const MAX_CHUNKS = 6;
        const CHUNK_OVERLAP = 400;

        const lines = messages.map(
          (m) =>
            `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}`,
        );
        const chunks: string[] = [];
        let current = '';
        for (const line of lines) {
          const piece = line.length > CHUNK_CHARS ? `${line.slice(0, CHUNK_CHARS)}…` : line;
          if (current.length > 0 && current.length + piece.length + 1 > CHUNK_CHARS) {
            chunks.push(current);
            // 少量重叠，避免在边界处切断上下文
            current = current.slice(-CHUNK_OVERLAP);
          }
          current += (current.length > 0 ? '\n' : '') + piece;
        }
        if (current.trim().length > 0) chunks.push(current);
        const kept = chunks.length > MAX_CHUNKS ? chunks.slice(chunks.length - MAX_CHUNKS) : chunks;

        const SYSTEM_PROMPT =
          '你是上下文压缩器。把给定对话压缩为结构化摘要：任务目标、已完成动作、关键发现、未决问题。' +
          '先输出摘要正文（不超过 800 字），然后另起一行输出 `FACTS:` 加上 JSON 数组，' +
          '列出「压缩后绝不能忘」的事实，元素形如 ' +
          '{"kind":"decision|file_changed|constraint|todo|error_resolved|api_contract|user_preference","text":"≤300字","refs":[{"filePath":"可选"}]}。' +
          '没有此类事实时输出 `FACTS: []`。';

        let running = previousSummary ?? '';
        const facts: PreservedFact[] = [];
        for (let i = 0; i < kept.length; i += 1) {
          const chunk = kept[i] ?? '';
          if (chunk.trim().length === 0) continue;
          let text = '';
          // §compaction-watchdog：压缩是对模型的额外调用，同样会「连接还在但不再
          //   下发数据」。旧实现直接 for await 且不传 signal —— 上游一旦卡住，
          //   maybeCompactContext 永远不返回，runLoop 停在 assemble_context，
          //   既不 emit run.completed 也不释放会话队列，用户看到的就是「服务卡死，
          //   只能回退（回退把历史截短后不再触发压缩）再重新输入」。
          //   这里复用 run 主链路的流式看门狗：首包 / 帧间空闲超时后立即抛错并放弃
          //   该迭代器，由下面的 catch 走「单块失败继续」的既有降级路径，
          //   因此压缩调用最坏也只占用 firstChunk/idle 超时，不再无限挂起。
          const summaryAc = new AbortController();
          try {
            const watchdogTimeouts = resolveStreamWatchdogTimeouts();
            const stream = withStreamWatchdog(
              opts.providers.chat({
                role: 'compactor',
                messages: [
                  { role: 'system', content: SYSTEM_PROMPT },
                  {
                    role: 'user',
                    content:
                      `任务目标: ${goal}\n\n` +
                      (running.length > 0
                        ? `已有摘要（需要与新对话合并，不得丢弃其中的既有事实）:\n${running}\n\n`
                        : '') +
                      `新增对话（第 ${i + 1}/${kept.length} 段）:\n${chunk}`,
                  },
                ],
                meta: {
                  sessionId: sessionId ?? '',
                  runId: runId ?? '',
                  purpose: 'context_compaction',
                  attempt: i + 1,
                },
              }) as AsyncIterable<LlmStreamChunk>,
              {
                firstChunkMs: watchdogTimeouts.firstChunkMs,
                idleMs: watchdogTimeouts.idleMs,
                signal: summaryAc.signal,
                onStall: () => summaryAc.abort('compaction_stalled'),
              },
            );
            for await (const c of stream) {
              if (c.type === 'text_delta') text += c.text;
            }
          } catch {
            // 单块失败不丢整段：保留 running 继续下一块（最坏退化为旧摘要）
            continue;
          } finally {
            summaryAc.abort('compaction_done');
          }
          const parsed = parsePreservedFacts(text);
          if (parsed.summary.length > 0) running = parsed.summary;
          for (const f of parsed.facts) {
            if (!facts.some((x) => x.text === f.text)) facts.push(f);
          }
        }
        if (running.length === 0) return null;
        return { summary: running, preservedFacts: facts };
      },
    },
    // §7.3 / M3-08：压缩后的 PreservedFact 回填工作记忆（未产出事实时自动跳过）
    workingMemory,
    // sessionRepo 始终注入：除了 activeSkill，还用于解析每个会话绑定的 workspaceRoot
    //   （resume / resumeHuman 不会重新传 root，缺了它 Guard 会退回全局默认根）。
    sessionRepo,
    // §19 M5-17 / ADR-0051
    tracer,
    // M3-12.2：完整 MemoryService（带 MarkdownWriter / WorkingMemoryService）
    //   拆出 buildMemoryReflectAdapter helper（含 memoryService 引用）
    memory: buildMemoryReflectAdapter(memoryService, {
      onRunSuccess: maybeAutoConsolidate,
    }),
    // §19 M5-?：tool-recovery —— failure 时自动跑 read_file 等补救工具
    recovery: 'auto',
    // §19 M5-?：tool-call logger —— 失败时落 <dataDir>/tool-calls.log
    toolCallLogger,
    // §human-input §cross-restart-recovery — 写 user_choice message 注入器。
    //   闭包绑 historyService.appendUserChoice（构造在本块前）。
    appendUserChoice: appendUserChoiceForRuntime,
    // P2 steer：插话消息真正注入 run 时落 EventStore，保证历史回放可见。
    //   2026-11-18：插话可带图片（「让 Agent 看这一屏」）——转成 image ContentPart
    //   落库，历史回放 / 气泡渲染才能显示缩略图。
    appendUserMessage: (input: {
      sessionId: import('@shanhai/contracts').SessionId;
      runId: import('@shanhai/contracts').RunId;
      text: string;
      images?: readonly {
        mimeType: string;
        data: string;
        source?: import('@shanhai/contracts').ImageSource;
      }[];
    }) => {
      try {
        const at = (opts.now?.() ?? new Date()).toISOString();
        historyService.appendUserMessage(
          input.sessionId,
          input.text,
          at as import('@shanhai/contracts').IsoTimestamp,
          // P2 steer：带上 runId，历史重放时可识别「插话」并渲染在原输入下方
          input.runId,
          input.images && input.images.length > 0
            ? input.images.map((img) => ({
                type: 'image' as const,
                mimeType: img.mimeType,
                data: img.data,
                // browser_preview（让 Agent 看这一屏）→ 历史回放可区分来源
                source: img.source ?? ('user_upload' as const),
              }))
            : undefined,
        );
      } catch {
        // §0.1 hard rule 10：落库失败不阻断 run
      }
    },
    // ADR-0085 / P1-4：precondition-gate 注入到 Orchestrator。
    //   - 复用 writeFileReadTracker（已 import）+ loopGuard observation buffer
    //   - 通过 duck-type 注入；Orchestrator 不依赖 precondition-gate 模块本身
    //   - disabled 走 opts.preconditionGate?.disabled；缺省 false（开启）
    // §gate-compaction-fix：压缩成功后让 read-tracker 的「读取区间」失效。
    //   压缩会把工具结果从上下文删掉，此时「已读过」已不成立；不清掉会让
    //   precondition-gate 拦住必要重读，模型只能去 grep / 读别的文件。
    onContextCompacted: (sid) => invalidateReadSlices(String(sid)),
    preconditionGate: buildPreconditionGate({
      getReadState,
      // 失败列表：loopGuard 暴露的方法见 loop-guard.ts；这里以轻量接口闭包形式注入
      getRecentFailures: () => loopGuard.getRecentFailures(),
      disabled: opts.preconditionGate?.disabled ?? false,
    }),
    // A-1 / ADR-0022：把 ctx.services.retrieval 注入；A-2 / ADR-0023 加 semantic；
    //   后续（A-3）会再扩 working / memory / guard 等面的类型。
    services: toolServices,
    chat: (req): AsyncIterable<LlmStreamChunk> => {
      // P0-3 / ADR-0032：chat() 包装 opts.providers.chat；opts 未提供则返空流
      //   （与之前 noop 等价；E2E 测试场景下 E2E 自带 providers）
      const iter = opts.providers?.chat(req as never);
      return (iter ??
        (async function* (): AsyncIterable<LlmStreamChunk> {})()) as AsyncIterable<LlmStreamChunk>;
    },
    now: () => new Date().toISOString(),
    stateOf: async () => 'await_input',
    publish: createDebugPublish(),
    // J-1 / ADR-0033 · L0.4：assembleContext 闭包从 sessionRepo / toolRegistry /
    //   memoryService 收集真数据喂 PromptBuilder；
    //   L1.1：projectKnowledge 已实装（AGENTS.md + .shanhai/rules/*.md + package.json）。
    //   L1.3：memories 由 memoryService.recall(last user prompt[:200]) 喂入
    //   L1.5：workingMemory 由 snapshotWorkingMemory + renderWorkingMemoryForInjection 喂入
    //   L1.4：stage / loopGuardNudges 由 stageDetector / loopGuard 喂入
    //   activeSkill 仍 L1.6 待实装
    assembleContext: buildAssembleContext({
      sessionRepo,
      toolRegistry,
      memoryService,
      memoryPackService,
      workspaceRoot,
      stageDetector,
      loopGuard,
      // v1.84 §B：recall scope 字段需要 projectKey/userId（见 buildAssembleContext recallMemoryBlock）
      //   既不传则 matchesRecallScope 会 fail closed，recall 不返回任何 longterm/project 条目
      ...(opts.projectKey !== undefined ? { recallProjectKey: opts.projectKey } : {}),
      ...(opts.userId !== undefined ? { recallUserId: opts.userId } : {}),
      ...(opts.skillClassifier ? { skillClassifier: opts.skillClassifier } : {}),
      ...(opts.skillClassifierConfig ? { skillClassifierConfig: opts.skillClassifierConfig } : {}),
      ...(opts.skillCatalog ? { skillCatalog: opts.skillCatalog } : {}),
      // v1.92+：开关 getter（desktop 用可变变量；CLI/测试传 boolean 也能跑）
      ...(opts.memoryInjectionEnabled !== undefined
        ? { getMemoryInjectionEnabled: coerceToGetter(opts.memoryInjectionEnabled) }
        : {}),
      // P1-8：把实际装配的服务键交给工具选择（requiredCapabilities 门禁）
      availableCapabilities: availableServiceCapabilities(toolServices),
    }),
    // J-1 / ADR-0033 · L1.4：把 StageDetector + LoopGuard 实例注入 Orchestrator
    //   让 buildDefaultPromptInput 也能取 stage / nudges（与 assembleContext 双源）
    stageDetector,
    loopGuard,
    // P0-3 debug：emitter 也打 stderr 方便排查 runEnd 为何 failed
    ...(process.env['SHANHAI_DEBUG_PIPELINE'] === '1'
      ? { stateOf: async () => 'await_input' as const }
      : {}),
  });

  // §10.6 v2：多规则定时任务服务（after/at/every/daily/weekly/cron + 显式时区）
  //   自持精确 timer（非轮询）；投递走 orchestrator.start({trigger:'schedule'})。
  //   任务集变更后 requestDrive 重算最近的义务。
  const scheduleService = createScheduleService({
    taskRepo: scheduledTaskRepo,
    runRepo: scheduledTaskRunRepo,
    orchestrator,
    now: opts.now ?? (() => new Date()),
    idFactory: opts.idFactory ?? (() => crypto.randomUUID()),
  });
  // schedule_* 工具经 ctx.services.schedule 消费（contracts 的 ScheduleServiceHandle 面）
  //   KernelScheduleService implements ScheduleService，直接赋值即可（无需断言）
  toolServices.schedule = scheduleService;
  scheduleService.start();

  // M5-05.1：RecoveryService — 启动期 selfHealOnBoot
  // §10.4 依赖 duck-type SessionRepoLike：getStatus / setStatus / listByStatus 三方法。
  //   SessionRepository 没显式提供 getStatus/listByStatus，用包一层 adapter 实现。
  const recoveryService = new RecoveryService({
    eventStore,
    sessionRepo: {
      getStatus: (sid: SessionId): 'idle' | 'running' | 'awaiting_permission' | null => {
        const s = sessionRepo.getById(sid);
        return s ? (s.status as 'idle' | 'running' | 'awaiting_permission') : null;
      },
      setStatus: (
        sid: SessionId,
        status: 'idle' | 'running' | 'awaiting_permission' | 'interrupted',
      ): void => {
        sessionRepo.setStatus(sid, status as never);
      },
      listByStatus: (status: 'running' | 'awaiting_permission'): SessionId[] => {
        const list = sessionRepo.list(100, status as never);
        return list.map((s) => s.id);
      },
    },
    ...(kernelSnapshotPort.backend !== 'disabled' ? { snapshot: kernelSnapshotPort } : {}),
    workspaceRoot,
  });
  try {
    await recoveryService.selfHealOnBoot();
  } catch {
    // §10.4 规则 5：自愈不抛出；不阻塞内核启动
  }

  // §10.4 / §12.4 / §19 M5-07：session_lock 启动期清理过期锁
  //   心跳超 TTL 的锁视为上次崩溃遗留；清理后由 recoveryService.selfHealOnBoot 已扫描的
  //   running/awaiting_permission 会话会被标 interrupted，与 §10.4 规则 1 闭环。
  //   ttlMs 默认 30000（SPEC §12.4：30s 心跳）。
  try {
    sessionLockRepo.sweepExpired(new Date().toISOString(), SESSION_LOCK_TTL_MS);
  } catch {
    // §10.4：清理失败不阻塞内核启动
  }
  // 快速重启 / 崩溃后立刻重开：旧进程心跳还在 30s TTL 内，sweepExpired 打不到，
  //   于是新进程 acquire 会撞 E_POOL_LOCK_HELD（重启后首次发送即报错）。
  //   这里再按「持有进程是否存活」清一次；只删已退出进程的锁，不影响并行实例。
  try {
    sessionLockRepo.sweepDeadOwners(isProcessAlive);
  } catch {
    // 同上：探测失败不阻塞启动
  }

  state = 'ready';
  // §19 M5-08 / ADR-0042 Step 1：RuntimePool 构造（orchestrator + SQLite + sessionLock 就绪后）
  //   poolOptions 内嵌可选 setHeartbeatTimer / now 等 test 注入点；缺省走 setInterval + Date.now。
  //   Step 2 替换为 MultiInstancePool（utilityProcess 切）；Step 1 默认 4 session 上限。
  //   §34.4.2 Phase 4 P0 / L5.4a（v1.75）/ ADR-0067：orchestrator 透传给 buildRuntimePool
  //   让 RuntimePool.subscribe 真接 orchestrator.subscribe（caller 改走 pool.subscribe）。
  //   拆出 helper 以让主函数 complexity ≤ 15。
  // §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：构造 RuntimePool 时
  //   注入 onSessionReleased 钩子 → release 时调 clearReadTracker 清 writeFileReadTracker
  //   LRU（避免 1024+ session 后 LRU 反复 evict 抖动）
  const onSessionReleased = (sid: import('@shanhai/contracts').SessionId): void => {
    try {
      clearReadTracker(sid);
    } catch {
      // §0.1 hard rule 10：clearReadTracker 抛错不阻塞 release
    }
    // ADR-0094：session 释放时回收该 session 的全部持久终端（kill + 清 registry），
    //   防止 ssh / dev server 会话在 session 关闭后继续占用资源。跨 run（同 session）不回收。
    try {
      terminalService.releaseSession(sid);
    } catch {
      // 同上：终端回收失败不阻塞 release
    }
  };
  // §Bug5 §timeout-cleanup：在 orchestrator 构造完之后 wire bridge.onTimeout
  //   钩子（构造时 humanInput 还没拿到 orchestrator 引用，所以这里后置装配）。
  //   5min timeout 时 bridge 调 orchestrator.handleAskUserTimeout 自动收尾 run。
  humanInput.setOnTimeout(
    (input: {
      requestId: import('@shanhai/contracts').HumanInputRequestId;
      runId: import('@shanhai/contracts').RunId;
      sessionId: import('@shanhai/contracts').SessionId;
    }) => {
      void orchestrator
        .handleAskUserTimeout({
          requestId: input.requestId,
          runId: input.runId,
        })
        .catch(() => {
          // §0.1 hard rule 10：timeout 收尾失败不抛（bridge 已 resolve wait，caller 不卡）
        });
    },
  );
  // §remote-v1 §cross-restart-recovery：把未过期的 pending row 重新装回 inflight，
  //   让「重启后用户再回答 ask_user」仍能 resumeHuman（否则 submit 返回 false）。
  //   必须在 sweepExpired() 之后、onTimeout 装配之后执行。
  humanInput.hydratePending();
  const pool = buildRuntimePool(sessionLockRepo, orchestrator, opts, onSessionReleased);
  // §9.5：MCP 桥接时机点。runtime 已 ready、toolRegistry 已注册 builtin 但 orchestrator 还未消费；
  //   CLI/desktop 在这里连 McpBridge + attachToRegistry(registry) → MCP 工具对后续 select() 立即可见
  if (opts.onAfterBoot) {
    try {
      await opts.onAfterBoot(toolRegistry);
    } catch {
      // §9.5 规则 4：MCP 启动失败不阻塞内核（与 connect() 内置 try/catch 同语义）
    }
  }
  let heartbeatTimer: NodeJS.Timeout | null = null;
  heartbeatTimer = setInterval(() => {
    // 心跳占位：可写 last_heartbeat_at / 推送 Runtime 健康状态
  }, 5000);

  return {
    state: () => state,
    // v1.84 §B：暴露 projectKey/userId 给装配层（CLI / desktop），用于在 orchestrator.start
    //   时填入 StartInput.reflectProjectKey / reflectUserId —— 反射写入的 memory 才带正确 scope。
    projectKey: opts.projectKey,
    userId: opts.userId,
    sessionLockRepo,
    sessionRepo,
    eventStore,
    artifacts: artifactStore,
    dataDir: opts.dataDir,
    toolRegistry,
    pipeline,
    orchestrator,
    // §human-input §cross-restart-recovery：暴露 SQLite bridge + repo 给 desktop IPC。
    humanInput,
    humanInputRepo,
    // ADR-0094：终端服务暴露（desktop main 反射消费：订阅推送 + terminal.control 窄通道）
    terminals: terminalService,
    remoteRepo,
    skinRepo,
    pendingInputRepo,
    snapshotSelector,
    snapshotTiming,
    turnCheckpoints,
    costCap,
    usageRepo,
    // P0-2 / ADR-0032：RuntimeHandle.memoryService 是 kernel MemoryService 类型
    //   （reflect / list 直接走 kernel.MemoryService 方法；同型兼容）。
    memoryService,
    // P2：手动刷新稳定记忆包（设置面板 / CLI 可调用）
    refreshMemoryPack: () => {
      const scopeKey = opts.projectKey ?? deriveProjectKeyId(workspaceRoot);
      return memoryPackService.refresh({
        scopeKey,
        scope: { projectKey: scopeKey, userId: opts.userId ?? 'local' },
        sessionId: 'manual',
        runId: `manual:${Date.now()}`,
      });
    },
    // P4：Pack 预览 / 版本列表 / 回滚 + 固化 / 待确认队列
    memoryPackService,
    memoryGovernanceRepo,
    memoryConsolidation,
    vectorIndexRepo,
    onCheckpointRestore,
    // §19 M5-22：全量索引重建 hook（IndexBuilder + embedding + scanner 三件套闭环）
    fullRebuild: async (workspaceRoot: string, projectKey: string) =>
      indexBuilder.fullRebuild(workspaceRoot, projectKey, embeddingBackend),
    // §19 M5-17 / ADR-0051：tracer + traceRepository 暴露给上层
    tracer,
    traceRepository,
    recoveryService,
    // §10.4 规则 3 / §47：未提交 capture 检测/清除（SIGKILL 残留恢复提示）
    probeUncommittedSnapshot: () => recoveryService.probeUncommittedSnapshot(),
    clearUncommittedSnapshot: () => recoveryService.clearUncommittedSnapshot(),
    // §10.6 v2：多规则定时任务服务
    scheduleService,
    guard,
    // 权限决策审计：summary() 给出「反复被打断的类别」与候选规则
    permissionAudit,
    semanticService,
    vectorBackend,
    embeddingBackend,
    // §19 M3-01 / ADR-0056
    channelStatus,
    // §19 M5-08 / ADR-0042 Step 1
    pool,
    attachSession: (sessionId) => pool.acquire(sessionId),
    detachSession: (sessionId) => pool.release(sessionId),
    // §19 M5-09 / ADR-0046
    historyService,
    // §branch — 会话分支（desktop IPC → shanhai.session.branch）
    sessionBranchService,
    async shutdown() {
      state = 'shutdown';
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      // §19 M5-08 / ADR-0042：先关 pool（清心跳 + release 所有 active session）
      //   失败不抛，与其他子模块同型（§0.1 hard rule 10）
      try {
        await pool.shutdown();
      } catch {
        // ignore
      }
      try {
        // §10.6 v2：定时任务 timer 停（已投递的 run 不打断）
        scheduleService.stop();
      } catch {
        // ignore
      }
      try {
        // §18.3 / §8.4：vector backend 是 cosine-js（进程内 Map），关闭清空即可
        await vectorBackend.close();
      } catch {
        // ignore
      }
      try {
        // §3.2 DI：MockLocalEmbeddingAdapter 无外部资源，dispose 是 no-op（接口仍保留，
        //   M6-04 接真后 ONNX session / worker 释放走该路径）
        await embeddingBackend.dispose();
      } catch {
        // ignore
      }
      try {
        closeDb(db);
      } catch {
        // ignore
      }
      state = 'exited';
    },
  };
}

export async function heartbeat(rt: RuntimeHandle): Promise<'ready' | 'shutdown'> {
  return rt.state() === 'ready' ? 'ready' : 'shutdown';
}

// §19 M5-08 / ADR-0042 Step 1：RuntimePool 装配 helper
//   拆出以让 bootstrapRuntime complexity ≤ 15；opts.poolOptions / opts.poolMax 注入
//   与 §3.2 DI 一致（ownerPid / now / setHeartbeatTimer 全部可注入用于测试）。
//   §34.4.2 Phase 4 P0 / L5.4a（v1.75）/ ADR-0067：orchestrator 透传给 RuntimePool.subscribe
//   让 caller 改走 pool.subscribe（不再直连 orchestrator.subscribe）。
//   §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：onSessionReleased 钩子
//   在 release 时清 writeFileReadTracker（§34.4.2 L5.1 / ADR-0065）。
function buildRuntimePool(
  sessionLockRepo: SessionLockRepository,
  orchestrator: Orchestrator,
  opts: RuntimeBootstrapOptions,
  // §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：session 释放回调
  //   注入 clearReadTracker（duck-type 避免 kernel 强依赖 tools-builtin 内部细节）
  onSessionReleased?: (sessionId: import('@shanhai/contracts').SessionId) => void,
): RuntimePool {
  const poolOpts: RuntimePoolOptions = {
    sessionLockRepo,
    ...(opts.poolOptions?.ownerPid !== undefined ? { ownerPid: opts.poolOptions.ownerPid } : {}),
    poolMax: opts.poolMax ?? 4,
    // §B 续：lockTtlMs 透传，缺省走 RuntimePool 构造函数默认 30000。
    //   caller（CLI / desktop）可显式覆盖；test 注入 0=禁用过期接管。
    ...(opts.poolOptions?.lockTtlMs !== undefined ? { lockTtlMs: opts.poolOptions.lockTtlMs } : {}),
    ...(opts.poolOptions?.setHeartbeatTimer !== undefined
      ? { setHeartbeatTimer: opts.poolOptions.setHeartbeatTimer }
      : {}),
    ...(opts.poolOptions?.now !== undefined ? { now: opts.poolOptions.now } : {}),
    // §34.4.2 Phase 4 P0 / L5.4a（v1.75）/ ADR-0067：RuntimePool.subscribe 真接
    //   orchestrator.subscribe；caller 改走 pool.subscribe，给 L5.4b utilityProcess
    //   真进程化铺路（Step 2 时 MultiInstancePool 按 subPool 选 subscribe 转发）
    subscribe: orchestrator.subscribe.bind(orchestrator),
    // §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：session 释放时清
    //   writeFileReadTracker（详见 ADR-0065 §6 限制：避免 1024+ session 后
    //   LRU 反复 evict 抖动）
    ...(onSessionReleased ? { onSessionReleased } : {}),
  };
  return new RuntimePool(poolOpts);
}

// P0-2 / ADR-0032：built-in 工具注册表（拆出以让主函数 cognitive complexity ≤ 15）
//   注册 ALL_M1_TOOLS + ALL_M3_TOOLS（§19 M1 + M3 范畴）。
function buildBuiltinToolRegistry(includeSkills: boolean): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of ALL_M1_TOOLS) registry.register(tool);
  for (const tool of ALL_M3_TOOLS) registry.register(tool);
  // Skills 工具只在 runtime 注入 services.skills 时注册（否则模型会看到一个必然失败的工具）。
  if (includeSkills) {
    for (const tool of ALL_SKILL_TOOLS) registry.register(tool);
  }
  // 皮肤系统工具（generate_skin / save_skin / list_skins / delete_skin）
  for (const tool of ALL_SKIN_TOOLS_BUNDLED) registry.register(tool);
  // §10.6 v2 定时任务工具（schedule_create / list / update / delete / history）
  for (const tool of ALL_SCHEDULE_TOOLS) registry.register(tool);
  return registry;
}

// P0-1 / ADR-0032：Guard + YOLO 激活 helper（拆出以让主函数 cognitive complexity ≤ 15）
//   YOLO 三要素：风险清单（understoodRisks[]）+ 路径（workspaceRoot）+ TTL（expiresAt）
//   不可豁免项：destructive 类工具永远 ask，即使 YOLO（§11.2 规则 4）
//   工作区外：永远 ask（§11.2 规则 3）
async function buildGuardAndYolo(
  workspaceRoot: string,
  opts: RuntimeBootstrapOptions,
  audit: PermissionAuditLog,
): Promise<Guard> {
  const guard = new Guard({
    workspaceRoot,
    mode: opts.permissionMode ?? 'balanced',
    classifier: buildPermissionClassifier(opts),
    onDecision: (event) => audit.record(event),
    // 规则持久化：<dataDir>/permission-rules.json（session / project / global scope）
    ruleStore: new FilePermissionRuleStore({ dataDir: opts.dataDir }),
    ...(opts.trustedSystemRoots === true || (opts.additionalRoots?.length ?? 0) > 0
      ? {
          additionalRoots: [
            ...(opts.trustedSystemRoots === true ? resolveTrustedSystemRoots() : []),
            ...(opts.additionalRoots ?? []),
          ],
        }
      : {}),
    ...(opts.onPermissionRulesChanged !== undefined
      ? { onRulesChanged: opts.onPermissionRulesChanged }
      : {}),
    ...(opts.trustedWriteRoots !== undefined && opts.trustedWriteRoots.length > 0
      ? { trustedWriteRoots: opts.trustedWriteRoots }
      : {}),
  });
  if (opts.yolo?.enabled === true) {
    await guard.setYolo(true, {
      workspaceRoot,
      understoodRisks: opts.yolo.understoodRisks,
      ...(opts.yolo.expiresAt !== undefined ? { expiresAt: opts.yolo.expiresAt } : {}),
    });
    const notice =
      opts.yolo.notice ??
      'shanhai: YOLO mode active — workspace writes/execute auto-approved (destructive + workspace-out still ask).';
    process.stderr.write(`${notice}\n`);
  }
  return guard;
}

/**
 * 灰色区分类器装配：
 *   - 'off'       → null（灰色区一律人工）
 *   - 'heuristic' → 确定性兜底（只敢判 low 的是只读 / 工作区内可回滚）
 *   - 'llm'       → 有 provider 用 LLM，没有 provider 自动降级 heuristic
 */
function buildPermissionClassifier(opts: RuntimeBootstrapOptions): PermissionClassifier | null {
  const kind = opts.permissionClassifier ?? 'llm';
  if (kind === 'off') return null;
  if (kind === 'heuristic') return new HeuristicPermissionClassifier();
  const chat = opts.providers?.chat;
  if (chat === undefined) return new HeuristicPermissionClassifier();
  return createLlmPermissionClassifier({
    chat: chat as unknown as Parameters<typeof createLlmPermissionClassifier>[0]['chat'],
    ...(opts.permissionClassifierTimeoutMs !== undefined
      ? { timeoutMs: opts.permissionClassifierTimeoutMs }
      : {}),
  });
}

// A-1 / ADR-0022 + A-2 / ADR-0023：retrieval + semantic 通道装配（拆出以让主函数 cognitive complexity ≤ 15）
//   设计要点：
//     ① MockLocalEmbeddingAdapter 是 §3.2 测试基建（确定性 hash→vector），M6-04 接真 ONNX 后只需替换实现类。
//     ② CosineFallbackBackend（§18.3 降级路径）进程内 Map 存储；sqlite-vec 加载失败时仍是合法后端，不阻塞 semantic 通道。
//     ③ §5.6.4 三向校验缺失（embeddingBackend / vectorBackend 任一为 null）→ channel disabled，
//        retrieval_search 工具按 §0.4 显式抛错。
//     ④ 真实使用时需先建索引（semantic indexer 写满 cosine-js / sqlite-vec 后再查询）。
async function buildSearchChannels(
  workspaceRoot: string,
  db: DbHandle,
  opts: RuntimeBootstrapOptions,
): Promise<{
  retrievalService: ReturnType<typeof createRipgrepSearchService>;
  semanticService: ReturnType<typeof createSemanticSearchService>;
  embeddingBackend: EmbeddingBackend;
  vectorBackend: VectorBackend;
  channelStatus: ChannelStatus;
}> {
  // propagateErrors=true：rg 缺失 / 版本不兼容 / 非法正则必须显式冒泡，
  //   由 grepTool 映射成 service_unavailable / invalid_input；否则会静默返回「0 命中」。
  const retrievalService = createRipgrepSearchService({
    defaultCwd: workspaceRoot,
    propagateErrors: true,
  });
  const embeddingSpec: EmbeddingModelSpec = opts.embeddingSpec ?? DEFAULT_LOCAL_EMBEDDING_SPEC;
  const projectKey = opts.projectKey ?? 'default';
  // §19 M3-01 / ADR-0056 + P1-B：channel 状态收集（embeddingKind / vectorKind / degraded / reason）
  //   - embeddingKind：3 档（mock / local-onnx / api）按 opts.embeddingSpec.runtime / forceMockEmbedding 反推
  //   - vectorKind：selectVectorBackend 的 actualKind（sqlite-vec 加载成功 / 失败 → cosine-js）
  //   - degraded：embedding fallback 隐式 + vector 降级 两路任一即 true
  //   - reason：vector 降级原因（sqlite-vec load 失败）优先于 embedding fallback
  const wantedEmbeddingKind: ChannelStatus['embeddingKind'] =
    opts.forceMockEmbedding === true
      ? 'mock'
      : embeddingSpec.runtime === 'api'
        ? 'api'
        : 'local-onnx';
  // §5.6.4 三向校验（spec.dims / model / backend 与 §16.2 配置对齐）；v1 装配路径恒通过
  //   接入 sqlite-vec 后此处接 selectVectorBackend 的 actualKind/degraded/reason
  //   （semanticEnabled 在 deriveChannelStatus 内恒为 true；P1-B 后接 M5-22 时扩）
  // M3-02 + M6-04-2：本地 ONNX 通道默认装配走 OnnxLocalEmbeddingAdapter；
  //   - forceMockEmbedding=true → 走 MockLocalEmbeddingAdapter（测试 / benchmark）
  //   - 模型不存在抛 ConfigInvalidError；允许 auto-download 时 bootstrap 先拉模型再构造
  //   - 不允许 auto-download + 模型不存在 → 由 OnnxLocal 构造抛错往外冒泡（§0.4 显式失败）
  const embeddingBackend = opts.forceMockEmbedding
    ? new MockLocalEmbeddingAdapter({ spec: embeddingSpec })
    : await buildOnnxWithAutoDownload(embeddingSpec, opts);
  // 备注：modelDir 解析逻辑与 OnnxLocalEmbeddingAdapter.defaultModelDir() 同源；
  //   提前解析便于上层抛 ConfigInvalidError 时报错信息含实际路径。
  // §19 M3-01 / P1-B：vector backend 真接入 selectVectorBackend（§18.3 降级原则）
  //   vectorSpec 缺省 = { backend: 'sqlite-vec', model: embeddingSpec.id, dims: embeddingSpec.dimensions }
  //   （与 §5.6.4 三向校验落库 embedding_backend/model/dims 一致）
  const vectorSpec: VectorIndexSpec = opts.vectorSpec ?? {
    backend: 'sqlite-vec',
    model: embeddingSpec.id,
    dims: embeddingSpec.dimensions,
  };
  // 拆出 buildVectorBackend helper（§0.1 hard rule 9 控复杂度 ≤ 15）
  const {
    vectorBackend,
    vectorKind: vectorActualKind,
    vectorDegraded,
    vectorReason,
  } = buildVectorBackend({
    spec: vectorSpec,
    db,
    extensionPath: opts.sqliteVecExtensionPath ?? defaultSqliteVecExtensionPath(opts.dataDir),
    ...(opts.sqliteVecEntryPoint !== undefined ? { entryPoint: opts.sqliteVecEntryPoint } : {}),
  });
  const semanticService = createSemanticSearchService({
    projectKey,
    embedding: embeddingBackend,
    vector: vectorBackend,
    expectedTriple: {
      backend: embeddingSpec.runtime === 'api' ? 'api' : 'local',
      model: embeddingSpec.id,
      dims: embeddingSpec.dimensions,
    },
  });
  const channelStatus = deriveChannelStatus({
    wantedEmbeddingKind,
    vectorActualKind,
    vectorDegraded,
    vectorReason,
    forceMockEmbedding: opts.forceMockEmbedding,
  });
  return {
    retrievalService,
    semanticService,
    embeddingBackend,
    vectorBackend,
    channelStatus,
  };
}

// §19 M3-01 / ADR-0056：channelStatus 推导 helper（§0.1 hard rule 9 控复杂度 ≤ 15）
//   规则：embedding 隐式 fallback + vector 降级 两路任一即 degraded
//   reason 优先级：vector 降级 > embedding fallback；空字符串归一为 null
function deriveChannelStatus(args: {
  wantedEmbeddingKind: ChannelStatus['embeddingKind'];
  vectorActualKind: ChannelStatus['vectorKind'];
  vectorDegraded: boolean;
  vectorReason: string | null;
  forceMockEmbedding: boolean | undefined;
}): ChannelStatus {
  const degradedByEmbeddingFallback =
    args.wantedEmbeddingKind === 'mock' && args.forceMockEmbedding !== true;
  const degraded = degradedByEmbeddingFallback || args.vectorDegraded;
  const reason = args.vectorReason
    ? args.vectorReason
    : degradedByEmbeddingFallback
      ? 'embedding fell back to mock (forceMockEmbedding not set; model unavailable)'
      : null;
  return {
    embeddingKind: args.wantedEmbeddingKind,
    vectorKind: args.vectorActualKind,
    semanticEnabled: true,
    degraded,
    reason: reason && reason.length > 0 ? reason : null,
  };
}

// §19 M3-01 / P1-B：vector backend 装配 helper
//   接 selectVectorBackend → sqlite-vec 加载失败时降级 cosine-js；
//   spec.backend='disabled' 时 selectVectorBackend 返 Result.err，我们把降级
//   reason 也透传到 channelStatus（§0.4 / §0.1 hard rule 10：失败不抛）。
function buildVectorBackend(opts: {
  spec: VectorIndexSpec;
  db: DbHandle;
  extensionPath: string | undefined;
  entryPoint?: string;
}): {
  vectorBackend: VectorBackend;
  vectorKind: ChannelStatus['vectorKind'];
  vectorDegraded: boolean;
  vectorReason: string | null;
} {
  const selResult = selectVectorBackend({
    spec: opts.spec,
    db: opts.db,
    ...(opts.extensionPath ? { extensionPath: opts.extensionPath } : {}),
    ...(opts.entryPoint !== undefined ? { entryPoint: opts.entryPoint } : {}),
  });
  if (selResult.ok) {
    return {
      vectorBackend: selResult.value.backend,
      vectorKind: selResult.value.actualKind,
      vectorDegraded: selResult.value.degraded,
      vectorReason: selResult.value.reason ?? null,
    };
  }
  // spec.backend='disabled'：vector 通道彻底关掉，但仍返 cosine-js 让语义通道不抛错
  return {
    vectorBackend: new CosineFallbackBackend(opts.spec.dims),
    vectorKind: 'cosine-js',
    vectorDegraded: true,
    vectorReason: selResult.error.message,
  };
}

// §19 M3-01 / P1-B：三平台 sqlite-vec loadable extension 默认探测路径
//   路径布局：<dataDir>/native/<platform>/vec0.<ext>
//   - Windows：vec0.dll
//   - macOS：vec0.dylib
//   - Linux：vec0.so
//   不存在时返回 undefined；selectVectorBackend 自动降级 cosine-js。
//   M6-03 三平台放置脚本（scripts/download-sqlite-vec.ts）按此布局拉取产物。
function defaultSqliteVecExtensionPath(dataDir: string): string | undefined {
  const platform = process.platform;
  const arch = process.arch;
  const ext = platform === 'win32' ? 'dll' : platform === 'darwin' ? 'dylib' : 'so';
  const nativeDir = `${dataDir}/native/${platform}-${arch}`;
  const candidate = `${nativeDir}/vec0.${ext}`;
  // §3.2 不引 storage 依赖做 fs.existsSync 检查；caller 在 selectVectorBackend 里
  //   走 SqliteVecBackend.create 失败时再降级。这里仅返回候选路径（不探测）。
  return candidate;
}

// 模型装配策略（async / M6-04-2 / §5.6.5）：
//   1) 第一次构造 OnnxLocalEmbeddingAdapter（缺模型抛 ConfigInvalidError）
//   2) 若是 ConfigInvalidError 且 allowAutoEmbeddingDownload !== false 且 opts.embeddingDownloader 非空
//      → 用 EmbeddingDownloader 拉 spec.artifacts → 重试构造
//   3) 仍失败 → 若 allowMockFallback !== false → 静默降级到 MockLocalEmbeddingAdapter（stderr 警告）
//      否则 → 重抛 ConfigInvalidError 让 caller 决定（§0.4 显式失败）
//   §15.5：opts.embeddingDownloader.downloader 必须限白名单（caller responsibility）；
//     本函数不做白名单校验（属 caller 装配契约）。
async function buildOnnxWithAutoDownload(
  spec: EmbeddingModelSpec,
  opts: RuntimeBootstrapOptions,
): Promise<EmbeddingBackend> {
  const modelDir = resolveModelDir(spec.id, opts);
  try {
    return new OnnxLocalEmbeddingAdapter({ spec, modelDir });
  } catch (err0) {
    if (!isConfigInvalid(err0)) throw err0;
    // 拆出 helper 走 auto-download / fallback 分支（守 cognitive complexity ≤ 15）
    return await tryAutoDownloadThenFallback(spec, modelDir, opts, err0);
  }
}

function isConfigInvalid(err: unknown): boolean {
  return (
    err instanceof Error && 'code' in err && (err as { code?: string }).code === 'E_CONFIG_INVALID'
  );
}

async function tryAutoDownloadThenFallback(
  spec: EmbeddingModelSpec,
  modelDir: string,
  opts: RuntimeBootstrapOptions,
  initialErr: unknown,
): Promise<EmbeddingBackend> {
  const allowAuto = opts.allowAutoEmbeddingDownload !== false;
  const dlOpts = opts.embeddingDownloader ?? null;
  if (allowAuto && dlOpts) {
    const dr = await downloadModelWith(spec, modelDir, dlOpts);
    if (dr.ok) {
      try {
        return new OnnxLocalEmbeddingAdapter({ spec, modelDir });
      } catch (err1) {
        return fallbackOrThrow(spec, modelDir, opts, err1);
      }
    }
    return fallbackOrThrow(spec, modelDir, opts, dr.error);
  }
  return fallbackOrThrow(spec, modelDir, opts, initialErr);
}

async function downloadModelWith(
  spec: EmbeddingModelSpec,
  modelDir: string,
  dlOpts: NonNullable<RuntimeBootstrapOptions['embeddingDownloader']>,
): Promise<Awaited<ReturnType<EmbeddingDownloader['downloadModel']>>> {
  const ed = new EmbeddingDownloader({
    modelDir,
    downloader: dlOpts.downloader,
    ...(dlOpts.onProgress ? { onProgress: dlOpts.onProgress } : {}),
  });
  return ed.downloadModel(spec);
}

function fallbackOrThrow(
  spec: EmbeddingModelSpec,
  modelDir: string,
  opts: RuntimeBootstrapOptions,
  cause: unknown,
): EmbeddingBackend {
  if (!isFallbackEligible(cause, opts)) throw cause;
  return mockFallback(spec, modelDir, cause);
}

function isFallbackEligible(_err: unknown, opts: RuntimeBootstrapOptions): boolean {
  // 默认允许 mock fallback（CLI 场景：离线/无 model，shanhai run 不能直接挂掉）。
  // opt-out：opts.disableMockEmbeddingFallback = true
  return opts.disableMockEmbeddingFallback !== true;
}

function mockFallback(
  spec: EmbeddingModelSpec,
  modelDir: string,
  cause: unknown,
): EmbeddingBackend {
  // §0.1 hard rule 10：失败不抛（降级而非中断）；stderr 警告（用户可观测）
  const reason = cause instanceof Error ? cause.message : String(cause);
  process.stderr.write(
    `[shanhai:bootstrap] OnnxLocalEmbeddingAdapter unavailable at ${modelDir} for spec=${spec.id}; ` +
      `falling back to MockLocalEmbeddingAdapter (semantic channel will be degraded, lexical+syntax unchanged). ` +
      `cause: ${reason}\n` +
      `[shanhai:bootstrap] Run \`shanhai models probe\` or set opts.embeddingDownloader to enable auto-download (M6-04).\n`,
  );
  return new MockLocalEmbeddingAdapter({ spec });
}

function resolveModelDir(specId: string, opts: RuntimeBootstrapOptions): string {
  const dataDir = opts.dataDir;
  if (dataDir) return path.join(dataDir, 'models', specId);
  const envDataDir = process.env['SHANHAI_DATA_DIR'];
  if (envDataDir && envDataDir.length > 0) {
    return path.join(envDataDir, 'models', specId);
  }
  return path.join(process.cwd(), 'models', specId);
}

// P0-2 / ADR-0032：snapshot port 选择 helper（拆出以让主函数 cognitive complexity ≤ 15）
//   缺省仅启用 fileBackup；失败回落 makeNoopSnapshot（§11.5 规则 4：不阻塞内核启动）。
async function selectSnapshotPort(
  workspaceRoot: string,
  opts: RuntimeBootstrapOptions,
): Promise<{ kernelSnapshotPort: KernelSnapshotPort; snapshotSelector: SnapshotSelector }> {
  const snapshotConfig: SnapshotConfig =
    opts.snapshotConfig ??
    ({
      fileBackup: {
        dataDir: opts.dataDir,
        projectKey: 'default',
      },
    } satisfies SnapshotConfig);
  const snapshotSelector = createSnapshotSelector({ workspaceRoot, config: snapshotConfig });
  let kernelSnapshotPort: KernelSnapshotPort = makeNoopSnapshot();
  try {
    const selected = await snapshotSelector.select();
    kernelSnapshotPort = adapterToKernelSnapshotPort(selected.port);
  } catch {
    // §11.5 规则 4：启动失败不阻塞内核
  }
  return { kernelSnapshotPort, snapshotSelector };
}

// P0-2 / ADR-0032：MemoryService + WorkingMemoryService 双 handle 装配 helper
//   拆出以让主函数 cognitive complexity ≤ 15。
//   §7.6 状态契约桥接：tools 传 'completed' → kernel 内部 'done'（toCanonicalTodoStatus）；
//   写入走 kernel.WorkingMemoryService.replaceTodos（position + 事务 + 保留已完成历史）。
// P0-5：kernel canonical TodoStatus → 工具侧只读视图状态（done → completed）。
function toToolTodoStatus(s: TodoStatus): 'pending' | 'in_progress' | 'completed' | 'cancelled' {
  return s === 'done' ? 'completed' : s;
}

function buildMemoryHandles(
  db: DbHandle,
  dataDir: string,
  getEmbedding: () => MemoryEmbeddingPort | null,
): {
  memoryService: MemoryService;
  memoryServiceHandle: MemoryServiceHandle;
  workingMemory: WorkingMemoryService;
  workingMemoryHandle: WorkingMemoryServiceHandle;
  memorySearchRepo: MemorySearchRepository;
  memoryGovernanceRepo: MemoryGovernanceRepository;
  memoryConsolidation: MemoryConsolidationService;
} {
  const memoryRepo = new MemoryRepository(db);
  // P0/P1：FTS5 倒排 + 向量 BLOB + 曝光日志
  const memorySearchRepo = new MemorySearchRepository(db);
  const workingRepo = new WorkingMemoryRepository(db);
  const memoryFs = new NodeFileSystem();
  const memoryRoot = `${dataDir}/memory`;
  const memoryWriter = new DefaultMarkdownWriter(memoryFs);
  const memoryStore = new MemoryStore(memoryRepo, memoryWriter, {
    root: memoryRoot,
    fts: memorySearchRepo,
  });
  const workingMemory = new WorkingMemoryService(workingRepo);
  // embedding 延迟注入：bootstrap 期间为 null，run 期间已就绪。
  //   query 向量按文本缓存（同一次 assemble 会因工具续轮被调用多次；同一 query 不重复编码）。
  const queryVecCache = new Map<string, number[] | null>();
  const embeddingProxy: MemoryEmbeddingPort = {
    get model() {
      return getEmbedding()?.model ?? 'none';
    },
    get dimensions() {
      return getEmbedding()?.dimensions ?? 0;
    },
    async embed(text, purpose) {
      const port = getEmbedding();
      if (!port) return null;
      if (purpose !== 'query') return port.embed(text, purpose);
      if (queryVecCache.has(text)) return queryVecCache.get(text) ?? null;
      const vec = await port.embed(text, purpose);
      queryVecCache.set(text, vec);
      if (queryVecCache.size > 200) {
        const first = queryVecCache.keys().next();
        if (!first.done) queryVecCache.delete(first.value);
      }
      return vec;
    },
  };
  const memoryGovernanceRepo = new MemoryGovernanceRepository(db);
  const memoryConsolidation = new MemoryConsolidationService({
    store: memoryStore,
    repo: memoryRepo,
    search: memorySearchRepo,
    governance: memoryGovernanceRepo,
    embedding: embeddingProxy,
  });
  const memoryService: MemoryService = createMemoryService({
    store: memoryStore,
    repo: memoryRepo,
    working: workingMemory,
    policy: createDefaultMemoryPolicy(),
    search: memorySearchRepo,
    embedding: embeddingProxy,
    governance: memoryGovernanceRepo,
    consolidation: memoryConsolidation,
  });
  const memoryServiceHandle = buildMemoryServiceHandle(memoryService);
  // 工具侧只读视图：归档项（旧代际）不出现在工具面 / 任务条 / todo_read。
  const toHandleTodos = (sessionId: SessionId): TodoListItem[] =>
    workingMemory
      .listTodos(sessionId)
      .filter((it) => it.archived !== true)
      .map((it) => ({
        id: it.id,
        content: it.content,
        status: toToolTodoStatus(it.status),
        priority: it.priority,
        ...(it.planEpoch !== undefined ? { planEpoch: it.planEpoch } : {}),
        ...(it.source !== undefined ? { source: it.source } : {}),
      }));
  const workingMemoryHandle: WorkingMemoryServiceHandle = {
    replaceTodos(sessionId, items, opts) {
      // P0-5：状态桥接复用 tools 侧唯一实现，避免两处手写映射漂移；
      //   P0-1/P0-3：写入交给 WorkingMemoryService（position + 事务 + 保留历史），
      //   不再绕过服务层直写 repo。
      workingMemory.replaceTodos(
        sessionId,
        items.map((it) => ({
          id: it.id,
          content: it.content,
          status: toCanonicalTodoStatus(it.status),
          priority: it.priority,
        })),
        opts ?? {},
      );
    },
    listTodos(sessionId) {
      return toHandleTodos(sessionId);
    },
    patchTodos(sessionId, patches) {
      workingMemory.patchTodos(
        sessionId,
        patches.map((p) => ({ id: p.id, status: toCanonicalTodoStatus(p.status) })),
      );
      return toHandleTodos(sessionId);
    },
    startNewPlanEpoch(sessionId) {
      return workingMemory.startNewPlanEpoch(sessionId);
    },
    upsertScratchpad(sessionId, text) {
      // P2-10：走 kernel service（trim / 非空 / ≤300 校验 + 唯一 id），
      //   不再直写 repo、也不再静默截断。
      workingMemory.upsertScratchpad(sessionId, text);
    },
  };
  return {
    memoryService,
    memoryServiceHandle,
    // §7.3 / M3-08：压缩回填需要完整 service（含 scratchpad / file_touch），
    //   与工具面的最小 handle 分开暴露，避免把内部 API 塞进 contracts。
    workingMemory,
    workingMemoryHandle,
    memorySearchRepo,
    memoryGovernanceRepo,
    memoryConsolidation,
  };
}

// §19 M5-04 + M3-04 / M5-22 wiring：vector index 装配层
//   1) SqliteIndexSink 适配 contracts.IndexSinkBatch → VectorIndexRepository
//   2) IndexBuilder 在 boot 阶段占位（M3-04 已实装；上层 buildFromFiles 由 desktop 装配 scanner + 真 embedding）
//   3) onCheckpointRestore hook：restore 后调 deleteChunksByPaths 触发索引失效（重建由上层触发）
//
// §3.2 / §0.4：本卡只补「deleteChunksByPaths 契约」+「hook 暴露」+「接入 RuntimeHandle」。
//   rebuild 触发留给上层（CLI/desktop / Phase 4）拼装 IndexBuilder + file scanner；
//   本卡保证契约可测，rebuild pipeline 属 M5-22 性能轮。
function buildVectorIndexHooks(db: DbHandle): {
  vectorIndexRepo: VectorIndexRepository;
  indexSink: SqliteIndexSink;
  // 占位 IndexBuilder：构造时用 placeholder embedding；上层可通过 runtimeHandle
  //   暴露的 buildFromFiles(files, embedding) 升级（M5-22 性能轮接入 scanner）。
  indexBuilder: IndexBuilder;
  onCheckpointRestore: (
    projectKey: string,
    paths?: readonly string[],
  ) => Promise<{ deletedPaths: number; remainingChunks: number }>;
} {
  const vectorIndexRepo = new VectorIndexRepository(db);
  const indexSink = new SqliteIndexSink(vectorIndexRepo);
  // §5.6.6 / §16.2：占位 embedding（M3-04 由 buildFromFiles 第二参数覆盖；本卡不触发
  //   rebuild，仅暴露接口）。spec 与 runtime 一致——按 embeddingSpec 来构造 IndexBuilder。
  //   为避免循环依赖 + 与上层 buildSearchChannels 的 embeddingBackend 不一致，
  //   IndexBuilder 在此仅占位（rateLimitPerSec 默认 20）。
  const indexBuilder = new IndexBuilder({
    projectKey: 'placeholder', // 真实 projectKey 由 buildFromFiles 调用方传入
    spec: DEFAULT_LOCAL_EMBEDDING_SPEC,
    sink: indexSink,
  });
  // §19 M5-04 验收 hook：restore 后清理索引（paths=[] 全量；非空仅删指定路径）
  const onCheckpointRestore = async (
    projectKey: string,
    paths?: readonly string[],
  ): Promise<{ deletedPaths: number; remainingChunks: number }> => {
    const deletedPaths = vectorIndexRepo.deleteChunksByPaths(projectKey, paths ?? []);
    const remaining = vectorIndexRepo.fetchChunksWithVectors(projectKey).length;
    return { deletedPaths, remainingChunks: remaining };
  };
  return { vectorIndexRepo, indexSink, indexBuilder, onCheckpointRestore };
}

// P0-2 / ADR-0032：MemoryServiceHandle 桥接（kernel async 接口 → contracts 同步最小面）
//   §0.4 显式失败契约：未注入时工具按 getMemoryService(ctx) 返 null 走 ToolValidationError。
//   同时 buildMemoryReflectAdapter：从 MemoryServiceHandle 暴露给 Orchestrator 的
//   reflect + list 最小面（kernel.MemoryService.list 接受 MemoryFilter，contracts 最小面不再含 status
//   强类型；这里 cast）。
function buildMemoryServiceHandle(memoryService: MemoryService): MemoryServiceHandle {
  return {
    async recall(q) {
      const r = await memoryService.recall(q);
      const inj: MemoryInjectionLike = {
        entries: r.entries,
        renderedBlock: r.renderedBlock,
        omittedCount: r.omittedCount,
      };
      return inj;
    },
    async write(input) {
      const r = await memoryService.write(input);
      if (!r.ok) return { ok: false, error: r.error };
      const inner = r.value;
      return {
        ok: true,
        value: {
          entry: inner.entry,
          action: inner.action,
          ...(inner.previousId ? { previousId: inner.previousId } : {}),
        },
      };
    },
    async list(filter) {
      return memoryService.list((filter ?? {}) as Parameters<MemoryService['list']>[0]);
    },
    async getById(id) {
      return memoryService.getById(id);
    },
    async update(id, patch) {
      // 模型工具编辑不产生 user_edit 信号（避免自激）
      const r = await memoryService.update(id, patch, { emitEditSignal: false });
      return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
    },
    async remove(id) {
      const r = await memoryService.remove(id, { emitDeleteSignal: false });
      return r.ok ? { ok: true, value: true } : { ok: false, error: r.error };
    },
    async promote(id) {
      const r = await memoryService.promote(id);
      return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
    },
    async reject(id) {
      const r = await memoryService.reject(id);
      return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
    },
    async archive(id) {
      const r = await memoryService.archive(id);
      return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
    },
    async pin(id) {
      const r = await memoryService.pin(id);
      return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
    },
    // P3：显式反馈 / 为什么注入
    feedback(input, sessionId) {
      return memoryService.feedback(input, sessionId);
    },
    why(id) {
      return memoryService.why(id);
    },
  };
}

// P0-2 / ADR-0032：OrchestratorDeps.memory 最小面（reflect + list）
//   从 kernel MemoryService 暴露给 Orchestrator；kernel.MemoryService.list 接受
//   MemoryFilter（强类型），contracts 最小面不再含 status filter 强类型，cast。
function buildMemoryReflectAdapter(
  memoryService: MemoryService,
  opts: { onRunSuccess?: () => void } = {},
): {
  reflect(ctx: ReflectContext): Promise<MemoryEntry[]>;
  list(filter: { layer?: never[]; status?: string[] }): MemoryEntry[];
  recordRunOutcome(input: {
    runId: import('@shanhai/contracts').RunId;
    sessionId: import('@shanhai/contracts').SessionId;
    success: boolean;
  }): Promise<void>;
  attributeUserMessage(input: {
    sessionId: import('@shanhai/contracts').SessionId;
    currentRunId?: import('@shanhai/contracts').RunId;
    text: string;
    scope?: import('@shanhai/contracts').MemoryScope;
  }): Promise<void>;
} {
  return {
    async reflect(ctx: ReflectContext): Promise<MemoryEntry[]> {
      // kernel.MemoryService.reflect 同步返 MemoryEntry[]（reflect 流程在
      //   §7.6 + §10.5 描述；当前 kernel 内部已实现抽取候选并落库）
      const r = (await memoryService.reflect(ctx)) as MemoryEntry[];
      return r;
    },
    list(filter: { layer?: never[]; status?: string[] }): MemoryEntry[] {
      // sync 接口：Orchestrator 期望 list 是同步返回；kernel.MemoryService.list 同步
      //   返 MemoryEntry[]，cast 为契约最小面。
      return memoryService.list(filter as Parameters<MemoryService['list']>[0]) as MemoryEntry[];
    },
    // P3：run 成功 → 正向归因；新消息纠正 → 惩罚上一 run
    // P4：成功 run 同时驱动自动固化触发器（每 20 个 run / candidate 超阈值）
    async recordRunOutcome(input) {
      await memoryService.recordRunOutcome(input);
      if (input.success) {
        try {
          opts.onRunSuccess?.();
        } catch {
          // 自动固化是后台增强项，失败不影响 run 收尾
        }
      }
    },
    attributeUserMessage(input) {
      return memoryService.attributeUserMessage(input);
    },
  };
}

// P0-3 / ADR-0032：Orchestrator.publish → stderr helper（拆出以让主函数 complexity ≤ 15）
//   此前 publish = () => undefined 把这些事件全部吞了——运行失败时唯一可
//   观测的证据是 run.completed，但 runLoop .catch 路径的 E_INTERNAL 事件
//   被 publish 吞掉，调试极困难。本卡修复让失败路径有可观测信号。
function createDebugPublish(): (ev: AgentEvent) => void {
  return (ev) => {
    if (ev.kind === 'error' || ev.kind === 'run.completed') {
      // J-DIAG / ADR-0033 §1：截断长度从 200 → 1200 字节，让 stack 不被吞
      //   （E_INTERNAL.message 现在含完整 stack；之前 .slice(0,200) 把第一行
      //   Error: xxx 之外全部丢掉，根因无法反向求证）
      process.stderr.write(`[shanhai:publish] ${JSON.stringify(ev).slice(0, 1200)}\n`);
    }
  };
}

// P0-2 / ADR-0032：headless ToolPipeline 构造 helper（拆出以让主函数 cognitive complexity ≤ 15）
//   ToolPipeline.authorize 调 Guard.authorize —— §11.2 五级决策表（read/write/destructive/network/execute）。
//   ask 分支默认静默放行（scope=once）+ stderr 警告：
//     1) 模型写文件 / run_command 不被卡死（headless 无 UI 接 y/n/a）
//     2) 仍把 ask 决策写到 stderr（用户可审计）
//     3) scope=once 不污染规则（不持久化，不跨 session）
//     4) 真接 IPC renderer 后只需把 requestPermissionDecision 换成 UI prompt
//     5) headlessAutoApprove=false 走旧行为（ask → deny），供 M5-15.1 后续 IPC 接入时使用
function buildHeadlessToolPipeline(
  guard: Guard,
  snapshot: ContractsSnapshotPort,
  headlessAutoApprove: boolean,
  artifactStore: ArtifactStore,
  interactiveDecision?: (
    detail: PermissionDetail,
    ctx: import('@shanhai/contracts').ToolExecutionContext,
  ) => Promise<PermissionDecision>,
  preWriteBarrier?: import('../tools/tool-pipeline.ts').PreWriteSnapshotBarrier,
  forcePermissionPrompt = false,
  audit?: PermissionAuditLog,
): ToolPipeline {
  const authorize: AuthorizeAdapter = {
    async authorize(req): Promise<
      | { allowed: true; via?: string }
      | {
          allowed: 'ask';
          request: PermissionDetail;
          promptLevel?: import('@shanhai/contracts').PermissionPromptLevel;
        }
      | { allowed: false; reason: string }
    > {
      // per-session 工作区根：多项目并行会话各自以自己的目录为越界基准
      const outcome = await guard.authorize({
        detail: req.detail,
        ...(req.workspaceRoot !== undefined ? { workspaceRoot: req.workspaceRoot } : {}),
        ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
        ...(req.runId !== undefined ? { runId: req.runId } : {}),
      });
      if (outcome.allowed === true) return { allowed: true, via: outcome.via };
      if (outcome.allowed === false) {
        return { allowed: false, reason: outcome.reason };
      }
      // outcome.allowed === 'ask'
      // 步骤 4：弱提醒（notice）原样透传 → ToolPipeline 直接放行（可回滚的常规写入）；
      //   强提醒（modal）才要求人工决策。
      const promptLevel = outcome.promptLevel ?? 'modal';
      if (promptLevel === 'notice') {
        // P1.5：控制面全量审批时，notice 也要交给上层决策，不再本地静默放行
        process.stderr.write(
          forcePermissionPrompt
            ? `[permission:escalated] tool=${outcome.request.toolName} tier=${outcome.request.tier} (控制面全量审批)\n`
            : `[permission:notice] tool=${outcome.request.toolName} tier=${outcome.request.tier} (可回滚的常规操作，不打断)\n`,
        );
        return { allowed: 'ask', request: outcome.request, promptLevel: 'notice' };
      }
      if (!headlessAutoApprove) {
        return { allowed: false, reason: `permission_required: ${outcome.request.tier}` };
      }
      const tag = `[permission:auto-approve] tool=${outcome.request.toolName} tier=${outcome.request.tier} args=${JSON.stringify(outcome.request.args ?? {}).slice(0, 120)}`;
      process.stderr.write(`${tag}\n`);
      return { allowed: 'ask', request: outcome.request, promptLevel: 'modal' };
    },
  };
  const opts: {
    hooks?: ToolPipelineHooks;
    authorize: AuthorizeAdapter;
    snapshot: ContractsSnapshotPort;
    artifactWriter?: (
      ctx: import('@shanhai/contracts').ToolExecutionContext,
      content: string,
      meta: { toolName: string; args: unknown; truncated: boolean },
    ) => Promise<
      | { externalized: false }
      | {
          externalized?: true;
          artifactId: string;
          uri: string;
          preview: string;
          summary: string;
          totalBytes: number;
        }
    >;
    requestPermissionDecision?: (
      detail: PermissionDetail,
      ctx: import('@shanhai/contracts').ToolExecutionContext,
    ) => Promise<PermissionDecision>;
    forcePermissionPrompt?: boolean;
    rememberPermission?: (
      detail: PermissionDetail,
      decision: PermissionDecision,
      ctx: import('@shanhai/contracts').ToolExecutionContext,
    ) => Promise<void> | void;
    allowForRun?: (detail: PermissionDetail, runId: string) => void;
    onPermissionDecided?: (
      detail: PermissionDetail,
      decision: PermissionDecision,
      ctx: import('@shanhai/contracts').ToolExecutionContext,
    ) => void;
  } = {
    authorize,
    snapshot,
    artifactWriter: async (ctx, content, meta) => {
      const bytes = Buffer.byteLength(content, 'utf-8');
      const lines = content.split('\n').length;
      if (!externalizationDecision(bytes, lines, 8 * 1024)) {
        return { externalized: false as const };
      }
      const args = (meta.args ?? {}) as Record<string, unknown>;
      const argPath = typeof args['path'] === 'string' ? args['path'] : undefined;
      const pattern = typeof args['pattern'] === 'string' ? args['pattern'] : undefined;
      const put = await artifactStore.put(
        {
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          toolCallId: ctx.toolCallId,
          toolName: meta.toolName,
          content,
          mimeType: 'text/plain',
        },
        {
          ...(argPath !== undefined ? { path: argPath } : {}),
          source: pattern !== undefined ? `${meta.toolName} ${pattern}` : meta.toolName,
          ...(meta.truncated ? { truncated: true } : {}),
        },
      );
      return {
        externalized: true as const,
        artifactId: put.handle.artifactId,
        uri: put.handle.uri,
        preview: put.handle.preview,
        summary: put.handle.summary,
        totalBytes: put.handle.totalBytes,
      };
    },
    ...(preWriteBarrier ? { preWriteBarrier } : {}),
    ...(forcePermissionPrompt ? { forcePermissionPrompt: true } : {}),
  };
  // 「本会话 / 项目 / 全局允许」→ 落成「类别规则」（tool + classKey 或精确命令），
  //   而不是「允许整个工具」；重复类别不重复落盘。
  //
  //   scope 绑定（v1.93+）：
  //     session → sessionId = ctx.sessionId（缺 sessionId 则不落规则，fail-closed）
  //     project → projectKey = deriveProjectKeyId(ctx.workspaceRoot)
  //     global  → 两者 null
  //   绑定后 Guard.ruleAppliesTo 会做匹配校验，避免「本会话允许」退化成全局授权。
  opts.rememberPermission = async (detail, decision, ctx) => {
    if (decision.scope === 'run' || decision.scope === 'once') return;
    const sessionId = decision.scope === 'session' ? ctx.sessionId : null;
    if (decision.scope === 'session' && (sessionId === null || sessionId === undefined)) return;
    const projectKey = decision.scope === 'project' ? guard.projectKeyFor(ctx.workspaceRoot) : null;
    const match = deriveRuleMatch(detail);
    const exists = guard
      .listRules()
      .some(
        (r) =>
          r.effect === 'allow' &&
          r.scope === decision.scope &&
          (r.sessionId ?? null) === (sessionId ?? null) &&
          (r.projectKey ?? null) === (projectKey ?? null) &&
          r.match.toolName === match.toolName &&
          r.match.classKey === match.classKey &&
          r.match.commandPattern === match.commandPattern,
      );
    if (exists) return;
    await guard.addRule({
      scope: decision.scope,
      projectKey,
      sessionId,
      match,
      effect: 'allow',
      fingerprint: '',
      source: 'user',
    });
  };
  // 「本次任务允许」→ Guard 内按 runId + classKey 记住，不写长期规则
  opts.allowForRun = (detail, runId) => guard.addRunAllowance(detail, runId);
  // 人工决策审计：后续可用 audit.summary() 找出「批准率高的类别」沉淀为规则
  opts.onPermissionDecided = (detail, decision, ctx) => {
    audit?.recordHuman({
      at: new Date().toISOString(),
      ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
      toolName: detail.toolName,
      ...(detail.classKey !== undefined ? { classKey: detail.classKey } : {}),
      effect: decision.effect === 'allow' ? 'allow' : 'deny',
      scope: decision.scope,
      ...(detail.requiresReview === true ? { requiresReview: true } : {}),
    });
  };
  if (interactiveDecision) {
    // 交互式审批优先：UI 未答前 run 挂起，等于真·人工审核。
    opts.requestPermissionDecision = interactiveDecision;
  } else if (headlessAutoApprove) {
    opts.requestPermissionDecision = async (
      detail: PermissionDetail,
    ): Promise<PermissionDecision> => {
      process.stderr.write(
        `[permission:auto-approve] tool=${detail.toolName} tier=${detail.tier}\n`,
      );
      return { effect: 'allow', scope: 'once', remembered: false };
    };
  }
  return new ToolPipeline(opts);
}

// M5-03.1 起 kernel 不再自定义 SnapshotPort，而是转发 §11.5 在 contracts 的唯一定义，
// 两份定义的分歧（kernel 缺 list/diff、capture 用 string 而非 CheckpointReason）随之消失。
// 本函数因此退化为恒等透传；保留导出以维持既有 API 与调用点不变。
export function adapterToKernelSnapshotPort(input: ContractsSnapshotPort): KernelSnapshotPort {
  return input;
}

// J-1 / ADR-0033 · L0.4：bootstrapRuntime 注入到 Orchestrator 的 assembleContext 闭包。
//   当前 (v1.27) 实现的最小子集：
//   - session 从 sessionRepo.getById 拿真数据
//   - tools 从 toolRegistry.all() 拿全 7 段 system.capabilities / tools[] 的真实列表
//   - now / workspaceRoot / shellType / platform / profileId / yoloActive 从环境 + opts
//   - memories / projectKnowledge / workingMemory / activeSkill / loopGuardNudges / stage
//     暂留空（L1.x 子卡按真实顺序落地前不伪造）
//
//   注意：user prompt 入口是 StartInput.history (CLI 已把 user prompt 作为
//   { role: 'user', content } 喂入)，PromptBuilder.history 已包含；不需重复。
export function buildAssembleContext(opts: {
  sessionRepo: SessionRepository;
  toolRegistry: ToolRegistry;
  memoryService: MemoryService;
  // P2：稳定记忆包（epoch 发布；run 内冻结）
  memoryPackService: MemoryPackService;
  workspaceRoot: string;
  stageDetector: StageDetector;
  loopGuard: LoopGuard;
  // v1.84 §B：recall scope 必须带 projectKey / userId
  //   （见 SPEC §7.1 / memory.ts MemoryScope 注释 —— sessionId 是 working 层用的）
  recallProjectKey?: string;
  recallUserId?: string;
  // §19 M4-10 / ADR-0055：Skill 自动激活 classifier（duck-type）
  skillClassifier?: import('../prompt/skill-classifier.ts').SkillClassifierLike;
  skillClassifierConfig?: import('../prompt/skill-classifier.ts').ClassifierConfig;
  // DeepSeek Harness 式：skill 目录（注入 system <available_skills>）
  //   §Cache Prefix：provider 仅在 run 首次 assemble 调用一次，run 内冻结。
  skillCatalog?: () => readonly SkillCatalogEntry[];
  // M5-记忆注入开关（v1.87）：默认关。开启后 recallMemoryBlock 才会产出非空 block。
  //   desktop 主进程读 ~/.shanhai/config.json 的 memory.injectionEnabled；
  //   未注入时回退到环境变量 SHANHAI_MEMORY_INJECTION；都没有则 false。
  //
  // v1.92+：改成「getter 形式」让运行时热生效。`getMemoryInjectionEnabled`
  //   是 () => boolean；每次 assembleContext 都会再调用一次读取最新值。
  //   旧 boolean 值由 bootstrapRuntime 入口 coerce 成 getter（coerceToGetter）。
  getMemoryInjectionEnabled?: () => boolean;
  /**
   * P1-8：runtime 实际装配的服务键。提供时工具选择按 `requiredCapabilities` 裁剪目录；
   *   未提供（如单测）则保持旧行为（不过滤）。
   */
  availableCapabilities?: string[];
}): AssembleContextFn {
  // 形参 opts 解构后函数体内直接用（去掉真未用 field）
  const {
    memoryService,
    memoryPackService,
    sessionRepo,
    toolRegistry,
    workspaceRoot,
    stageDetector,
    loopGuard,
    recallProjectKey,
    recallUserId,
    skillClassifier,
    skillClassifierConfig,
    skillCatalog,
    getMemoryInjectionEnabled,
    availableCapabilities,
  } = opts;
  // P2：run 内冻结的 pack 文本。key = runId（无 runId 时退回 session），
  //   保证「同一次 run 的多次 LLM 请求」看到完全相同的 pack 字节。
  // P3：同时保留 entryIds，用于记录 zone='pack' 的曝光（参与归因）。
  const runPackBlocks = new Map<
    string,
    { block: string; entryIds: import('@shanhai/contracts').MemoryId[]; tokens: number }
  >();
  // §Cache Prefix：run 内冻结的「稳定前缀快照」。
  //   项目知识（AGENTS.md / .shanhai/rules / package.json）与 skill 目录都进
  //   cache prefix，但来源是磁盘：工具执行（write_file / edit_file / run_command
  //   / create_skill）随时可能改写它。若每轮重读，前缀会在同一 run 中途变化 →
  //   稳定 system 段抖动 → 整段 prefix cache（含其后全部 history）作废。
  //   与 memory_pack 同策略：只在 run 的首次 assemble 读一次。
  //   - key = runId；无 runId（单测 / 未接线路径）不缓存，保持原「每轮现取」行为。
  const runStaticBlocks = new Map<
    string,
    {
      projectKnowledge: ReturnType<typeof loadProjectKnowledge>;
      skillCatalog: readonly SkillCatalogEntry[] | undefined;
    }
  >();
  return async (input, _session, callOpts) => {
    // _session 留给 Orchestrator.assembleLlmRequest 调用契约（biome `_` 前缀豁免）
    // J-1 / ADR-0033 · L0.4：从 sessionRepo 拿真 session（兜底：拿不到时
    //   用 stub Session 保证 Orchestrator.assembleLlmRequest 不抛）
    const session: Session =
      (sessionRepo.getById(input.sessionId) as Session | null) ??
      makeStubSessionFromInput(input.sessionId, workspaceRoot);
    // 工作区绑定：会话级 workspaceRoot 优先（多项目并行时各自的项目知识 / 路径提示
    //   必须来自自己的目录），缺失时回退 runtime 默认根。
    const effectiveWorkspaceRoot =
      session.workspaceRoot && session.workspaceRoot.length > 0
        ? session.workspaceRoot
        : workspaceRoot;
    // §Cache Prefix：稳定前缀快照（run 内冻结；见 runStaticBlocks 注释）。
    const runKey = callOpts?.runId;
    let runStatic = runKey !== undefined ? runStaticBlocks.get(runKey) : undefined;
    if (runStatic === undefined) {
      runStatic = {
        projectKnowledge: loadProjectKnowledge({ workspaceRoot: effectiveWorkspaceRoot }),
        skillCatalog: skillCatalog ? safeSkillCatalog(skillCatalog) : undefined,
      };
      if (runKey !== undefined) {
        runStaticBlocks.set(runKey, runStatic);
        if (runStaticBlocks.size > 64) {
          const firstRunKey = runStaticBlocks.keys().next();
          if (!firstRunKey.done) runStaticBlocks.delete(firstRunKey.value);
        }
      }
    }
    const now = new Date().toISOString();
    const history = input.history ?? [];
    // §M4-18-a：多模态 parts 优先（image-only 的 user 轮 content 为空）。
    const historyParts = history.map((h) => ({
      role: h.role as 'system' | 'user' | 'assistant' | 'tool',
      parts:
        h.parts && h.parts.length > 0
          ? h.parts
          : h.content
            ? [{ type: 'text', text: h.content }]
            : [],
      createdAt: now,
    }));
    const lastHistory = history[history.length - 1];
    const currentTurn = {
      role: (lastHistory?.role ?? 'user') as 'user' | 'assistant' | 'tool',
      parts:
        lastHistory?.parts && lastHistory.parts.length > 0
          ? lastHistory.parts
          : lastHistory?.content
            ? [{ type: 'text', text: lastHistory.content }]
            : [],
      createdAt: now,
    };
    // L1.3 memory recall query 触发：从 user prompt 末尾取 top-200 字符作 query
    // M5-记忆开关：默认关闭。开启后，记忆会注入到 LLM system prompt 的尾部。
    //   - 关闭时：memories.renderedBlock 返回空串，模型看不到任何长期记忆；
    //     但 reflect 仍会写库（v1.87 起只写高质量、且仅源自 user 消息）。
    //   - 读取顺序（每次都重读，hot-toggle）：
    //     1) opts.getMemoryInjectionEnabled()  // desktop 主进程可变变量（v1.92+）
    //     2) process.env.SHANHAI_MEMORY_INJECTION // CLI 兜底
    //     3) false
    //   - 设 true/'1'/'on' 视为开；其他（含未设）视为关。
    const memoryInjectionEnabled: boolean = readMemoryInjectionEffective(getMemoryInjectionEnabled);

    // P2：Stable Memory Pack。
    //   * 只在 run 的第一次 assemble 计算（后续请求复用冻结文本）
    //   * 注入关闭时不做 pack 编译/发布，避免无意义地改动 cache 前缀
    const packScopeKey = recallProjectKey ?? deriveProjectKeyId(effectiveWorkspaceRoot);
    const packScope: import('@shanhai/contracts').MemoryScope = {
      projectKey: packScopeKey,
      userId: recallUserId ?? 'local',
    };
    const packCacheKey = callOpts?.runId ?? `session:${input.sessionId}`;
    const packTurnIndex = (input.history ?? []).filter((h) => h.role === 'user').length;
    let packEntry = runPackBlocks.get(packCacheKey);
    if (packEntry === undefined) {
      packEntry = { block: '', entryIds: [], tokens: 0 };
      if (memoryInjectionEnabled) {
        try {
          const snapshot = memoryPackService.ensurePack({
            scopeKey: packScopeKey,
            scope: packScope,
            sessionId: input.sessionId,
            ...(callOpts?.runId !== undefined ? { runId: callOpts.runId } : {}),
          });
          if (snapshot) {
            packEntry = {
              block: snapshot.renderedBlock,
              entryIds: snapshot.entryIds,
              tokens: snapshot.tokens,
            };
            // P3：常驻包曝光（参与归因 / 「为什么注入」）
            memoryService.logPackExposure({
              sessionId: input.sessionId,
              ...(callOpts?.runId !== undefined ? { runId: callOpts.runId } : {}),
              turnIndex: packTurnIndex,
              entryIds: snapshot.entryIds,
              tokens: snapshot.tokens,
            });
          }
        } catch {
          // pack 是增强项：编译/发布失败不阻塞 run
        }
      }
      runPackBlocks.set(packCacheKey, packEntry);
      if (runPackBlocks.size > 64) {
        const first = runPackBlocks.keys().next();
        if (!first.done) runPackBlocks.delete(first.value);
      }
    }
    const memoryPackBlock = packEntry.block;

    // P0/P1：召回统一走 MemoryService.recall（hybrid：FTS + 向量 + 先验 + MMR）。
    //   * 注入开关关闭时仍跑召回并记录 exposure（影子召回，用于评估），只是不返回 block。
    //   * scope 缺省按 effectiveWorkspaceRoot 派生 projectKey + 单机用户 'local'，
    //     避免桌面端未显式传 projectKey 时 fail-closed 永远召回为空。
    const recallMemoryBlock = async (callOpts?: {
      runId?: import('@shanhai/contracts').RunId;
    }): Promise<string> => {
      try {
        const lastUser = (input.history ?? []).filter((h) => h.role === 'user').pop();
        // e5-small 上限 512 token；中文 500 字符是保守上界（末尾通常才是真实诉求）
        const queryText = (lastUser?.content ?? '').slice(-500).trim();
        if (queryText.length === 0) return '';
        const recallScope: import('@shanhai/contracts').MemoryScope = {
          projectKey: recallProjectKey ?? deriveProjectKeyId(effectiveWorkspaceRoot),
          userId: recallUserId ?? 'local',
        };
        const turnIndex = (input.history ?? []).filter((h) => h.role === 'user').length;
        const result = await memoryService.recall(
          {
            text: queryText,
            scope: recallScope,
            limit: 30,
            minConfidence: 0.3,
            strategy: 'hybrid',
          },
          {
            topK: 8,
            // 注入关闭时只跑 FTS 影子召回，不做 query embedding（避免无收益的推理开销）
            skipEmbedding: !memoryInjectionEnabled,
            // 已在 Stable Pack 的条目不再重复走 Volatile Slice
            excludeEntryIds: packEntry.entryIds,
            exposure: {
              sessionId: input.sessionId,
              ...(callOpts?.runId !== undefined ? { runId: callOpts.runId } : {}),
              turnIndex,
              zone: 'volatile',
              injected: memoryInjectionEnabled,
            },
          },
        );
        if (!memoryInjectionEnabled || result.entries.length === 0) return '';
        return result.renderedBlock;
      } catch {
        // §3.2 失败降级：recall 失败不阻塞 run；return 空字符串
        return '';
      }
    };

    // P4：触发式记忆（command / error_signature）。与语义召回共用 memories 段，
    //   位置在 history 之后，不影响缓存前缀。
    const buildTriggerBlock = async (): Promise<string> => {
      if (!memoryInjectionEnabled) return '';
      try {
        const lastUser = (input.history ?? []).filter((h) => h.role === 'user').pop();
        const lastTool = (input.history ?? []).filter((h) => h.role === 'tool').pop();
        const turnIndex = (input.history ?? []).filter((h) => h.role === 'user').length;
        const hint = memoryService.matchTriggerHints({
          scope: {
            projectKey: recallProjectKey ?? deriveProjectKeyId(effectiveWorkspaceRoot),
            userId: recallUserId ?? 'local',
          },
          context: {
            text: lastUser?.content ?? '',
            ...(lastTool?.content ? { errorText: lastTool.content } : {}),
          },
          sessionId: input.sessionId,
          ...(callOpts?.runId !== undefined ? { runId: callOpts.runId } : {}),
          turnIndex,
        });
        return hint.block;
      } catch {
        return '';
      }
    };

    // ADR-0085 / P1-1：按当前 stage 选工具子集（替代之前的 toolRegistry.all()）。
    //   - tools 段（system.capabilities + tools[]）只包含本阶段合理工具，减少 prompt 30-60%
    //   - selectionGuide 让 LLM 知道「这些工具何时用 / 不该用 / 互斥」，
    //     不再仅靠工具名相似度挑工具
    //   - emitSelectionGuide 默认关闭（实验观察）：guide 最多 1800 字符且每轮
    //     都排在 history 之后、user 之前，属于未缓存内容；先关掉观察工具准确率
    //     与 token 成本，需要重新启用时改回 true。
    //   - §0.1 hard rule 10：select() 抛错降级为「全部工具 + 无 guide」
    let tools: ToolManifest[] = [];
    let selectionGuide = '';
    try {
      const selection = toolRegistry.select({
        stage: stageDetector.getCurrentStage(),
        // 2026-11-18（根因）：必须包含 network —— MCP 浏览器工具 navigate/click/type/press
        //   带 openWorldHint → tier=network；缺了它会在「基础集过滤」阶段被删，模型只剩
        //   readonly 的 snapshot/status/guide，导航无从谈起（实测模型被迫直连 CDP 端点）。
        permissions: ['read', 'write', 'execute', 'network'],
        enabledCapabilities: [],
        // P1-8：按实际装配的服务裁剪目录（未装配 memory / semantic / skills 等不出现）
        ...(availableCapabilities ? { availableCapabilities } : {}),
        maxSchemaTokens: 6000,
        yolo: false,
        emitSelectionGuide: false,
      });
      tools = selection.tools.map((t) => t.manifest);
      selectionGuide = selection.selectionGuide ?? '';
    } catch {
      // fallback：失败时不阻塞 run，按旧行为传所有工具
      tools = toolRegistry.all().map((t) => t.manifest);
    }

    return {
      session,
      now,
      tools,
      // ADR-0085 / P1-1：selectionGuide 注入到 PromptBuilder（system.tool_selection_guide 段）
      ...(selectionGuide.length > 0 ? { selectionGuide } : {}),
      // L1.3 memories 段：memoryService.recall（P1 hybrid）+ exposure 日志
      // P4：触发提示与语义召回合并到同一段（都在 history 之后）
      memories: {
        renderedBlock: [await recallMemoryBlock(callOpts), await buildTriggerBlock()]
          .filter((s) => s.length > 0)
          .join('\n'),
      },
      // P2：稳定记忆包（进 cache 前缀；run 内冻结）
      memoryPack: { renderedBlock: memoryPackBlock },
      // L1.1 projectKnowledge loader（AGENTS.md + .shanhai/rules/*.md + package.json）
      //   预算由 loader 内部 enforce（12000 chars cap + 8000 chars cut for AGENTS/Agent）
      //   §Cache Prefix：run 内冻结（工具改写这些文件不应让前缀中途变化）
      projectKnowledge: runStatic.projectKnowledge,
      // L1.5 workingMemory render helper（MemoryService.snapshotWorkingMemory +
      //   renderWorkingMemoryForInjection 输出 §7.3 压缩视图）
      //   PromptBuildInput.workingMemory 形状是 { renderedBlock }；
      //   renderWorkingMemoryForInjection 返回 { block, tokens, counts } —— 转接。
      workingMemory: (() => {
        const snapshot = memoryService.snapshotWorkingMemory(input.sessionId);
        return { renderedBlock: renderWorkingMemoryForInjection(snapshot).block };
      })(),
      history: historyParts,
      currentTurn,
      // L1.4：StageDetector.getCurrentStage() 取最新 stage（heuristic 模式下每
      //   turn 才更新一次；assembleContext 不主动调 .detect() 以避免额外 LLM 调用）
      stage: stageDetector.getCurrentStage(),
      // §19 M4-10 / ADR-0055：activeSkill 留给 PromptBuilder 自动激活路径
      //   （classifier 缺时 → null；命中 → PromptBuilder 内部 render + 注入）。
      //   slash /skill 路径另由 orchestrator 显式注入。
      activeSkill: null,
      // §19 M5+ / v1.92+ Models-rescue：activeModelId 同源逻辑（null = 走 models.json.activeModelId 兜底）。
      activeModelId: null,
      // §19 M4-10 / ADR-0055：自动激活 classifier（duck-type）
      //   - desktop: 注入 SkillsLoaderRuntime 实例（§3.2 DI 通过 opt 透传，kernel 不 import plugins）
      //   - CLI headless: undefined（不跑 classifier）
      ...(skillClassifier ? { skillClassifier } : {}),
      ...(skillClassifierConfig ? { skillClassifierConfig } : {}),
      // DeepSeek Harness 式渐进披露：目录进 system，正文由 skill 工具按需加载
      //   §Cache Prefix：run 内冻结（create_skill / 编辑 SKILL.md 触发的 reload
      //   只在下一个 run 生效，避免工具轮中途截断前缀缓存）
      ...(runStatic.skillCatalog !== undefined ? { skillCatalog: runStatic.skillCatalog } : {}),
      // L1.4：LoopGuard.getRecentNudgeMessages(5) 取最近 5 条 nudge 字符串
      loopGuardNudges: [...loopGuard.getRecentNudgeMessages()],
      workspaceRoot: effectiveWorkspaceRoot,
      platform: (process.platform === 'linux' ||
      process.platform === 'darwin' ||
      process.platform === 'win32'
        ? process.platform
        : 'linux') as 'linux' | 'darwin' | 'win32',
      shellType: process.env['SHELL'] ?? '',
      profileId: 'default',
      yoloActive: false,
      budgetRemaining: 0,
    };
  };
}

/** skills 目录 provider 失败不阻塞 run（§0.1 硬规则 10：外部读取失败按空处理）。 */
function safeSkillCatalog(
  provider: () => readonly SkillCatalogEntry[],
): readonly SkillCatalogEntry[] {
  try {
    return provider();
  } catch {
    return [];
  }
}

// v1.92+：开关读取 helper（hot-toggle）
//   - desktop 主进程传可变变量驱动 → 每次 assembleContext 都现取最新值
//   - 没传 getter → 回退到环境变量 SHANHAI_MEMORY_INJECTION
//   - 都没有 → false
//   §15.5 / §3.2：纯函数，无 IO、可放心在 recall 热路径里反复调
function readMemoryInjectionEffective(getter: (() => boolean) | undefined): boolean {
  if (getter) {
    try {
      return Boolean(getter());
    } catch {
      return false;
    }
  }
  const env = process.env['SHANHAI_MEMORY_INJECTION'];
  if (env === undefined) return false;
  return env === '1' || env.toLowerCase() === 'true' || env.toLowerCase() === 'on';
}

// v1.92+：bootstrapRuntime 入口的向后兼容 helper。
//   旧 boolean 值自动包成 getter（CLI / 测试零修改）；新 getter 原样透传。
function coerceToGetter(v: boolean | (() => boolean)): () => boolean {
  return typeof v === 'function' ? v : () => v;
}

function makeStubSessionFromInput(sessionId: SessionId, workspaceRoot: string): Session {
  const now = new Date().toISOString();
  return {
    id: sessionId,
    title: 'stub-session',
    workspaceRoot,
    profileId: 'default',
    // [PROGRESS §84] / ADR-0066 — stub session 的 projectKey 仅占位
    //   L0.2 stub 阶段不进 SQLite；后续 L0.4+ 走 SessionRepository 真读
    projectKey: '' as ProjectKeyId,
    activeSkill: null,
    // §19 M5+ / v1.92+ Models-rescue：activeModelId stub 占位（null）
    activeModelId: null,
    status: 'idle',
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

// ADR-0085 / P1-4：runtime adapter —— 把 precondition-gate 包成 orchestrator 期望的
//   duck-type（check(sessionId, runId, toolName, args)）。
//   不直接 import precondition-gate.ts（避免 kernel 强依赖），
//   而是通过传入闭包把 read-tracker / failures 注入。
interface PreconditionGateAdapter {
  check(input: {
    sessionId: import('@shanhai/contracts').SessionId;
    runId: import('@shanhai/contracts').RunId;
    toolName: string;
    args: unknown;
    workspaceRoot: string;
  }): { allowed: true } | { allowed: false; hint: string };
}

/** read-tracker 快照（tools-builtin getReadState 的返回结构） */
interface ReadStateSnapshot {
  hash: string;
  slice?: { offset: number; limit: number };
  afterWrite: boolean;
  runId?: string;
}

function buildPreconditionGate(deps: {
  getReadState: (sessionId: string, path: string) => ReadStateSnapshot | undefined;
  getRecentFailures: () => ReadonlyArray<{
    name: string;
    argsHash: string;
    toolErrorCode?: string;
  }>;
  disabled: boolean;
}): PreconditionGateAdapter {
  return {
    check(input) {
      if (deps.disabled) return { allowed: true };
      const rawPath = extractPathFromArgs(input.args);

      // 规则 1：duplicate_read —— 只有「内容没变 + 读的还是同一段」才算重复。
      //   之前的实现只看 path 是否出现过，导致三类误杀：
      //     a) 大文件翻页（offset/limit 不同）被拒；
      //     b) 文件被改过（写工具/外部编辑器）后想确认，仍被拒；
      //     c) 刚写完想 re-read 一次验证，被拒。
      //   file_info 不再拦截：它只返回 size/mtime，是「确认是否变更」的正规手段。
      if (input.toolName === 'read_file' && rawPath) {
        const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(input.workspaceRoot, rawPath);
        const state = deps.getReadState(input.sessionId, abs);
        if (state && !state.afterWrite) {
          const requested = readSliceFromArgs(input.args);
          const onDiskHash = shortHashOfFile(abs);
          const unchanged = onDiskHash !== null && onDiskHash === state.hash;
          // 只在同一个 run 内拦截：跨 run（新的一轮对话）时上下文可能已被压缩，
          //   模型确实需要重新拿到文件内容，放行。
          const sameRun = state.runId === undefined || state.runId === input.runId;
          const sameSlice =
            state.slice !== undefined &&
            state.slice.offset === requested.offset &&
            state.slice.limit === requested.limit;
          if (unchanged && sameRun && sameSlice) {
            return {
              allowed: false,
              hint:
                `[precondition gate] 文件内容未变更（contentHash=${state.hash}），` +
                `且本会话已读过同一区间（offset=${requested.offset}, limit=${requested.limit}）。` +
                `请直接使用上文的读取结果；若只想定位某段内容，用 grep 精确搜索；` +
                `如确实需要重新读取整份文件，请改用不同的 offset/limit 分页参数。`,
            };
          }
        }
      }

      // 规则 2：recent_failure（同 name + argsHash 在本 run 已失败）
      const argsHash = hashArgsQuick(input.args);
      const failures = deps.getRecentFailures();
      if (failures.length > 0) {
        const dup = failures.find((f) => f.name === input.toolName && f.argsHash === argsHash);
        if (dup) {
          return {
            allowed: false,
            hint:
              `[precondition gate] 这个工具调用 (${input.toolName}) 本 run 内已失败一次（${dup.toolErrorCode ?? 'unknown'}）。` +
              `请先换一个调用方式（不同 args 或不同工具），不要盲调同一个调用。`,
          };
        }
      }

      return { allowed: true };
    },
  };
}

/** read_file 的默认切片必须与 fs-tools 里的默认值保持一致。 */
function readSliceFromArgs(args: unknown): { offset: number; limit: number } {
  const a = (args ?? {}) as Record<string, unknown>;
  const offset = typeof a['offset'] === 'number' ? a['offset'] : 0;
  const limit = typeof a['limit'] === 'number' ? a['limit'] : 2000;
  return { offset, limit };
}

/**
 * §gate-compaction-fix P2：contentHash 缓存。
 *   旧实现每次 read_file 都会 readFileSync 整个文件来算 hash —— 长会话里
 *   read_file 上百次、且可能命中 1MB+ 的大文件，纯属浪费。
 *   这里用 (mtimeMs, size) 作为廉价校验：两者都没变就复用上次的 hash。
 *   任一变化都重算，所以外部编辑器改文件、我们自己的写工具改文件都能被感知。
 */
const fileHashCache = new Map<string, { mtimeMs: number; size: number; hash: string }>();
const FILE_HASH_CACHE_MAX = 512;

/**
 * 计算磁盘上文件的 contentHash（与 fs-tools.shortHash 同语义：sha256 hex 前 16 位）。
 * 读不到（已删除 / 无权限）返回 null —— 交给工具自己报 resource_not_found。
 */
function shortHashOfFile(abs: string): string | null {
  try {
    const st = statSync(abs);
    const cached = fileHashCache.get(abs);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.hash;
    }
    const hash = createHash('sha256')
      .update(readFileSync(abs, 'utf-8'), 'utf-8')
      .digest('hex')
      .slice(0, 16);
    if (fileHashCache.size >= FILE_HASH_CACHE_MAX) {
      const oldest = fileHashCache.keys().next().value;
      if (oldest !== undefined) fileHashCache.delete(oldest);
    }
    fileHashCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, hash });
    return hash;
  } catch {
    fileHashCache.delete(abs);
    return null;
  }
}

function extractPathFromArgs(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const a = args as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'target']) {
    const v = a[key];
    if (typeof v === 'string') return v;
  }
  return null;
}

function hashArgsQuick(args: unknown): string {
  try {
    return `${String(args).length.toString(36)}:${typeof args === 'string' ? 's' : 'o'}`;
  } catch {
    return 'invalid';
  }
}
