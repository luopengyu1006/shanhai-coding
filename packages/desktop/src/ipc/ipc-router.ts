// SPEC §13.3 背压与节流：
//   text.delta / reasoning.delta → 16ms（60fps）批量合并同一 messageId，单批 ≤ 8 KB；超出则拆批
//   tool.call.progress.partial_output → 每 100ms 合并，单次 ≤ 4 KB
//   budget.update → 最多每 2s 一次，或占比变化 > 1% 时立即
//   其余 → 不节流
// 背压：webContents 未消费或缓冲区积压 > 1000 条 → 丢弃 *.delta，保留状态变更类事件
//
// SPEC §19 M5-08 / ADR-0042 Step 1：IpcRouter 接入 RuntimePool（多 session 并行）
//   * `runtime` 仍保留向后兼容（旧装配层无 pool 仍可用；handle 默认行为不变）
//   * `pool` 可选注入 → 用于 §M5-08 多 session attach / detach / status 查询
//   * `shanhai.session.send / interrupt / open / close` 走 pool.acquire(sessionId)
//     取得 handle 后调相应方法；sessionLockHeld → 返 { ok: false, code: 'E_POOL_LOCK_HELD' }
//   * `shanhai.session.subscribe`：renderer 调一次 = 注册一对 (sessionId, handler)
//     到 router 内部订阅表；orchestrator.subscribe 返回的 unsub 包到 router.dispose

import type {
  AgentEvent,
  AllowScope,
  AttachmentSummary,
  BrowserPreviewControlParams,
  BrowserPreviewControlResult,
  BudgetStatusResult,
  CacheHitSeriesResult,
  EmbeddingConsentCheckResult,
  EmbeddingConsentGrantResult,
  EmbeddingConsentRevokeResult,
  IpcEventEnvelope,
  IpcRequestEnvelope,
  IpcResponseEnvelope,
  IsoTimestamp,
  McpAddParams,
  McpAddResult,
  McpConnection,
  McpGetResult,
  McpListResult,
  McpReconnectResult,
  McpRemoveResult,
  McpServerConfig,
  McpServerConfigForUi,
  McpServerListEntry,
  McpServerStatusEntry,
  McpServerStatusEntryForUi,
  McpSetEnabledResult,
  McpToolsResult,
  McpUpdateParams,
  McpUpdateResult,
  MessageId,
  PendingInput,
  PendingInputCancelResult,
  PendingInputListResult,
  PermissionHistoryEntry,
  PermissionRule,
  PoolStatusResult,
  RunId,
  ScheduleCreateParams,
  ScheduleHistoryParams,
  ScheduleIdParams,
  ScheduleListParams,
  SchedulePayload,
  ScheduleRecord,
  ScheduleRecordView,
  ScheduleRule,
  ScheduleRun,
  ScheduleServiceHandle,
  ScheduleStatus,
  ScheduleUpdateParams,
  SendMode,
  SessionAggregateResult,
  SessionCacheHitRequestsResult,
  SessionCacheHitResult,
  SessionId,
  SessionSendDocument,
  SkillActivatedView,
  SkillCatalogView,
  SkillOrigin,
  SkillsReloadResult,
  SpanView,
  TaskId,
  TerminalControlParams,
  TerminalControlResult,
  ToolCallId,
  TraceGetResult,
  TraceListResult,
  UsageByModelResult,
  UsageByRoleResult,
} from '@shanhai/contracts';
import {
  EMPTY_RUN_USAGE,
  IPC_ROUTER_SKIPLIST,
  IPC_WHITELIST,
  // §browser-session（ADR-0095）：会话 id 在 MCP 请求 `_meta` 里的键名（值导出）。
  MCP_SESSION_META_KEY,
  tallyTodoProgress,
} from '@shanhai/contracts';
import { deriveProjectKeyId } from '@shanhai/contracts/utils/project-key';
import type { Guard } from '@shanhai/guard';
import { canonicalizeWorkspaceRoot, WorkspaceBinder, WorkspaceBindingError } from '@shanhai/guard';
import type { GlobalCostCap, RuntimePool, SessionHistoryService } from '@shanhai/kernel';
import {
  buildAttachmentPrompt,
  type IngestedAttachment,
  ingestAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TEXT_ATTACHMENT_CHARS,
  readControlPlaneLease,
  workspaceBusyMessage,
} from '@shanhai/kernel';
// §19 M4-04 / ADR-0062 — MCP 配置持久化（走 plugins 包 mcp-config）+ McpBridge 单例
import {
  loadMcpConfigAt,
  type McpConfigFile,
  removeServer as mcpRemoveServer,
  upsertServer as mcpUpsertServer,
  saveMcpConfigAt,
} from '@shanhai/plugins';
import type { TraceRepository, TraceSpanSummary, UsageRepositoryHandle } from '@shanhai/storage';
// §19 M3-02 v2 / ADR-0060 — API embedding 用户同意（走 storage 包 consent-store）
import {
  type ConsentRecord,
  EmbeddingConsentKind as EmbeddingConsentKindConst,
  hasApiEmbeddingConsent,
  readConsent,
  revokeConsent,
  writeConsent,
} from '@shanhai/storage';

// §B.3.a：RouterSink 类型与 sink 装饰器在 ipc-sink.ts 维护（无 Electron 依赖）。
// 这里 re-export 保持向后兼容（外部 import { RouterSink } from '.../ipc-router'）。
import type { RouterSink } from './ipc-sink.ts';
import { type PendingInputStore, SessionInputQueue } from './session-input-queue.ts';

// re-export：verbatimModuleSyntax 下需要显式 type-only 形式
export type { RouterSink };

export interface RouterOptions {
  runtime: import('../runtime/runtime-bootstrap.ts').RuntimeHandle;
  // §human-input §cross-restart-recovery：可选 humanInput 句柄。
  //   注入后 shanhai.humanInput.* channel 可用（不注入返 E_NOT_READY，向后兼容）。
  humanInput?: import('@shanhai/kernel').SQLiteHumanInputBridge;
  // §19 M5-08 / ADR-0042 Step 1：可选 pool。注入后多 session 并行入口可用
  //   （不注入时 router 仍按旧 runtime 行为；向后兼容）。
  pool?: RuntimePool;
  // §10.6 v2：可选定定时任务服务。注入后 schedule.* 8 条 channel 可用
  //   （不注入时返回 E_NOT_READY，向前兼容）。
  scheduleService?: ScheduleServiceHandle;
  // §19 M5-16 / ADR-0045：可选 guard。注入后 permission.rules.* 3 条 channel 路由可用
  //   （不注入时 permission.rules.* 返 E_NOT_READY，向后兼容）。
  guard?: Guard;
  // §19 M5-09 / ADR-0046：可选 history。注入后 session.history.* / session.tags.set /
  //   session.archive / session.export 五条 channel 路由可用
  //   （不注入时 5 条返 E_NOT_READY，向后兼容）。
  history?: SessionHistoryService;
  // §branch：可选 sessionBranch 句柄。注入后 shanhai.session.branch channel 路由可用
  //   （不注入时该 channel 返 E_NOT_READY，向后兼容）。
  sessionBranch?: import('@shanhai/kernel').SessionBranchService;
  // §19 M5-18 / ADR-0048：可选 usage 句柄。注入后 shanhai.usage.* 4 条 channel 路由可用
  //   （不注入时 4 条返 E_NOT_READY，向后兼容）。
  usage?: UsageRepositoryHandle;
  // §19 M5-18 / ADR-0048：可选 globalCostCap。注入后 shanhai.usage.budgetStatus channel 路由可用
  //   （不注入时该 channel 返 E_NOT_READY，向后兼容）。
  globalCostCap?: GlobalCostCap;
  // §19 M5-17 / ADR-0051：可选 trace 句柄。注入后 shanhai.trace.{query,get} 2 channel 路由可用
  //   （不注入时 2 条返 E_NOT_READY，向后兼容）。
  traceRepository?: TraceRepository;
  // §19 M4-09 / ADR-0052：可选 skillsLoader 句柄。注入后 shanhai.skills.{catalog,activate,deactivate}
  //   3 channel 路由可用（不注入时 3 条返 E_NOT_READY，向后兼容）。
  skillsLoader?: import('@shanhai/plugins').SkillsLoaderRuntime;
  // §19 M4-11 / ADR-0054：可选 slashRegistry 句柄。注入后 shanhai.slash.invoke channel 路由可用
  //   （不注入时该 channel 返 E_NOT_READY，向后兼容）。
  slashRegistry?: import('@shanhai/plugins').SlashCommandRegistry;
  // §19 M3-02 v2 / ADR-0060：可选 dataDir（consent.json 落盘目录）。
  //   注入后 shanhai.embedding.consent.{check,grant,revoke} 3 条 channel 路由可用
  //   （不注入时 3 条返 E_NOT_READY，向后兼容）。
  dataDir?: string;
  // §19 M4-04 / ADR-0062：可选 mcpBridge + dataDir（mcp.json 落盘目录）。
  //   注入后 shanhai.mcp.{list,get,add,update,remove,setEnabled,reconnect,tools} 8 channel 路由可用
  //   （不注入时 8 条返 E_NOT_READY，向后兼容）。
  mcpBridge?: import('@shanhai/plugins').McpBridge;
  /**
   * 当前激活的项目目录（由 desktop 主进程的 WorkspaceService 提供）。
   *   - session.create 未显式传 workspaceRoot 时用它
   *   - session.send 从 session 行读，读不到时用它兜底
   *   缺省 null = 沿用旧行为（dataDir / process.cwd()）。
   */
  getActiveWorkspace?: () => string | null;
  /** 会话改绑目录后登记到「最近使用项目」列表（WorkspaceService.open） */
  recordWorkspace?: (root: string) => void;
  // P1：会话级待发送队列（运行中继续输入 → 入队，run 结束后自动派发）
  //   P2：注入持久化仓储后，进程重启可恢复未发送的消息。
  pendingInputRepo?: PendingInputStore;
  /** 人工审核闸门：注入后 shanhai.permission.decide 才真正释放挂起的工具调用 */
  permissionBroker?: import('./permission-broker.ts').PermissionBroker;
  /**
   * §remote-sync：会话创建成功后的旁路通知（飞书同步话题）。
   *   只读通知，不改变 session.create 的返回值 / 错误语义。
   */
  onSessionCreated?: (info: { sessionId: SessionId; workspaceRoot: string; title: string }) => void;
  /** 皮肤系统：SkinRepository 句柄（shanhai.skin.* 通道路由） */
  skinRepo?: import('@shanhai/storage').SkinRepository;
  sink?: RouterSink;
  onRateLimit?: (channel: string) => void;
  textBatchMs?: number;
  progressBatchMs?: number;
  budgetMinIntervalMs?: number;
  budgetSignificantDelta?: number;
  partialOutputMaxBytes?: number;
}

export interface IpcRouterHandle {
  handle(channel: string, envelope: unknown): Promise<unknown>;
  dispose(): Promise<void>;
}

const TEXT_BATCH_MS_DEFAULT = 16;
const PROGRESS_BATCH_MS_DEFAULT = 100;
const BUDGET_MIN_INTERVAL_MS_DEFAULT = 2000;
const BUDGET_SIGNIFICANT_DELTA_DEFAULT = 0.01;
const PARTIAL_OUTPUT_MAX_BYTES_DEFAULT = 4 * 1024;
const PENDING_BACKPRESSER_THRESHOLD = 1000;
// §13.3：text.delta / reasoning.delta 单批 ≤ 8 KB，超过立即拆批下发
const TEXT_BATCH_MAX_BYTES = 8 * 1024;
// §queue-retry：队列兜底轮询间隔。只在「有排队 + 有会话监听」时运行。
const QUEUE_RETRY_INTERVAL_MS = 5_000;

interface PendingTextDelta {
  sessionId: string;
  messageId: MessageId;
  runId: RunId;
  text: string;
  bytes: number;
}

/**
 * §Reasoning-UI：推理模型的思维链增量缓冲。
 *   reasoning.delta 没有 messageId（推理不属于某条 message），按 runId 合并。
 *   与 text.delta 共用 16ms flush 窗口，避免两路各自计时导致交错抖动。
 */
interface PendingReasoningDelta {
  sessionId: string;
  runId: RunId;
  text: string;
  bytes: number;
}

interface PendingProgress {
  sessionId: string;
  toolCallId: ToolCallId;
  partialOutput: string;
  bytes: number;
}

/**
 * §19 M5-08 / ADR-0042 Step 1：renderer-side 多 session 订阅句柄
 *   每个 (sessionId, subscriptionId) 对应一对：
 *     - router 内部登记（SubscriptionId）；
 *     - orchestrator.subscribe(sessionId, fn) 返回的 unsubscribe 闭包。
 *   router.dispose 一次性清全部。
 */
interface SessionSubscription {
  sessionId: SessionId;
  id: number;
  unsubscribeOrchestrator: () => void;
}

export class IpcRouter {
  private readonly sink: RouterSink;
  private readonly textBatchMs: number;
  private readonly progressBatchMs: number;
  private readonly budgetMinIntervalMs: number;
  private readonly budgetSignificantDelta: number;
  private readonly partialOutputMaxBytes: number;
  // §19 M5-08：装配时记录的 runtime 句柄（仅供 handle() 路由分发使用）。
  //   RouterSink 仍负责把事件流送到 webContents；Router 不内部依赖 orchestrator 的所有方法，
  //   仅调 orchestrator.subscribe / orchestrator.start / orchestrator.getState。
  private readonly runtime: import('../runtime/runtime-bootstrap.ts').RuntimeHandle;

  private textBuffers = new Map<string, PendingTextDelta>();
  /** §Reasoning-UI：runId → 思维链增量缓冲（与 textBuffers 共用 flush 定时器） */
  private reasoningBuffers = new Map<string, PendingReasoningDelta>();
  private textFlushTimer: NodeJS.Timeout | null = null;

  private progressBuffer = new Map<string, PendingProgress>();
  private progressFlushTimer: NodeJS.Timeout | null = null;

  private budgetLastFlushAt = 0;
  private budgetLastRatio = 0;

  // §human-input §cross-restart-recovery：可选 SQLite-backed 人类输入桥。
  //   注入后 shanhai.humanInput.* channel 路由可用（listPending 等）。
  private readonly humanInput: import('@shanhai/kernel').SQLiteHumanInputBridge | undefined;

  // §19 M5-08：可选 pool（多 session 并行）。注入后 router 路由分发可用
  private readonly pool: RuntimePool | undefined;

  // §10.6 v2：可选定定时任务服务（schedule.* 8 条 channel）
  private readonly scheduleService: ScheduleServiceHandle | undefined;

  // §19 M5-16：可选 guard（权限规则管理 UI）。注入后 permission.rules.* 3 条 channel 路由可用
  private readonly guard: Guard | undefined;

  // §19 M5-09 / ADR-0046：可选 history（会话历史管理 UI）。注入后 5 条 channel 路由可用
  private readonly history: SessionHistoryService | undefined;
  // §branch：可选 sessionBranch（会话分支）。注入后 shanhai.session.branch 路由可用
  private readonly sessionBranch: import('@shanhai/kernel').SessionBranchService | undefined;

  // §19 M5-18 / ADR-0048：可选 usage 句柄（仪表盘 v2）。注入后 shanhai.usage.* 4 条 channel 路由可用
  private readonly usage: UsageRepositoryHandle | undefined;
  // §19 M5-18 / ADR-0048：可选 globalCostCap（仪表盘 v2 预算条）。注入后 budgetStatus 路由可用
  private readonly globalCostCap: GlobalCostCap | undefined;
  // §19 M5-17 / ADR-0051：可选 trace 句柄（Trace 浏览器）。注入后 shanhai.trace.* 2 条 channel 路由可用
  private readonly traceRepository: TraceRepository | undefined;

  // §19 M4-09 / ADR-0052：可选 skillsLoader（Skills 加载器 UI）。注入后 shanhai.skills.* 3 条 channel 路由可用
  private readonly skillsLoader: import('@shanhai/plugins').SkillsLoaderRuntime | undefined;
  // §19 M4-11 / ADR-0054：可选 slashRegistry（Slash 命令 invoke）。注入后 shanhai.slash.invoke 路由可用
  private readonly slashRegistry: import('@shanhai/plugins').SlashCommandRegistry | undefined;
  // §19 M3-02 v2 / ADR-0060：可选 dataDir（consent.json 落盘）。注入后 shanhai.embedding.consent.* 3 条 channel 路由可用
  private readonly dataDir: string | undefined;
  // §19 M4-04 / ADR-0062：可选 mcpBridge（McpBridge 单例）。注入后 shanhai.mcp.* 8 条 channel 路由可用
  private readonly mcpBridge: import('@shanhai/plugins').McpBridge | undefined;
  private readonly skinRepo: import('@shanhai/storage').SkinRepository | undefined;
  // 当前激活项目目录 + 人工审核闸门
  private readonly getActiveWorkspace: (() => string | null) | undefined;
  private readonly recordWorkspace: ((root: string) => void) | undefined;
  private readonly permissionBroker: import('./permission-broker.ts').PermissionBroker | undefined;

  // §19 M5-08：renderer 端 subscribe 登记；按 sessionId + subscriptionId 索引
  private readonly subsBySession = new Map<SessionId, Map<number, SessionSubscription>>();
  private nextSubscriptionId = 1;

  // P1/P2：会话级待发送队列（运行中继续输入 → 入队，run 结束后自动派发）
  //   P2 起支持落盘（pendingInputRepo），崩溃 / 重启后恢复。
  private readonly inputQueue: SessionInputQueue;
  // 防止同会话 drain 重入（run 完成回调 + 手动发送可能同时触发）
  private readonly drainingSessions = new Set<SessionId>();
  // 每会话一个 run.completed 监听：队列非空期间保证任何收尾路径都能继续消费
  //   （send / resume / ask_user 超时 / interrupt 都由这里兜底）
  private readonly queueWatchers = new Map<SessionId, () => void>();
  // §queue-retry：队列兜底轮询。run.completed 事件可能永远不来（派发失败后
  //   没有 active run、或旧版僵尸 run），只靠事件会让队列永久卡死。
  private queueRetryTimer: ReturnType<typeof setInterval> | null = null;
  // P2：该会话有「已插话但尚未结算」的 run —— 监听要保留到 run 收尾回收为止
  private readonly steerPending = new Set<SessionId>();
  // §remote-sync：会话创建后的旁路通知（不改变 session.create 语义）
  private readonly onSessionCreated?: RouterOptions['onSessionCreated'];

  constructor(opts: RouterOptions) {
    if (!opts.sink) {
      // 默认 sink：转发到 console（仅 dev 模式；生产应注入 webContents.send）
      // 默认用空 sink；RouterEventEnvelope 同 IpcEventEnvelope。
      opts.sink = {
        isConsumerHealthy: () => true,
        pendingDeltaCount: () => 0,
        send: (_env: IpcEventEnvelope) => {},
      };
    }
    this.sink = opts.sink;
    this.runtime = opts.runtime;
    this.onSessionCreated = opts.onSessionCreated;
    // P2：把 pendingInputRepo 作为落盘适配器注入队列；构造时自动做一次恢复。
    this.inputQueue = new SessionInputQueue(
      opts.pendingInputRepo ? { store: opts.pendingInputRepo } : {},
    );
    this.pool = opts.pool;
    this.scheduleService = opts.scheduleService;
    this.guard = opts.guard;
    this.history = opts.history;
    // §branch
    this.sessionBranch = opts.sessionBranch;
    this.usage = opts.usage;
    this.globalCostCap = opts.globalCostCap;
    // §human-input §cross-restart-recovery
    this.humanInput = opts.humanInput;
    // §19 M5-17 / ADR-0051
    this.traceRepository = opts.traceRepository;
    // §19 M4-09 / ADR-0052
    this.skillsLoader = opts.skillsLoader;
    // §19 M4-11 / ADR-0054
    this.slashRegistry = opts.slashRegistry;
    // §19 M3-02 v2 / ADR-0060
    this.dataDir = opts.dataDir;
    // §19 M4-04 / ADR-0062
    this.mcpBridge = opts.mcpBridge;
    this.skinRepo = opts.skinRepo;
    this.getActiveWorkspace = opts.getActiveWorkspace;
    this.recordWorkspace = opts.recordWorkspace;
    this.permissionBroker = opts.permissionBroker;
    this.textBatchMs = opts.textBatchMs ?? TEXT_BATCH_MS_DEFAULT;
    this.progressBatchMs = opts.progressBatchMs ?? PROGRESS_BATCH_MS_DEFAULT;
    this.budgetMinIntervalMs = opts.budgetMinIntervalMs ?? BUDGET_MIN_INTERVAL_MS_DEFAULT;
    this.budgetSignificantDelta = opts.budgetSignificantDelta ?? BUDGET_SIGNIFICANT_DELTA_DEFAULT;
    this.partialOutputMaxBytes = opts.partialOutputMaxBytes ?? PARTIAL_OUTPUT_MAX_BYTES_DEFAULT;
  }

  /**
   * §B.1 阶段：把 handle 的返回值包成完整 IpcResponseEnvelope（含 channel /
   *   requestId / at / ok / result / error），供 ipcMain.handle 直接转发。
   *   失败 / 抛错路径也包成 { ok: false, error }，preload 端 invoke 永远解析为 envelope。
   *
   * 注意：handle 内部仍按"params 形态"调 case，requestId 仅用于 envelope 转发。
   */
  async handleEnvelope(env: IpcRequestEnvelope): Promise<IpcResponseEnvelope> {
    const at = new Date().toISOString();
    try {
      const inner = await this.handle(env.channel, env as unknown);
      if (inner && typeof inner === 'object' && 'ok' in (inner as Record<string, unknown>)) {
        const r = inner as { ok: boolean; result?: unknown; error?: unknown };
        if (r.ok) {
          return { channel: env.channel, requestId: env.requestId, ok: true, result: r.result, at };
        }
        return {
          channel: env.channel,
          requestId: env.requestId,
          ok: false,
          error: r.error as IpcResponseEnvelope['error'],
          at,
        } as IpcResponseEnvelope;
      }
      return { channel: env.channel, requestId: env.requestId, ok: true, result: inner, at };
    } catch (e) {
      const err = e as { code?: string; message?: string };
      const resp: IpcResponseEnvelope = {
        channel: env.channel,
        requestId: env.requestId,
        ok: false,
        error: {
          code: err.code ?? 'E_INTERNAL',
          userMessage: err.message ?? String(e),
          retryable: false,
        },
        at,
      };
      return resp;
    }
  }

  /**
   * §B.5 阶段：把 IpcRouter 装配到 ipcMain（用于替代 main.ts 当前
   *   `webContents.on('ipc-message')` 草稿）。
   *   * 遍历所有 IPC_WHITELIST channel → ipcMain.handle
   *   * preload 端 ipcRenderer.invoke(channel, envelope) 直接拿 envelope
   *   * 不再依赖 webContents.on('ipc-message') 的 reply 机制
   */
  attachToIpcMain(ipcMain: {
    handle(
      channel: string,
      listener: (event: unknown, payload: unknown) => Promise<unknown> | unknown,
    ): void;
  }): void {
    // §19 M5-08 v2 + v1.83+ 阶段 D：遍历白名单给每个 channel 挂统一 envelope 转发 handler。
    //   但 IPC_ROUTER_SKIPLIST 里的 channel 不走 envelope（例：自定义标题栏的窗口控制是
    //   BrowserWindow 直调），由 caller 单独 ipcMain.handle —— 跳过避免重复注册报错。
    const skip = new Set<string>(IPC_ROUTER_SKIPLIST);
    for (const channel of IPC_WHITELIST) {
      if (skip.has(channel)) continue;
      ipcMain.handle(channel, async (_event, payload) =>
        this.handleEnvelope(payload as IpcRequestEnvelope),
      );
    }
  }

  /**
   * §19 M5-08 / ADR-0042 Step 1：channel 路由分发。
   *   老装配（仅传 runtime）走 empty-fallback；Step 1 装配在 main.ts 注入 pool 后
   *   本分发表自动接管多 session 入口。
   *   失败统一走 { ok: false, error: { code, userMessage, retryable } } 形态
   *   （§17.2 / ADR-0031 的退出码表外渲染层契约）。
   *   各 case 拆为私有方法以让本 dispatch complexity ≤ 15。
   */
  async handle(channel: string, envelope: unknown): Promise<unknown> {
    // §19 M5-08：session.* / pool.* / subscribe / unsubscribe → 需 pool
    // §19 M5-16：permission.rules.* → 需 guard（不需 pool）
    // §19 M5-09 / ADR-0046：session.history.list/search + session.tags.set + session.archive +
    //   session.export → 需 history（不需 pool；读 / 写 session_meta 不影响并发）
    const needPool =
      // §10.6 v2：定时任务 channel 只访问 schedule 服务（不需 pool）
      channel !== 'shanhai.schedule.list' &&
      channel !== 'shanhai.schedule.create' &&
      channel !== 'shanhai.schedule.update' &&
      channel !== 'shanhai.schedule.delete' &&
      channel !== 'shanhai.schedule.pause' &&
      channel !== 'shanhai.schedule.resume' &&
      channel !== 'shanhai.schedule.trigger' &&
      channel !== 'shanhai.schedule.history' &&
      channel !== 'shanhai.permission.rules.list' &&
      channel !== 'shanhai.permission.rules.add' &&
      channel !== 'shanhai.permission.rules.remove' &&
      channel !== 'shanhai.permission.rules.setEnabled' &&
      channel !== 'shanhai.permission.rules.preview' &&
      channel !== 'shanhai.session.history.list' &&
      channel !== 'shanhai.session.history.search' &&
      // §P2-C — history.load 与 history.list 同源（不修改并发状态；不需 pool）
      channel !== 'shanhai.session.history.load' &&
      // §P2-D — session.delete 与 history.load 同源（不需 pool）
      channel !== 'shanhai.session.delete' &&
      // P1 — 排队输入的查询 / 取消（只操作内存队列，不需 pool）
      channel !== 'shanhai.session.pending.list' &&
      channel !== 'shanhai.session.pending.cancel' &&
      channel !== 'shanhai.session.tags.set' &&
      channel !== 'shanhai.session.archive' &&
      channel !== 'shanhai.session.export' &&
      // §19 M5-18：仪表盘 v2（usage.* + usage.budgetStatus）→ 需 usage / globalCostCap，不需 pool
      channel !== 'shanhai.usage.byRole' &&
      channel !== 'shanhai.usage.byModel' &&
      channel !== 'shanhai.usage.cacheHitSeries' &&
      channel !== 'shanhai.usage.budgetStatus' &&
      // §C-rightpane-session-agg：右栏「本会话」聚合（session 级真值）→ 需 usage，不需 pool
      channel !== 'shanhai.usage.sessionAggregate' &&
      channel !== 'shanhai.usage.sessionCacheHit' &&
      // §Cache-diag / P1：逐次请求的缓存命中明细 → 需 usage，不需 pool
      channel !== 'shanhai.usage.sessionCacheHitRequests' &&
      // §19 M5-17：trace 浏览器（trace.*）→ 需 traceRepository，不需 pool
      channel !== 'shanhai.trace.query' &&
      channel !== 'shanhai.trace.get' &&
      // §19 M4-09 / ADR-0052：skills 加载器（skills.*）→ 需 skillsLoader，不需 pool
      channel !== 'shanhai.skills.catalog' &&
      channel !== 'shanhai.skills.activate' &&
      channel !== 'shanhai.skills.deactivate' &&
      channel !== 'shanhai.skills.reload' &&
      channel !== 'shanhai.skills.disable' &&
      channel !== 'shanhai.skills.enable' &&
      // §19 M4-11 / ADR-0054：Slash 命令路由（不需 pool）
      channel !== 'shanhai.slash.invoke' &&
      // §19 M3-01 / ADR-0056：channel 状态查询（直接读 runtime.channelStatus，不需 pool）
      channel !== 'shanhai.capabilities.status' &&
      // §19 M3-02 v2 / ADR-0060：embedding consent 3 channel（直接读 dataDir/consent.json，不需 pool）
      channel !== 'shanhai.embedding.consent.check' &&
      channel !== 'shanhai.embedding.consent.grant' &&
      channel !== 'shanhai.embedding.consent.revoke' &&
      // §19 M4-04 / ADR-0062：MCP 管理 UI 8 channel（直接读 dataDir/mcp.json + mcpBridge 单例，不需 pool）
      channel !== 'shanhai.mcp.list' &&
      channel !== 'shanhai.mcp.get' &&
      channel !== 'shanhai.mcp.add' &&
      channel !== 'shanhai.mcp.update' &&
      channel !== 'shanhai.mcp.remove' &&
      channel !== 'shanhai.mcp.setEnabled' &&
      channel !== 'shanhai.mcp.reconnect' &&
      channel !== 'shanhai.mcp.tools' &&
      // Wave 3c / ADR-0092：浏览器预览投屏控制（转发 MCP browser_preview 工具，不需 pool）
      channel !== 'shanhai.browser.preview' &&
      // ADR-0094：终端镜像控制（直调 runtime.terminals 服务，不需 pool —— 面板随时可查）
      channel !== 'shanhai.terminal.control' &&
      // §C+.7 — 标题生成：纯计算（截断 / 后续接 LLM），不持有 session 锁，不需 pool
      channel !== 'shanhai.session.title.generate' &&
      // P2-9 — todo 快照：直接读 working_memory 表，不需 pool
      channel !== 'shanhai.session.todos' &&
      // 人工审核决策：只释放 broker 里挂起的 Promise，不接触 runtime
      channel !== 'shanhai.permission.decide' &&
      // 回退点：列表 / 预检 / 回退由 TurnCheckpointService 自行加锁，
      //   不依赖 pool 持有（否则用户切到其它会话后无法回退本会话）
      channel !== 'shanhai.checkpoint.list' &&
      channel !== 'shanhai.checkpoint.plan' &&
      channel !== 'shanhai.checkpoint.rollback' &&
      // 皮肤系统：直接读 SkinRepository，不需 pool
      channel !== 'shanhai.skin.list' &&
      channel !== 'shanhai.skin.get' &&
      channel !== 'shanhai.skin.save' &&
      channel !== 'shanhai.skin.delete' &&
      channel !== 'shanhai.skin.setDefault' &&
      channel !== 'shanhai.skin.setActive' &&
      channel !== 'shanhai.skin.reset';
    if (needPool && !this.pool) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', `router: no pool bound (channel=${channel})`, false),
      };
    }
    const envObj = (envelope && typeof envelope === 'object' ? envelope : {}) as {
      params?: unknown;
    };
    const params = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: string;
      runId?: string;
      text?: string;
      subscriptionId?: number;
      // §Bug-fix：renderer 把已有 user/assistant turn 按时间交错合并后传入；
      //   normalizeHistoryTurns 进一步白名单收敛。
      history?: unknown;
      /** P1：'auto' | 'queue'（缺省 auto） */
      mode?: string;
      /** P1：取消排队条目时使用 */
      pendingId?: string;
      /** §M4-18-a：输入框图片附件（base64） */
      attachments?: unknown;
    };
    const sessionId = params.sessionId as SessionId | undefined;

    switch (channel) {
      case 'shanhai.pool.status':
        return this.handlePoolStatus();
      case 'shanhai.session.open':
        return this.handleSessionOpen(sessionId);
      case 'shanhai.session.close':
        return this.handleSessionClose(sessionId);
      case 'shanhai.session.send':
        return this.handleSessionSend(
          sessionId,
          params.text,
          params.history,
          params.mode === 'queue' ? 'queue' : params.mode === 'steer' ? 'steer' : 'auto',
          params.attachments,
        );
      // P1：运行中输入队列（列出 / 取消）
      case 'shanhai.session.pending.list':
        return this.handlePendingInputList(sessionId);
      case 'shanhai.session.pending.cancel':
        return this.handlePendingInputCancel(sessionId, params.pendingId);
      // 会话级目录绑定：每条会话独立绑定项目目录（多项目并行）
      case 'shanhai.session.setWorkspace':
        return this.handleSessionSetWorkspace(envObj);
      case 'shanhai.session.interrupt':
        return this.handleSessionInterrupt(sessionId, params.runId);
      case 'shanhai.session.subscribe':
        return this.handleSessionSubscribe(sessionId);
      case 'shanhai.session.unsubscribe':
        return this.handleSessionUnsubscribe(sessionId, params.subscriptionId);
      // P2-9：todo.updated 只在写入时下发；恢复会话时按需拉一次快照
      case 'shanhai.session.todos':
        return this.handleSessionTodos(sessionId);
      // §10.6 v2：多规则定时任务 8 channel
      case 'shanhai.schedule.list':
        return this.handleScheduleList(envObj);
      case 'shanhai.schedule.create':
        return this.handleScheduleCreate(envObj);
      case 'shanhai.schedule.update':
        return this.handleScheduleUpdate(envObj);
      case 'shanhai.schedule.delete':
        return this.handleScheduleDelete((params as Partial<ScheduleIdParams>).id);
      case 'shanhai.schedule.pause':
        return this.handleSchedulePause((params as Partial<ScheduleIdParams>).id);
      case 'shanhai.schedule.resume':
        return this.handleScheduleResume((params as Partial<ScheduleIdParams>).id);
      case 'shanhai.schedule.trigger':
        return this.handleScheduleTrigger((params as Partial<ScheduleIdParams>).id);
      case 'shanhai.schedule.history':
        return this.handleScheduleHistory(envObj);
      // §19 M5-16 / ADR-0045：权限规则管理 3 channel
      case 'shanhai.permission.rules.list':
        return this.handlePermissionRulesList(envObj);
      case 'shanhai.permission.rules.add':
        return this.handlePermissionRulesAdd(envObj);
      case 'shanhai.permission.rules.remove':
        return this.handlePermissionRulesRemove((params as { id?: string }).id);
      case 'shanhai.permission.rules.setEnabled':
        return this.handlePermissionRulesSetEnabled(envObj);
      case 'shanhai.permission.rules.preview':
        return this.handlePermissionRulesPreview(envObj);
      case 'shanhai.permission.history.list':
        return this.handlePermissionHistoryList(envObj);
      // §19 M5-09 / ADR-0046：会话历史管理 5 channel
      case 'shanhai.session.history.list':
        return this.handleSessionHistoryList(envObj);
      case 'shanhai.session.history.search':
        return this.handleSessionHistorySearch(envObj);
      // §P2-C — 重启恢复 / 切到历史 session 时的按需加载：拉 events + meta
      case 'shanhai.session.history.load':
        return this.handleSessionHistoryLoad(envObj);
      // §Run-process — 展开「运行过程」折叠块时懒加载该 run 的明细
      case 'shanhai.session.run.process':
        return this.handleSessionRunProcess(envObj);
      // §human-input §cross-restart-recovery — 写「用户选项」message。
      //   kernel resumeHuman 提交答案成功后调本通道。
      case 'shanhai.session.history.appendUserChoice':
        return this.handleSessionHistoryAppendUserChoice(envObj);
      // 一轮输入的回退点：列表 / 预检 / 执行（文件 + 提示词）
      case 'shanhai.checkpoint.list':
        return this.handleCheckpointList(envObj);
      case 'shanhai.checkpoint.plan':
        return this.handleCheckpointPlan(envObj);
      case 'shanhai.checkpoint.rollback':
        return this.handleCheckpointRollback(envObj);
      // §P2-D — 删除（单条 / 批量 / 全清）
      case 'shanhai.session.delete':
        return this.handleSessionDelete(envObj);
      // §branch — 会话分支（把「截至某个 run 结论」的上下文复刻到新会话）
      case 'shanhai.session.branch':
        return this.handleSessionBranch(envObj);
      case 'shanhai.session.tags.set':
        return this.handleSessionTagsSet(envObj);
      case 'shanhai.session.archive':
        return this.handleSessionArchive(envObj);
      case 'shanhai.session.export':
        return this.handleSessionExport(envObj);
      // §19 M5-18 / ADR-0048：仪表盘 v2 4 channel
      case 'shanhai.usage.byRole':
        return this.handleUsageByRole(envObj);
      case 'shanhai.usage.byModel':
        return this.handleUsageByModel(envObj);
      case 'shanhai.usage.cacheHitSeries':
        return this.handleUsageCacheHitSeries(envObj);
      case 'shanhai.usage.budgetStatus':
        return this.handleUsageBudgetStatus();
      // §C-rightpane-session-agg：右栏「本会话」聚合
      case 'shanhai.usage.sessionAggregate':
        return this.handleUsageSessionAggregate(envObj);
      case 'shanhai.usage.sessionCacheHit':
        return this.handleUsageSessionCacheHit(envObj);
      // §Cache-diag / P1：逐次 LLM 请求的缓存命中明细（定位断链发生在哪一轮）
      case 'shanhai.usage.sessionCacheHitRequests':
        return this.handleUsageSessionCacheHitRequests(envObj);
      // §19 M5-17 / ADR-0051：Trace 浏览器 2 channel
      case 'shanhai.trace.query':
        return this.handleTraceQuery(envObj);
      case 'shanhai.trace.get':
        return this.handleTraceGet(envObj);
      // §19 M4-09 / ADR-0052：Skills 加载器 4 channel
      case 'shanhai.skills.catalog':
        return this.handleSkillsCatalog(envObj);
      case 'shanhai.skills.activate':
        return this.handleSkillsActivate(envObj);
      case 'shanhai.skills.deactivate':
        return this.handleSkillsDeactivate(envObj);
      case 'shanhai.skills.reload':
        return this.handleSkillsReload(envObj);
      case 'shanhai.skills.disable':
        return this.handleSkillsDisable(envObj);
      case 'shanhai.skills.enable':
        return this.handleSkillsEnable(envObj);
      // §19 M4-11 / ADR-0054
      case 'shanhai.slash.invoke':
        return this.handleSlashInvoke(envObj);
      // §19 M3-01 / ADR-0056：channel 状态（embedding / vector / semantic + 降级原因）
      case 'shanhai.capabilities.status':
        return this.handleCapabilitiesStatus();
      // §19 M3-02 v2 / ADR-0060：API embedding 用户同意（check / grant / revoke）
      case 'shanhai.embedding.consent.check':
        return this.handleEmbeddingConsentCheck();
      case 'shanhai.embedding.consent.grant':
        return this.handleEmbeddingConsentGrant(envObj);
      case 'shanhai.embedding.consent.revoke':
        return this.handleEmbeddingConsentRevoke();
      // §19 M4-04 / ADR-0062：MCP 管理 UI（list / get / add / update / remove / setEnabled / reconnect / tools）
      case 'shanhai.mcp.list':
        return this.handleMcpList();
      case 'shanhai.mcp.get':
        return this.handleMcpGet((params as { serverId?: string }).serverId);
      case 'shanhai.mcp.add':
        return this.handleMcpAdd(envObj);
      case 'shanhai.mcp.update':
        return this.handleMcpUpdate((params as { serverId?: string }).serverId, envObj);
      case 'shanhai.mcp.remove':
        return this.handleMcpRemove((params as { serverId?: string }).serverId);
      case 'shanhai.mcp.setEnabled':
        return this.handleMcpSetEnabled(
          (params as { serverId?: string; enabled?: boolean }).serverId,
          (params as { serverId?: string; enabled?: boolean }).enabled,
        );
      case 'shanhai.mcp.reconnect':
        return this.handleMcpReconnect((params as { serverId?: string }).serverId);
      case 'shanhai.mcp.tools':
        return this.handleMcpTools((params as { serverId?: string }).serverId);
      // Wave 3c / ADR-0092：浏览器预览投屏控制（窄通道 → browser server 的 browser_preview 工具）
      case 'shanhai.browser.preview':
        return this.handleBrowserPreview(envObj);
      // ADR-0094：终端镜像控制（窄通道 → runtime.terminals 服务：list/attach/detach/input/resize/kill/snapshot）
      case 'shanhai.terminal.control':
        return this.handleTerminalControl(envObj);
      // §B.6 阶段：补齐白名单中尚未实现的 6 个 case（返回 E_NOT_READY）
      //   后续 §B 后续 PR 把这些 case 接到真实 runtime handler。
      case 'shanhai.session.create':
        return this.handleSessionCreate(envelope);
      // §C+.7 — 标题生成
      case 'shanhai.session.title.generate':
        return this.handleSessionTitleGenerate(envelope);
      case 'shanhai.session.list':
      case 'shanhai.question.answer':
        return this.handleQuestionAnswer(envObj);
      // 人工审核：renderer 对 permission.requested 事件回传决策
      case 'shanhai.permission.decide':
        return this.handlePermissionDecide(envObj);
      // §human-input §Bug4：UI 端 ask_user 卡片点「取消」时调本通道。
      //   替代 `shanhai.session.interrupt` —— 不 abort 整个 run，只清挂起。
      case 'shanhai.question.cancel':
        return this.handleQuestionCancel(envObj);
      // §human-input §cross-restart-recovery：renderer 启动 / 切 session 时调
      //   本通道拉所有仍挂起的 ask_user（desktop 重启后立即弹卡）。
      case 'shanhai.humanInput.listPending':
        return this.handleHumanInputListPending(envObj);
      // ─── 皮肤系统 ───
      case 'shanhai.skin.list':
        return this.handleSkinList();
      case 'shanhai.skin.get':
        return this.handleSkinGet(envObj);
      case 'shanhai.skin.save':
        return this.handleSkinSave(envObj);
      case 'shanhai.skin.delete':
        return this.handleSkinDelete(envObj);
      case 'shanhai.skin.setDefault':
        return this.handleSkinSetDefault(envObj);
      case 'shanhai.skin.setActive':
        return this.handleSkinSetActive(envObj);
      case 'shanhai.skin.reset':
        return this.handleSkinReset();
      case 'shanhai.config.get':
      case 'shanhai.config.set':
      case 'shanhai.memory.list':
      case 'shanhai.memory.update':
      case 'shanhai.artifact.read':
      case 'shanhai.tool.invoke':
        return {
          ok: false,
          error: makeError(
            'E_NOT_IMPLEMENTED',
            `channel not yet wired: ${channel}（§B 后续 PR）`,
            false,
          ),
        };
      default:
        return {
          ok: false,
          error: makeError('E_UNKNOWN_CHANNEL', `unknown channel: ${channel}`, false),
        };
    }
  }

  private handlePoolStatus(): unknown {
    const s = this.pool?.status();
    if (!s) return { ok: false, error: makeError('E_NOT_READY', 'pool not bound', false) };
    return {
      ok: true,
      result: {
        poolMax: s.poolMax,
        active: s.active,
        attached: s.attached,
        orphans: s.orphans,
      } satisfies PoolStatusResult,
    };
  }

  private handleSessionOpen(sessionId: SessionId | undefined): unknown {
    if (!sessionId) return notFoundSessionError('session.open');
    try {
      const h = this.pool?.acquire(sessionId);
      // P2：打开会话时把（可能是重启恢复的）排队消息推给 renderer
      this.emitPendingInputsIfAny(sessionId);
      return h
        ? { ok: true, result: { acquiredAt: h.acquiredAt, ownerPid: h.ownerPid } }
        : { ok: false, error: makeError('E_NOT_READY', 'pool not bound', false) };
    } catch (e) {
      return lockError(e, 'session.open');
    }
  }

  private handleSessionClose(sessionId: SessionId | undefined): unknown {
    if (!sessionId) return notFoundSessionError('session.close');
    // P1：关闭会话即丢弃未派发的排队消息
    if (this.inputQueue.clear(sessionId) > 0) this.emitPendingInputs(sessionId);
    this.releaseQueueWatcherIfIdle(sessionId);
    const released = this.pool?.release(sessionId) ?? false;
    return { ok: true, result: { released } };
  }

  /**
   * §C+.7 — 标题生成入口
   *
   * 流程：
   *   1. 校验 params（sessionId / messages）。
   *   2. 取首条 user 文本 → 截断到 `maxOutputChars` 字符 → 作为标题 stub。
   *
   * §C+.7 PR 把合约 + 截断逻辑 + router 入口铺好；真接 LLM（modelRouter +
   * provider）由 §C+.8 后续 PR 替换函数体即可，不动契约层。
   */
  /**
   * §P2-D — title 一生成就把 session 行写回（setTitle 在 storage 上；同 store）。
   *   这是 sidebar 重启后能拿到真 title 的关键；之前 handleSessionTitleGenerate
   *   只计算不落库，导致 sessions.title 字段一直是空串。
   */
  private persistTitleToSession(sid: SessionId, title: string): void {
    try {
      const repo = (
        this.runtime as unknown as {
          sessionRepo?: { setTitle?: (id: SessionId, t: string) => void };
        }
      ).sessionRepo;
      if (repo?.setTitle) repo.setTitle(sid, title);
    } catch {
      // §0.1 hard rule 10：静默；title 不持久化不影响 IPC 主流程
    }
  }

  private handleSessionTitleGenerate(envelope: unknown): unknown {
    const envObj = (envelope && typeof envelope === 'object' ? envelope : {}) as {
      params?: { sessionId?: unknown; messages?: unknown; maxOutputChars?: unknown };
    };
    const params = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
      messages?: Array<{ role?: unknown; text?: unknown }>;
      maxOutputChars?: unknown;
    };
    if (typeof params.sessionId !== 'string' || params.sessionId.length === 0) {
      return {
        ok: false,
        error: makeError('E_INVALID_PARAMS', 'session.title.generate: sessionId 必填', false),
      };
    }
    if (!Array.isArray(params.messages) || params.messages.length === 0) {
      return {
        ok: false,
        error: makeError('E_INVALID_PARAMS', 'session.title.generate: messages 至少 1 条', false),
      };
    }
    const maxChars = (() => {
      if (typeof params.maxOutputChars === 'number' && params.maxOutputChars > 0) {
        return Math.floor(params.maxOutputChars);
      }
      const cfg = (this as unknown as { config?: { title?: { maxOutputChars?: number } } }).config;
      return cfg?.title?.maxOutputChars ?? 32;
    })();
    const firstUser = params.messages.find((m) => m.role === 'user');
    const raw = firstUser?.text && typeof firstUser.text === 'string' ? firstUser.text : '';
    const title = truncateForTitle(raw, maxChars);
    if (!title) {
      return {
        ok: false,
        error: makeError(
          'E_NOT_READY',
          'session.title.generate: 没有可用 user 文本（§C+.8 后续 PR 接真 LLM）',
          false,
        ),
      };
    }
    // §P2-D 修补：title 一生成就写回 sessions 表（同 store），list 时拿得到。
    //   之前只计算没回写 → sidebar 重启后 list 拿到的 title 字段是空串 → 显示「新会话」。
    this.persistTitleToSession(params.sessionId as SessionId, title);
    // §C+.7 决策：title 模型 vs chat-fallback 当前都返 null（真 LLM 在 §C+.8 接）。
    const modelUsed: {
      providerId: string;
      modelId: string;
      source: 'title' | 'chat-fallback';
    } | null = null;
    return {
      ok: true,
      result: { title, modelUsed },
    };
  }

  /**
   * v1.83 修复 §13 — shanhai.session.create 之前一直走 E_NOT_IMPLEMENTED 兜底；
   *   renderer 拿不到真 sid 就退化到 dev mock，且 session.send 时 sessions 表里也没行
   *   → orchestrator FK 挂。这里把 create 真接到 sessionRepo.create，预生成 title /
   *   projectKey / profileId / budget，并把 sid 返给 renderer。
   *   后续 §B 后续 PR 可以再补 workspace 选择 / 多 profile。
   */
  private handleSessionCreate(envelope: unknown): unknown {
    const envObj = (envelope && typeof envelope === 'object' ? envelope : {}) as {
      params?: {
        title?: unknown;
        workspaceRoot?: unknown;
        profileId?: unknown;
        // §19 M5+ / v1.92+ Models-rescue：新建会话时直接绑模型（不传 → null）
        modelId?: unknown;
      };
    };
    const params = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      title?: unknown;
      workspaceRoot?: unknown;
      profileId?: unknown;
      modelId?: unknown;
    };
    const repo = (
      this.runtime as unknown as {
        sessionRepo?: {
          create?: (input: {
            id: SessionId;
            workspaceRoot: string;
            projectKey: string;
            profileId: string;
            budget: unknown;
            title?: string;
            // §19 M5+ / v1.92+ Models-rescue：activeModelId 可选
            activeModelId?: string | null;
          }) => unknown;
        };
      }
    )?.sessionRepo;
    if (!repo || typeof repo.create !== 'function') {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'sessionRepo not bound', false),
      };
    }
    try {
      const sid =
        `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` as SessionId;
      const rawRoot =
        typeof params.workspaceRoot === 'string' && params.workspaceRoot.length > 0
          ? params.workspaceRoot
          : (this.getActiveWorkspace?.() ?? this.dataDir ?? process.cwd());
      // 归一化后落库 / 派生 projectKey：同一目录的会话共享记忆 / 索引命名空间
      const wsRoot = canonicalizeWorkspaceRoot(rawRoot);
      const projectKey = deriveProjectKeyId(wsRoot);
      const profileId =
        typeof params.profileId === 'string' && params.profileId.length > 0
          ? params.profileId
          : 'dev';
      const title =
        typeof params.title === 'string' && params.title.length > 0 ? params.title : '新会话';
      const budget = {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        cachedTokens: 0,
      };
      // §19 M5+ / v1.92+ Models-rescue：modelId 可空（走 catalog.activeModelId 兜底）
      const activeModelId =
        typeof params.modelId === 'string' && params.modelId.length > 0 ? params.modelId : null;
      const created = repo.create({
        id: sid,
        workspaceRoot: wsRoot,
        projectKey,
        profileId,
        budget,
        title,
        activeModelId,
      });
      // 登记到「最近使用项目」，让顶栏 / 其它会话可直接复用该目录
      this.recordWorkspace?.(wsRoot);
      // §remote-sync：旁路通知（失败不影响会话创建）
      try {
        this.onSessionCreated?.({ sessionId: sid, workspaceRoot: wsRoot, title });
      } catch {
        // 通知失败不影响桌面主链路
      }
      return { ok: true, result: { sessionId: sid, session: created ?? null } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_NOT_READY',
          `session.create 抛错：${(e as Error).message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  /**
   * 会话级目录绑定（多项目并行）。
   *   - 每条会话各自持有 workspaceRoot；工具 cwd / Guard 越界判定 / projectKey
   *     都跟着会话走，因此可以同时开「A 项目会话」和「B 项目会话」。
   *   - 运行中 / 已归档的会话不允许改绑（改动会让正在执行的 run 边界漂移）。
   *   - 校验走 WorkspaceBinder.bind：目录必须真实存在且不是磁盘根。
   */
  private handleSessionSetWorkspace(envelope: unknown): unknown {
    const envObj = (envelope && typeof envelope === 'object' ? envelope : {}) as {
      params?: { sessionId?: unknown; root?: unknown };
    };
    const p = envObj.params ?? {};
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.setWorkspace: sessionId required', false),
      };
    }
    if (typeof p.root !== 'string' || p.root.trim().length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.setWorkspace: root required', false),
      };
    }
    const sessionId = p.sessionId as SessionId;
    const repo = (
      this.runtime as unknown as {
        sessionRepo?: {
          getById?: (id: SessionId) => {
            id: SessionId;
            status: string;
            workspaceRoot?: string;
          } | null;
          setWorkspaceRoot?: (id: SessionId, root: string, projectKey: string) => unknown;
        };
      }
    )?.sessionRepo;
    if (!repo || typeof repo.getById !== 'function') {
      return { ok: false, error: makeError('E_NOT_READY', 'sessionRepo not bound', false) };
    }
    const session = repo.getById(sessionId);
    if (!session) return notFoundSessionError('session.setWorkspace');
    if (session.status === 'running') {
      return {
        ok: false,
        error: makeError('E_CONFLICT', '会话正在运行，请等待本轮结束后再切换项目目录', true),
      };
    }
    if (session.status === 'archived') {
      return {
        ok: false,
        error: makeError('E_CONFLICT', '已归档会话不能切换项目目录，请先取消归档', false),
      };
    }
    if (typeof repo.setWorkspaceRoot !== 'function') {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'sessionRepo.setWorkspaceRoot not bound', false),
      };
    }
    try {
      const binder = WorkspaceBinder.bind({ root: p.root });
      const projectKey = deriveProjectKeyId(binder.root);
      repo.setWorkspaceRoot(sessionId, binder.root, projectKey);
      // 登记到「最近使用项目」，下次新建会话可直接复用
      this.recordWorkspace?.(binder.root);
      return {
        ok: true,
        result: { sessionId, workspaceRoot: binder.root, projectKey },
      };
    } catch (e) {
      const msg =
        e instanceof WorkspaceBindingError
          ? e.message
          : `session.setWorkspace 抛错：${(e as Error)?.message ?? String(e)}`;
      return { ok: false, error: makeError('E_BAD_REQUEST', msg, false) };
    }
  }

  /**
   * §P2-D — 删会话（单条 / 批量 / 全清）。
   *   - 必传 sessionIds 或 deleteAll 之一
   *   - deleteAll + includeArchived=false → 清空非 archived
   *   - deleteAll + includeArchived=true → 一锅端（强清空）
   *   - 走 SessionHistoryService.deleteSessions 事务
   */
  private async handleSessionDelete(envObj: { params?: unknown }): Promise<unknown> {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionIds?: unknown;
      deleteAll?: unknown;
      includeArchived?: unknown;
    };
    const ids = Array.isArray(p.sessionIds)
      ? p.sessionIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : undefined;
    const deleteAll = p.deleteAll === true;
    const includeArchived = p.includeArchived === true;
    if (!deleteAll && (!ids || ids.length === 0)) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'session.delete: sessionIds or deleteAll required',
          false,
        ),
      };
    }
    try {
      // 会话删除 → 级联清理该会话的回退点（行 + 影子仓库 ref）。
      //   * deleteAll 时先列出待删会话（删除后拿不到 id）
      //   * 清理失败不阻塞会话删除（§0.1 硬规则 10），仅记日志
      const checkpointSvc = this.checkpointService();
      if (checkpointSvc) {
        const purgeIds = deleteAll
          ? (() => {
              try {
                return this.runtime.sessionRepo
                  .list(1000)
                  .filter((s) => includeArchived || s.status !== 'archived')
                  .map((s) => s.id);
              } catch {
                return [] as SessionId[];
              }
            })()
          : ((ids ?? []) as SessionId[]);
        for (const sid of purgeIds) {
          try {
            await checkpointSvc.purgeSession(sid);
          } catch (err) {
            // eslint-disable-next-line no-console
            console.warn(`[ipc] purgeSession failed for ${sid}:`, err);
          }
        }
      }
      const deletedCount = this.history.deleteSessions({
        ...(ids ? { ids: ids as SessionId[] } : {}),
        deleteAll,
        includeArchived,
      });
      // 规则级联清理：session / run 规则绑定的是已删除的会话，必须一并移除，
      //   否则规则列表出现孤儿条目（且会话 id 复用时可能误放行）。
      try {
        if (deleteAll) this.runtime.guard.removeSessionRules();
        else this.runtime.guard.removeRulesForSessions(ids ?? []);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[ipc] cleanup permission rules after session.delete failed:', err);
      }
      // P1：被删会话的排队消息一并丢弃（否则 run 结束后还会往已删会话里发）
      const clearedIds = deleteAll ? this.inputQueue.clearAll() : ((ids ?? []) as SessionId[]);
      for (const sid of clearedIds) {
        if (deleteAll || this.inputQueue.clear(sid) > 0) this.emitPendingInputs(sid);
        this.releaseQueueWatcherIfIdle(sid);
      }
      return {
        ok: true,
        result: { deletedCount },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `session.delete failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  /**
   * §branch — 会话分支：把源会话「截至 runId 这个 run 结论」的上下文完整复刻到新会话。
   *
   *   参数：{ sourceSessionId, runId }
   *   返回：{ sessionId, title, parentSessionId, copiedEvents }
   *
   *   错误语义：
   *     - sessionBranch 未注入 → E_NOT_READY（向后兼容：旧装配不返崩）
   *     - 缺 sourceSessionId / runId → E_BAD_REQUEST
   *     - 源会话不存在 / run 未结束 → E_BAD_REQUEST（显式失败，不静默产出空会话）
   */
  private handleSessionBranch(envObj: { params?: unknown }): unknown {
    if (!this.sessionBranch) {
      return { ok: false, error: makeError('E_NOT_READY', 'sessionBranch not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sourceSessionId?: unknown;
      runId?: unknown;
    };
    const sourceSessionId =
      typeof p.sourceSessionId === 'string' && p.sourceSessionId.length > 0
        ? (p.sourceSessionId as SessionId)
        : null;
    const runId = typeof p.runId === 'string' && p.runId.length > 0 ? p.runId : null;
    if (!sourceSessionId || !runId) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'session.branch: sourceSessionId and runId required',
          false,
        ),
      };
    }
    try {
      const outcome = this.sessionBranch.branch({ sourceSessionId, runId });
      return {
        ok: true,
        result: {
          sessionId: outcome.sessionId,
          title: outcome.title,
          parentSessionId: outcome.parentSessionId,
          copiedEvents: outcome.copiedEvents,
        },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          `session.branch failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  /**
   * P1 — 运行中发送：当前会话已有 active run → 入队；否则直接派发。
   *   mode='queue' 时即使空闲也先入队再立即 drain（走同一通道，语义一致）。
   */
  private async handleSessionSend(
    sessionId: SessionId | undefined,
    text: unknown,
    history: unknown,
    mode: SendMode = 'auto',
    rawAttachments?: unknown,
  ): Promise<unknown> {
    if (!sessionId) return notFoundSessionError('session.send');
    const images = normalizeSendAttachments(rawAttachments);
    const documents = normalizeDocumentAttachments(rawAttachments);
    const hasText = typeof text === 'string' && text.trim().length > 0;
    // 附件（图片 / 文本 / 文件）都算有效消息内容。
    if (!hasText && images.length === 0 && documents.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.send: text required', false),
      };
    }
    const value = typeof text === 'string' ? text.trim() : '';
    const activeRunId = this.activeRunIdOf(sessionId);
    // P2 steer：运行中插话 —— 不打断当前 run，注入下一次 LLM 调用。
    //   没有活跃 run 时退化为普通发送（走下面的排队 / 直接派发）。
    //   2026-11-18：steer 支持图片附件（Ctrl+Enter 附件 / 「让 Agent 看这一屏」）；
    //   文本附件（documents）仍只在空闲时派发 ——PendingInput 不持久化附件。
    if (mode === 'steer' && documents.length === 0 && activeRunId !== null) {
      if (this.steerRun(activeRunId, value, images)) {
        this.steerPending.add(sessionId);
        this.ensureQueueWatcher(sessionId);
        return {
          ok: true,
          result: { runId: activeRunId, messageId: '', steered: true },
        };
      }
      // steer 注入失败（run 恰好收尾）→ 带附件时不走纯文本排队，走下面的拒绝分支
      if (images.length > 0) {
        return {
          ok: false,
          error: makeError(
            'E_BAD_REQUEST',
            'session.send: 插话未生效（任务刚结束），附件不会被排队；请重新发送',
            false,
          ),
        };
      }
    }
    // ask_user 挂起时 run 已经收尾（activeRunId=null），但用户应先回答问题卡。
    //   此时新消息入队，等 resume / cancel / timeout 后再派发。
    const awaitingUser = this.orchestratorStateOf(sessionId) === 'awaiting_user';
    // 排队通道只承载文本（PendingInput 未持久化附件）。仅剩这一种路径会拒绝附件：
    //   运行中普通发送 / queue / ask_user 挂起 —— steer 带图在上面已经单独放行。
    //   带任何附件时显式拒绝，避免用户以为附件已排队、实际被静默丢弃。
    if (
      (images.length > 0 || documents.length > 0) &&
      (mode === 'queue' || activeRunId !== null || awaitingUser)
    ) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          mode === 'queue' || (activeRunId !== null && mode !== 'steer')
            ? 'session.send: 当前会话正在运行，暂不支持排队发送附件；请用 Ctrl+Enter 插话（支持图片），或等本轮结束后再发送'
            : 'session.send: 当前会话正在等待用户回答，暂不支持发送附件；请先回答问题卡',
          false,
        ),
      };
    }
    if (mode === 'queue' || activeRunId !== null || awaitingUser) {
      const pending = this.inputQueue.enqueue(sessionId, value);
      this.ensureQueueWatcher(sessionId);
      this.emitPendingInputs(sessionId);
      if (activeRunId === null && !awaitingUser) {
        // 强制 queue 但当前空闲 → 立刻走排队通道派发
        void this.drainNextPending(sessionId);
      }
      return {
        ok: true,
        result: {
          runId: '' as RunId,
          messageId: '',
          queued: true,
          pending,
          pendingAll: this.inputQueue.list(sessionId),
        },
      };
    }
    // 附件 ingest 在派发前完成：正文落 ArtifactStore，消息文本只保留清单。
    const ingested =
      documents.length > 0 ? await this.ingestDocumentAttachments(sessionId, documents) : [];
    const prompt = buildAttachmentPrompt({ userText: value, attachments: ingested });
    return this.dispatchUserMessage(sessionId, value, history, undefined, images, {
      promptText: prompt.promptText,
      attachments: ingested.map((item) => item.summary),
      ingested,
    });
  }

  /**
   * 逐个 ingest 附件（串行，避免 ArtifactStore 别名/序号并发竞争）。
   * runtime 未暴露 artifacts / dataDir 时降级为 failed 摘要，仍显式告知 UI。
   */
  private async ingestDocumentAttachments(
    sessionId: SessionId,
    documents: SessionSendDocument[],
  ): Promise<IngestedAttachment[]> {
    const artifacts = this.runtime.artifacts;
    const dataDir = this.runtime.dataDir;
    if (!artifacts || !dataDir) {
      return documents.map((doc) => ({
        summary: {
          attachmentId: `unavailable:${doc.kind}`,
          name: doc.name ?? '附件',
          kind: doc.kind === 'text' ? 'text' : 'file',
          mimeType: doc.mimeType ?? 'application/octet-stream',
          bytes: (doc.bytes ?? 0) as AttachmentSummary['bytes'],
          status: 'failed',
          needsDecision: true,
          error: {
            code: 'attachment_ingest_unavailable',
            message: '主进程附件解析服务不可用，请把文件放入工作区后让 agent 用 skill 处理',
          },
        },
      }));
    }
    const out: IngestedAttachment[] = [];
    for (const doc of documents) {
      try {
        out.push(
          await ingestAttachment(
            {
              ...(doc.name ? { name: doc.name } : {}),
              ...(doc.mimeType ? { mimeType: doc.mimeType } : {}),
              ...(doc.bytes !== undefined ? { bytes: doc.bytes } : {}),
              ...(doc.kind === 'text' ? { text: doc.text } : {}),
              ...(doc.kind === 'file' && doc.path ? { path: doc.path } : {}),
              ...(doc.kind === 'file' && doc.data ? { data: doc.data } : {}),
            },
            { sessionId, dataDir, artifacts },
          ),
        );
      } catch (e) {
        out.push({
          summary: {
            attachmentId: `failed:${doc.kind}`,
            name: doc.name ?? '附件',
            kind: doc.kind === 'text' ? 'text' : 'file',
            mimeType: doc.mimeType ?? 'application/octet-stream',
            bytes: (doc.bytes ?? 0) as AttachmentSummary['bytes'],
            status: 'failed',
            needsDecision: true,
            error: { code: 'ingest_failed', message: (e as Error).message },
          },
        });
      }
    }
    return out;
  }

  /** P1：列出该会话排队中的消息。 */
  private handlePendingInputList(sessionId: SessionId | undefined): unknown {
    if (!sessionId) return notFoundSessionError('session.pending.list');
    return {
      ok: true,
      result: { pending: this.inputQueue.list(sessionId) } satisfies PendingInputListResult,
    };
  }

  /** P1：取消一条排队中的消息（只影响未派发的消息）。 */
  private handlePendingInputCancel(
    sessionId: SessionId | undefined,
    pendingId: string | undefined,
  ): unknown {
    if (!sessionId) return notFoundSessionError('session.pending.cancel');
    if (!pendingId) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.pending.cancel: pendingId required', false),
      };
    }
    const cancelled = this.inputQueue.cancel(sessionId, pendingId);
    this.emitPendingInputs(sessionId);
    this.releaseQueueWatcherIfIdle(sessionId);
    return {
      ok: true,
      result: {
        cancelled,
        pending: this.inputQueue.list(sessionId),
      } satisfies PendingInputCancelResult,
    };
  }

  /** 该会话当前 active runId；orchestrator 未提供探测能力时返回 null（旧 runtime 兼容）。 */
  private activeRunIdOf(sessionId: SessionId): RunId | null {
    const orch = this.runtime.orchestrator as unknown as {
      getActiveRunId?: (sid: SessionId) => RunId | null;
    };
    return typeof orch.getActiveRunId === 'function' ? orch.getActiveRunId(sessionId) : null;
  }

  /** P2：向活跃 run 插话；orchestrator 不支持时返回 false（调用方退化到排队）。
   *    2026-11-18：支持携带图片（「让 Agent 看这一屏」/ Ctrl+Enter 附件）。 */
  private steerRun(
    runId: RunId,
    text: string,
    images: readonly IncomingImageAttachment[],
  ): boolean {
    const orch = this.runtime.orchestrator as unknown as {
      steer?: (
        rid: RunId,
        text: string,
        images?: readonly { mimeType: string; data: string; source?: string }[],
      ) => boolean;
    };
    try {
      return typeof orch.steer === 'function'
        ? orch.steer(
            runId,
            text,
            images.map((img) => ({
              mimeType: img.mimeType,
              data: img.data,
              ...(img.source !== undefined ? { source: img.source } : {}),
            })),
          )
        : false;
    } catch {
      return false;
    }
  }

  /**
   * P2：run 收尾时收回「插话了但没来得及生效」的消息，转成该会话的排队消息。
   *   避免用户消息静默丢失。
   *   2026-11-18：带图片的插话无法进 PendingInput（纯文本）——文本照常回收，
   *   并显式标注图片已丢弃（绝不静默丢图）。
   */
  private recoverUndeliveredSteers(sessionId: SessionId, runId: RunId): void {
    const orch = this.runtime.orchestrator as unknown as {
      takeUndeliveredSteers?: (
        rid: RunId,
      ) => Array<{ text: string; images?: Array<{ mimeType: string; data: string }> }>;
    };
    let leftover: Array<{ text: string; images?: Array<{ mimeType: string; data: string }> }> = [];
    try {
      leftover =
        typeof orch.takeUndeliveredSteers === 'function' ? orch.takeUndeliveredSteers(runId) : [];
    } catch {
      leftover = [];
    }
    if (leftover.length === 0) return;
    for (const item of leftover) {
      const hadImages = (item.images?.length ?? 0) > 0;
      this.inputQueue.enqueue(
        sessionId,
        hadImages && item.text.length > 0
          ? `${item.text}\n（注：这条插话在生效前任务已结束，附带的图片没有送达；请重新发送带图消息）`
          : item.text,
      );
    }
    this.emitPendingInputs(sessionId);
  }

  /** 该会话 orchestrator 状态；旧 runtime / 单测 stub 缺失时视为空闲。 */
  private orchestratorStateOf(sessionId: SessionId): string {
    try {
      return this.runtime.orchestrator.getState(sessionId);
    } catch {
      return 'await_input';
    }
  }

  /**
   * 队列非空期间监听该会话的 run.completed。
   *   目的：覆盖所有 run 收尾路径（正常完成 / 中断 / ask_user resume / 超时），
   *   避免「队列卡住等下一条 run 才恢复」。
   */
  private ensureQueueWatcher(sessionId: SessionId): void {
    // 兜底轮询与事件监听同时就位：即使本次 subscribe 失败 / 收尾事件丢失，
    //   队列仍会在下一个 tick 被消费，不会静默卡死。
    this.ensureQueueRetryTicker();
    if (this.queueWatchers.has(sessionId)) return;
    try {
      const off = this.runtime.orchestrator.subscribe(sessionId, (ev) => {
        if (ev.kind !== 'run.completed') return;
        // 让 orchestrator.cleanupRun 先清掉 activeRunBySession，再尝试 drain
        queueMicrotask(() => {
          // awaiting_user 只是挂起，不是本轮真正结束 —— 回收插话但先不消费
          this.handleRunSettled(sessionId, ev.runId, {
            drain: ev.status !== 'awaiting_user',
          });
        });
      });
      this.queueWatchers.set(sessionId, off);
    } catch {
      // 单测 stub / 旧 runtime 没有 subscribe → 由 done handler 兜底
    }
  }

  /**
   * run 收尾统一入口：回收未生效的插话 → 继续消费队列 → 必要时释放监听。
   *   所有收尾路径（正常完成 / 中断 / resume / ask_user 取消）都应走到这里。
   */
  private handleRunSettled(
    sessionId: SessionId,
    runId: RunId,
    opts: { drain: boolean } = { drain: true },
  ): void {
    this.recoverUndeliveredSteers(sessionId, runId);
    this.steerPending.delete(sessionId);
    // §checkpoint-settle：回退点收尾统一收敛到这里（send / resume / 中断都会经过）。
    //   必须先 finalize 再 drain —— drain 会 beginTurn 开新一轮并覆盖内存 active。
    void (async () => {
      await this.settleCheckpoint(sessionId, runId);
      try {
        if (opts.drain) await this.drainNextPending(sessionId);
        else this.releaseQueueWatcherIfIdle(sessionId);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[ipc] drainNextPending failed:', e);
      }
    })();
  }

  /**
   * §checkpoint-settle：结束本轮回退点，并收敛该会话所有残留 pending。
   *   - finalizeTurn：正常落 ready / partial（内存 active 丢失时内部按 session 兜底）
   *   - settlePending：把任何漏掉收尾的行一并收敛，避免 UI 永久显示「准备中」
   */
  private async settleCheckpoint(sessionId: SessionId, runId: RunId): Promise<void> {
    const svc = this.runtime.turnCheckpoints;
    if (!svc) return;
    try {
      await svc.finalizeTurn({
        sessionId,
        runId,
        workspaceRoot: this.getActiveWorkspace?.() ?? '',
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[ipc] turnCheckpoint.finalizeTurn failed:', err);
    }
    try {
      (svc as unknown as { settlePending?: (sid: SessionId) => number }).settlePending?.(sessionId);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[ipc] turnCheckpoint.settlePending failed:', err);
    }
  }

  /**
   * §queue-retry：队列兜底轮询。
   *
   * 背景：队列消费原本只依赖 run.completed 事件。但有两类路径不会有事件：
   *   1. drainNextPending 派发失败（如 E_WORKSPACE_BUSY）后把条目放回队首，
   *      此时并没有 active run，永远等不到 run.completed；
   *   2. 旧版僵尸 run 让 activeRunIdOf 一直非 null（现已由 run 看门狗兜底）。
   * 轮询每个有监听的会话：空闲且有排队 → 立即消费；队列全空 → 停止轮询。
   */
  private ensureQueueRetryTicker(): void {
    if (this.queueRetryTimer !== null) return;
    const timer = setInterval(() => {
      try {
        if (this.queueWatchers.size === 0) {
          this.stopQueueRetryTicker();
          return;
        }
        for (const sessionId of [...this.queueWatchers.keys()]) {
          if (!this.inputQueue.has(sessionId)) continue;
          if (this.drainingSessions.has(sessionId)) continue;
          if (this.activeRunIdOf(sessionId) !== null) continue;
          if (this.orchestratorStateOf(sessionId) === 'awaiting_user') continue;
          void this.drainNextPending(sessionId);
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[ipc] queue retry tick failed:', e);
      }
    }, QUEUE_RETRY_INTERVAL_MS);
    // 不要因为兜底定时器而阻止进程退出（Electron 主进程 quit）。
    (timer as unknown as { unref?: () => void }).unref?.();
    this.queueRetryTimer = timer;
  }

  private stopQueueRetryTicker(): void {
    if (this.queueRetryTimer === null) return;
    clearInterval(this.queueRetryTimer);
    this.queueRetryTimer = null;
  }

  /** 队列清空后释放监听，避免长期持有。 */
  private releaseQueueWatcherIfIdle(sessionId: SessionId): void {
    if (this.inputQueue.has(sessionId) || this.steerPending.has(sessionId)) return;
    const off = this.queueWatchers.get(sessionId);
    if (!off) return;
    try {
      off();
    } catch {
      /* swallow */
    }
    this.queueWatchers.delete(sessionId);
  }

  /** 把队列最新状态推给 renderer（renderer 不自行维护队列真相）。 */
  private emitPendingInputs(sessionId: SessionId, dispatched?: { id: string; text: string }): void {
    this.forward({
      sessionId,
      event: {
        kind: 'pending_input.updated',
        sessionId,
        pending: this.inputQueue.list(sessionId),
        ...(dispatched ? { dispatched } : {}),
        at: new Date().toISOString() as IsoTimestamp,
      },
    });
  }

  /** 队列非空时才推（打开 / 订阅会话时用，避免无意义事件）。 */
  private emitPendingInputsIfAny(sessionId: SessionId): void {
    if (this.inputQueue.has(sessionId)) this.emitPendingInputs(sessionId);
  }

  /**
   * 队列消费：当前 run 结束后取队首派发。
   *   - 有 active run / 正在 drain → 直接返回（由下一次 run 完成回调再触发）
   *   - 派发失败 → 条目放回队首，保留用户输入
   */
  private async drainNextPending(sessionId: SessionId): Promise<void> {
    if (this.drainingSessions.has(sessionId)) return;
    if (this.activeRunIdOf(sessionId) !== null) return;
    this.drainingSessions.add(sessionId);
    let next: PendingInput | undefined;
    try {
      next = this.inputQueue.shift(sessionId);
      if (!next) {
        this.releaseQueueWatcherIfIdle(sessionId);
        return;
      }
      const res = (await this.dispatchUserMessage(sessionId, next.text, undefined, next.id)) as {
        ok?: boolean;
      };
      if (res?.ok === false) {
        this.inputQueue.unshift(sessionId, next);
        this.ensureQueueWatcher(sessionId);
        this.emitPendingInputs(sessionId);
      } else {
        this.releaseQueueWatcherIfIdle(sessionId);
      }
    } catch {
      if (next) {
        this.inputQueue.unshift(sessionId, next);
        this.ensureQueueWatcher(sessionId);
        this.emitPendingInputs(sessionId);
      }
    } finally {
      this.drainingSessions.delete(sessionId);
    }
  }

  /**
   * P2.5：AgentHub 正在该工作区跑托管任务时，拒绝手动发起新一轮 run。
   *   只读检查，不写入、不阻塞 codeL 自身的多会话并行。
   */
  private workspaceBusyResponse(sessionId: SessionId): unknown | null {
    const sessionRepo = (
      this.runtime as unknown as {
        sessionRepo?: { getById?: (id: SessionId) => { workspaceRoot?: string } | null };
      }
    ).sessionRepo;
    const sessionWorkspace = sessionRepo?.getById?.(sessionId)?.workspaceRoot;
    const workspaceRoot =
      sessionWorkspace && sessionWorkspace.length > 0
        ? sessionWorkspace
        : this.getActiveWorkspace?.();
    if (!workspaceRoot) return null;
    const lease = readControlPlaneLease(workspaceRoot);
    if (!lease.active || lease.lease === null) return null;
    return {
      ok: false,
      error: makeError('E_WORKSPACE_BUSY', workspaceBusyMessage(lease.lease), true),
    };
  }

  /**
   * 真正起一轮 run：落 user message → beginTurn → orchestrator.start。
   *   调用前必须保证该会话没有 active run（handleSessionSend / drainNextPending 已保证）。
   */
  private async dispatchUserMessage(
    sessionId: SessionId,
    text: string,
    history: unknown,
    dispatchedPendingId?: string,
    images: readonly IncomingImageAttachment[] = [],
    attachmentOpts?: {
      promptText?: string;
      attachments?: AttachmentSummary[];
      ingested?: IngestedAttachment[];
    },
  ): Promise<unknown> {
    const busy = this.workspaceBusyResponse(sessionId);
    if (busy !== null) return busy;
    try {
      this.pool?.acquire(sessionId);
    } catch (e) {
      return lockError(e, 'session.send');
    }
    const attachments = attachmentOpts?.attachments ?? [];
    const promptText = attachmentOpts?.promptText ?? text;
    const hasContent = text.length > 0 || images.length > 0 || attachments.length > 0;
    // §M4-18-a：user message 的 parts —— 文本（可空）+ 图片（ContentPart 需要 source）。
    const contentImageParts = images.map((img) => ({
      type: 'image' as const,
      mimeType: img.mimeType,
      data: img.data,
      source: 'user_upload' as const,
    }));
    // 附件正文不进消息：只持久化 attachment_ref，history 回放据此显示胶囊。
    const contentAttachmentParts = attachments.map((a) => ({
      type: 'attachment_ref' as const,
      attachmentId: a.attachmentId,
      name: a.name,
      mimeType: a.mimeType,
      kind: a.kind,
      bytes: a.bytes,
      status: a.status,
      ...(a.artifactId ? { artifactId: a.artifactId } : {}),
      ...(a.artifactAlias ? { artifactAlias: a.artifactAlias } : {}),
      ...(a.tokens !== undefined ? { tokens: a.tokens } : {}),
      ...(a.sections !== undefined ? { sections: a.sections } : {}),
      ...(a.media !== undefined ? { media: a.media } : {}),
    }));
    // v1.83 修复 §13 — 兜底：确保 sessions 表里有这行（dev sid / mock fallback 路径）。
    //   §P2-D-fix：user message 不再依赖 orchestrator.start 内部入库（之前的注释错了，
    //   orchestrator 只在 assistant 出文本时 appendEvent；user 文本必须由 IPC 这一侧落库），
    //   而是在本 handler 显式调 history.appendUserMessage，保证重启后历史回放能看到用户输入。
    try {
      if (hasContent) {
        this.ensureSessionRow(sessionId, this.dataDir);
      }
    } catch (_e) {
      /* 容忍 FK 检查失败 — fallback 到 E_NOT_READY */
    }
    // 回退点事件锚点：user message 落库前的 lastSeq = 回退时要截断到的 seq。
    let seqBeforeUserMessage = -1;
    try {
      seqBeforeUserMessage = this.runtime.eventStore.lastSeq(sessionId);
    } catch {
      seqBeforeUserMessage = -1;
    }
    // §P2-D-fix：把 user 文本作为 message.appended(role='user') 落库。
    //   best-effort：append 失败也不阻塞 send（让用户先把消息发出去，避免锁死对话）。
    let appendedUserSeq = -1;
    if (hasContent && this.history && typeof this.history.appendUserMessage === 'function') {
      try {
        appendedUserSeq = this.history.appendUserMessage(
          sessionId,
          text,
          new Date().toISOString() as IsoTimestamp,
          null,
          [...contentImageParts, ...contentAttachmentParts],
        );
      } catch (e) {
        // 不阻塞 send：仅记日志
        // eslint-disable-next-line no-console
        console.warn(`[ipc] appendUserMessage failed for ${sessionId}:`, e);
      }
    }
    // P1：队列派发 → 通知 renderer 把这条 user 消息落进消息流（renderer 排队时
    //   不做乐观插入，避免排队中的消息被当成历史）。
    if (dispatchedPendingId) {
      this.emitPendingInputs(sessionId, { id: dispatchedPendingId, text });
    }
    // docs/PLAN-multi-session-parallel P4：history 单一事实源（main 侧 EventStore）。
    //   旧实现：完全信任 renderer 上送的 history。后果：renderer 没收到的后台完成
    //   回复不进下一次 send 的上下文（I5 回归）。
    //   新策略：以 main 侧 SessionHistoryService.loadBySession 拉的 events 为准，
    //   renderer 上送的 history 仅作 EventStore 为空时的兜底（dev mode / 启动恢复）。
    const fromStore = this.history
      ? (() => {
          try {
            const { events } = this.history!.loadBySession(sessionId, { limit: 1000 });
            return eventsToHistoryTurns(
              appendedUserSeq >= 0
                ? events.filter((ev) => (ev as { seq?: number }).seq !== appendedUserSeq)
                : events,
            );
          } catch {
            return [];
          }
        })()
      : [];
    const rendererFallback = normalizeHistoryTurns(history);
    const historyTurns = fromStore.length > 0 ? fromStore : rendererFallback;
    if (hasContent) {
      // 当前这条 user 已被 fromStore 排除，直接以 promptText（含清单/小文本）入 prompt，
      //   避免历史里同时出现「纯文本」和「带附件」两条重复 user。
      const imageParts = images.map((img) => ({
        type: 'image' as const,
        mimeType: img.mimeType,
        data: img.data,
      }));
      const parts = [
        ...(promptText.length > 0 ? [{ type: 'text' as const, text: promptText }] : []),
        ...imageParts,
      ];
      historyTurns.push({
        role: 'user',
        content: promptText,
        // 纯文本 / 纯附件消息不带 parts，保持旧 transcript 形态；
        // 附件清单已在 content 里，图片仍需 parts 走 vision。
        ...(imageParts.length > 0 ? { parts } : {}),
      });
    }
    try {
      // v1.84 §B（修 reflection scope）：把 scope 维度透传给 StartInput，让
      //   reflect 写入的 memory 带正确 scope。否则 v1.84 fail-closed recall 会
      //   让 reflection 写出的所有 memory 永久不可见。
      //
      //   优先级：runtime 全局 projectKey（CLI / desktop boot 时注入）
      //          > sessionRepo 查到的 session.projectKey（每个会话从 workspaceRoot 派生）
      //          > 都没 → undefined（写空 scope，recall 会过滤 —— 旧行为）
      const sessionRow = (
        this.runtime as unknown as {
          sessionRepo?: {
            getById?: (id: SessionId) => { projectKey?: string; workspaceRoot?: string } | null;
          };
        }
      ).sessionRepo;
      const session = sessionRow?.getById?.(sessionId);
      const sessionProjectKey = session?.projectKey;
      const reflectProjectKey = this.runtime.projectKey ?? sessionProjectKey;
      // 会话级工作区根：工具 cwd / Guard 越界判定都以它为准
      const sessionWorkspace = session?.workspaceRoot;
      const workspaceRoot =
        sessionWorkspace && sessionWorkspace.length > 0
          ? sessionWorkspace
          : this.getActiveWorkspace?.();
      // 登记本轮回退点（事件锚点已在 user message 落库前取好）
      //   * 文件快照是懒捕获：本轮真正发生写操作时才落盘
      //   * 登记失败不阻塞发送（但会失去提示词回退；记录日志便于排查）
      try {
        const anchorSeq = seqBeforeUserMessage >= 0 ? Math.max(seqBeforeUserMessage + 1, 0) : -1;
        this.runtime.turnCheckpoints.beginTurn({
          sessionId,
          workspaceRoot: workspaceRoot ?? '',
          promptAnchorSeq: anchorSeq,
          truncateToSeq: seqBeforeUserMessage,
          inputText: typeof text === 'string' ? text : '',
        });
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[ipc] turnCheckpoint.beginTurn failed:', e);
      }
      const out = await this.runtime.orchestrator.start({
        sessionId,
        trigger: 'user',
        ...(historyTurns.length > 0 ? { history: historyTurns } : {}),
        ...(reflectProjectKey !== undefined ? { reflectProjectKey } : {}),
        ...(this.runtime.userId !== undefined ? { reflectUserId: this.runtime.userId } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
      } as never);
      // §19 M5+ / v1.92+ Models-rescue：send 触发的 run.completed 后释放 pool slot。
      //   这是用户报告"新建会话后立刻报 E_POOL_CAPACITY"的根治之一。
      //   - out.done 是 RunOutcome 的 Promise，settle 后必然收到 run.completed 事件
      //     （成功 / failed / interrupted 都会派发，见 orchestrator.ts runLoop 末尾）
      //   - 释放与 subscribe-refcount 释放独立：这里专门清"send 期间的临时持有"，
      //     即便 renderer 忘了 unsubscribe（refcount 路径不释放），下一次 send 也能
      //     拿到 slot
      //   - §0.1 hard rule 10：不抛错，吞 release 抛错（不应抛，runtime pool 已幂等）
      void out.done
        .catch(() => undefined)
        .then(async (outcome) => {
          try {
            this.pool?.release(sessionId);
          } catch {
            /* swallow */
          }
          // §checkpoint-settle：回退点收尾已统一移到 handleRunSettled（send / resume /
          //   中断共用同一出口），这里不再单独调用 finalizeTurn，避免两套收尾逻辑漂移。
          // P1/P2：本轮结束后回收插话 + 自动派发队列里的下一条。
          //   awaiting_user（ask_user 挂起）时不消费 —— 用户应先回答问题卡。
          this.handleRunSettled(sessionId, out.runId, {
            drain: outcome?.status !== 'awaiting_user',
          });
        });
      return {
        ok: true,
        result: {
          runId: out.runId,
          messageId: '',
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      };
    } catch (e) {
      // run 未启动成功：结束回退点，避免留下永远 pending 的行
      try {
        this.runtime.turnCheckpoints.abortTurn(sessionId, 'run_start_failed');
      } catch {
        /* swallow */
      }
      const msg = (e as Error).message ?? String(e);
      // P0：同会话已有 active run（并发保护触发）→ 明确返回 E_CONFLICT，
      //   由 renderer 决定提示 / 入队，而不是伪装成 E_NOT_READY。
      if (msg.includes('E_SESSION_BUSY')) {
        return {
          ok: false,
          error: makeError('E_CONFLICT', '会话已有任务在运行，请稍后或排队发送', true),
        };
      }
      // §M5-08 / §B 后续 PR：orchestrator 真正接通后会删
      return {
        ok: false,
        error: makeError('E_NOT_READY', `orchestrator.start 抛错：${msg}`, false),
      };
    }
  }

  /**
   * v1.83 修复 §13 — dev sid / 走 mock fallback 时，sessions 表里没这行
   *   会导致后续 orchestrator.start 的 appendEvent FK 挂。
   *   这里提前插一行最小可用的 row，CreateSessionInput 必填字段都给兜底：
   *     projectKey / profileId / workspaceRoot / budget。
   *
   * 真实 session 是 M5-08 / §B 后续 PR 通过 session.create handler 插的；
   *   那一路会让 create() 真接到 DB，避免这层兜底。
   */
  private ensureSessionRow(sessionId: SessionId, dataDir: string | undefined): void {
    let repo:
      | {
          getById?: (id: string) => unknown;
          create?: (input: {
            id: SessionId;
            workspaceRoot: string;
            projectKey: string;
            profileId: string;
            budget: unknown;
            title?: string;
          }) => unknown;
        }
      | undefined;
    try {
      repo = (
        this.runtime as unknown as {
          sessionRepo?: typeof repo;
        }
      )?.sessionRepo;
    } catch {
      return;
    }
    if (!repo || typeof repo.create !== 'function') return;
    try {
      const existing = typeof repo.getById === 'function' ? repo.getById(sessionId) : null;
      if (existing) return;
      const wsRoot = this.getActiveWorkspace?.() ?? dataDir ?? process.cwd();
      // 兜底 projectKey：与 session.create 同一算法（workspaceRoot 稳定 hash），
      //   保证「先 send 后 create」两条路径落到同一命名空间。
      const projectKey = deriveProjectKeyId(wsRoot);
      const budget = {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        cachedTokens: 0,
      };
      repo.create({
        id: sessionId,
        workspaceRoot: wsRoot,
        projectKey,
        profileId: 'dev',
        budget,
        title: 'dev-dev',
      });
    } catch {
      /* 容忍失败：handler 上层 catch 会兜底返 E_NOT_READY */
    }
  }

  private handleSessionInterrupt(
    sessionId: SessionId | undefined,
    runId: string | undefined,
  ): unknown {
    if (!sessionId) return notFoundSessionError('session.interrupt');
    if (!runId) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.interrupt: runId required', false),
      };
    }
    // §19 M5+ / v1.92+ Models-rescue：调 orchestrator.abortRun 真触发 abort
    //   signal.aborted → consumeChatStream 跳出 → run 收尾（run.completed status=aborted）。
    //   用途 1：用户在 chat 头部点「停止」（reason='user_request'）
    //   用途 2：用户中途切模型 → confirm → interrupt(reason='switch_model') → setActive → send
    const ok = this.runtime.orchestrator.abortRun(runId as RunId, 'user_request');
    if (!ok) {
      // §P2.6 §orphan-run：外部进程（AgentHub 托管 worker / 另一个 CLI）拉起、进程已被杀时，
      //   DB 里只剩 run.started；本进程没有这条 run，旧实现直接 E_NOT_FOUND，renderer 静默
      //   忽略 → 用户看到的就是「点了停止没反应、会话永远执行中」。
      const orphan = this.closeOrphanRuns(sessionId, runId as RunId);
      if (orphan.closed > 0) {
        return {
          ok: true,
          result: {
            sessionId,
            runId: runId as RunId,
            state: this.runtime.orchestrator.getState(sessionId),
            recovered: true,
          },
        };
      }
      if (orphan.externalAlive) {
        return {
          ok: false,
          error: makeError(
            'E_RUN_EXTERNAL',
            '该会话正由外部进程执行（AgentHub 托管运行 / 另一个 CLI），请到对应控制面中止',
            true,
          ),
        };
      }
      return {
        ok: false,
        error: makeError(
          'E_NOT_FOUND',
          `session.interrupt: no active run for runId=${runId}`,
          false,
        ),
      };
    }
    const state = this.runtime.orchestrator.getState(sessionId);
    return { ok: true, result: { sessionId, runId: runId as RunId, state } };
  }

  /**
   * §P2.6 §orphan-run — 收尾「执行进程已经消失」的僵尸 run。
   *
   * 场景：AgentHub 托管运行（`shanhai run --permission-control`）或另一个 CLI 进程在
   *   同一个 dataDir 里建会话写事件；进程被超时 taskkill / daemon 重启杀掉时，来不及补
   *   run.completed。renderer 的 event fold 只看 run.started → 该 run 永远停在 running，
   *   侧栏常驻「正在生成」、停止按钮点了只拿到 E_NOT_FOUND。
   *
   * 判定（必须同时满足才收尾）：
   *   1) 本进程没有该会话的 active run（否则就是真在跑）；
   *   2) 会话锁没有被「别的存活进程」持有（CLI 运行期现在会持有 session_lock）；
   *   3) 该 run 只有 run.started，没有 run.completed / run.interrupted。
   *
   * 收尾动作：补一条 run.completed(status='interrupted', 零 usage) + 清理该 run 残留的
   *   挂起提问；事件同时 route 给已订阅的 renderer，UI 立刻收敛。
   *
   * @param onlyRunId 只处理指定 run（interrupt 路径）；缺省处理该会话全部僵尸 run。
   */
  private closeOrphanRuns(
    sessionId: SessionId,
    onlyRunId?: RunId,
  ): { closed: number; externalAlive: boolean } {
    const rt = this.runtime as Partial<import('../runtime/runtime-bootstrap.ts').RuntimeHandle>;
    const store = rt.eventStore;
    const locks = rt.sessionLockRepo;
    const orchestrator = rt.orchestrator;
    if (!store || !locks || !orchestrator) return { closed: 0, externalAlive: false };
    try {
      if (orchestrator.getActiveRunId(sessionId) !== null) {
        return { closed: 0, externalAlive: false };
      }
      const holder = locks.getHolder(sessionId);
      if (holder !== null && holder.ownerPid !== process.pid && isPidAlive(holder.ownerPid)) {
        return { closed: 0, externalAlive: true };
      }
      const events = store.readEventsForSession(sessionId, { limit: 5000 });
      const started = new Set<string>();
      const finished = new Set<string>();
      for (const ev of events) {
        const runId = ev.runId;
        if (typeof runId !== 'string' || runId.length === 0) continue;
        if (ev.type === 'run.started') started.add(runId);
        else if (ev.type === 'run.completed' || ev.type === 'run.interrupted') finished.add(runId);
      }
      let closed = 0;
      for (const runId of started) {
        if (finished.has(runId)) continue;
        if (onlyRunId !== undefined && runId !== onlyRunId) continue;
        const at = new Date().toISOString() as IsoTimestamp;
        store.append(sessionId, {
          type: 'run.completed',
          runId: runId as RunId,
          status: 'interrupted',
          usage: EMPTY_RUN_USAGE,
          at,
        });
        closed += 1;
        this.route({
          sessionId,
          event: {
            kind: 'run.completed',
            runId: runId as RunId,
            status: 'interrupted',
            usage: EMPTY_RUN_USAGE,
            at,
          },
        });
        this.dropPendingHumanInputs(sessionId, runId as RunId);
      }
      return { closed, externalAlive: false };
    } catch {
      // §0.1 硬规则 10：收尾失败不阻塞 IPC 主流程
      return { closed: 0, externalAlive: false };
    }
  }

  /** 僵尸 run 收尾时清掉它残留的挂起提问（外进程被杀后 human_input_pending 会留下孤儿行）。 */
  private dropPendingHumanInputs(sessionId: SessionId, runId: RunId): void {
    const repo = (this.runtime as Partial<import('../runtime/runtime-bootstrap.ts').RuntimeHandle>)
      .humanInputRepo;
    if (!repo) return;
    try {
      for (const row of repo.list({ sessionId })) {
        if (row.runId === runId) repo.delete(row.requestId);
      }
    } catch {
      // §0.1 硬规则 10
    }
  }

  private handleSessionSubscribe(sessionId: SessionId | undefined): unknown {
    if (!sessionId) return notFoundSessionError('session.subscribe');
    let bucket = this.subsBySession.get(sessionId);
    // §Idempotent-subscribe：**同一 sessionId 重复 subscribe 返回同一个
    //   subscriptionId，不新建路由**。
    //   理由：renderer 侧改为「每次都调 subscribe 以便自愈」（main 端路由可能在
    //   did-start-loading 时被 resetRendererSubscriptions 清掉，而 renderer 的
    //   window 级去重集合还认为「已订阅」→ 实时事件永久收不到）。
    //   幂等性收到 main 端后，renderer 可以放心重复调用。
    //   副作用（修前）：同一 sid 订阅两次 → 两条 route → 同一 AgentEvent 被
    //   forward 多次（不带 seq 的 user.choice.recorded / run.completed 会重复渲染）。
    //   现在直接返回已有 subscriptionId，从根上杜绝重复下发。
    if (bucket && bucket.size > 0) {
      const existing = bucket.values().next().value as SessionSubscription | undefined;
      if (existing) {
        return { ok: true, result: { subscriptionId: existing.id } };
      }
    }
    // docs/PLAN-multi-session-parallel P1：订阅路由与 pool slot 解耦。
    //   subscribe 只注册事件路由 callback，不 acquire pool；
    //   pool slot 生命周期由 send (acquire) → run.done (release) 决定。
    //   切会话 / 新建 / 关窗 都不再释放订阅 — 路由一直存在；进程退出或显式 unsubscribe 才清。
    const id = this.nextSubscriptionId++;
    // docs/PLAN-multi-session-parallel P8：pool.subscribe 回调收 seq 第二参数；
    //   透传到 route → forward → IpcEventEnvelope.seq → renderer reducer 去重。
    const off = this.runtime.pool.subscribe(sessionId, (event, seq) => {
      this.route({ sessionId, event, ...(typeof seq === 'number' ? { seq } : {}) });
    });
    if (!bucket) {
      bucket = new Map();
      this.subsBySession.set(sessionId, bucket);
    }
    bucket.set(id, { sessionId, id, unsubscribeOrchestrator: off });
    // P2：订阅时会话可能带着上次恢复的排队消息 —— 立刻补推一次，避免 UI 空着
    this.emitPendingInputsIfAny(sessionId);
    return { ok: true, result: { subscriptionId: id } };
  }

  private handleSessionUnsubscribe(
    sessionId: SessionId | undefined,
    subscriptionId: number | undefined,
  ): unknown {
    if (!sessionId) return notFoundSessionError('session.unsubscribe');
    const bucket = this.subsBySession.get(sessionId);
    const entry = subscriptionId !== undefined ? bucket?.get(subscriptionId) : undefined;
    if (entry) {
      try {
        entry.unsubscribeOrchestrator();
      } catch {
        // ignore
      }
      bucket?.delete(entry.id);
      if (bucket && bucket.size === 0) {
        this.subsBySession.delete(sessionId);
      }
      // docs/PLAN-multi-session-parallel P1：unsubscribe 不再 release pool。
      //   pool slot 由 send/done 自行管理；切会话 / 点「+ 新建」都不会走这条路。
      //   deleted-session 路径由 handleSessionDelete 单独负责 release。
    }
    return { ok: true, result: { released: !!entry, releasedPool: false } };
  }

  /**
   * P2-9：会话 todo 快照（切会话 / 重启后回填输入框上方的任务条）。
   *   读 working_memory 表里的 canonical TodoItem（done），映射回工具语义（completed）。
   */
  private handleSessionTodos(sessionId: SessionId | undefined): unknown {
    if (!sessionId) return notFoundSessionError('session.todos');
    const snap = this.runtime.memoryService.snapshotWorkingMemory(sessionId);
    // 旧代际（archived）的任务不回到任务条：与 todo.updated / todo_read 的可见面一致。
    const items = snap.todos
      .filter((t) => t.archived !== true)
      .map((t) => ({
        id: t.id,
        content: t.content,
        status: t.status === 'done' ? ('completed' as const) : t.status,
        priority: t.priority,
      }));
    return { ok: true, result: { items, progress: tallyTodoProgress(items) } };
  }

  // ───── §10.6 v2：多规则定时任务 8 channel 私有方法 ─────

  private scheduleNotReady(): unknown {
    return { ok: false, error: makeError('E_NOT_READY', 'scheduleService not bound', false) };
  }

  /** ScheduleRecord → IPC 视图（附规则可读描述，UI 不用再解析 rule）。 */
  private toScheduleView(record: ScheduleRecord): ScheduleRecordView {
    return {
      id: record.id,
      title: record.title,
      status: record.status,
      rule: record.rule,
      ruleText: this.scheduleService?.describe(record.id) ?? '',
      scheduledAt: record.scheduledAt,
      sessionId: record.sessionId,
      lastRunAt: record.lastRunAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      workspaceRoot: record.payload.workspaceRoot,
      prompt: record.payload.prompt,
    };
  }

  /** 服务错误 → IPC 错误（not_found 单独区分，其余归 E_BAD_REQUEST 并保留原文）。 */
  private scheduleError(code: string, message: string): unknown {
    const ipcCode = code === 'schedule_not_found' ? 'E_TASK_NOT_FOUND' : 'E_BAD_REQUEST';
    return { ok: false, error: makeError(ipcCode, `[${code}] ${message}`, false) };
  }

  private handleScheduleList(envObj: { params?: unknown }): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    const p = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as Partial<ScheduleListParams>;
    const filter: { status?: ScheduleStatus; sessionId?: SessionId; limit?: number } = {};
    if (p.status !== undefined) filter.status = p.status;
    if (p.sessionId !== undefined) filter.sessionId = p.sessionId as SessionId;
    if (p.limit !== undefined) filter.limit = p.limit;
    const tasks = this.scheduleService.list(Object.keys(filter).length === 0 ? undefined : filter);
    return { ok: true, result: { tasks: tasks.map((t) => this.toScheduleView(t)) } };
  }

  private handleScheduleCreate(envObj: { params?: unknown }): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    const p = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as Partial<ScheduleCreateParams>;
    if (!p.title || !p.rule || !p.payload) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'schedule.create: title/rule/payload required', false),
      };
    }
    const created = this.scheduleService.create({
      title: p.title,
      rule: p.rule as ScheduleRule,
      payload: p.payload as SchedulePayload,
      sessionId: (p.sessionId ?? null) as SessionId | null,
      ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
    });
    if (!created.ok) return this.scheduleError(created.code, created.message);
    return { ok: true, result: { task: this.toScheduleView(created.value) } };
  }

  private handleScheduleUpdate(envObj: { params?: unknown }): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    const p = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as Partial<ScheduleUpdateParams>;
    if (!p.id) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'schedule.update: id required', false),
      };
    }
    const updated = this.scheduleService.update({
      id: p.id as TaskId,
      ...(p.title !== undefined ? { title: p.title } : {}),
      ...(p.rule !== undefined ? { rule: p.rule } : {}),
      ...(p.payload !== undefined ? { payload: p.payload } : {}),
      ...(p.expected !== undefined ? { expected: p.expected } : {}),
    });
    if (!updated.ok) return this.scheduleError(updated.code, updated.message);
    return { ok: true, result: { task: this.toScheduleView(updated.value) } };
  }

  private handleScheduleDelete(id: string | undefined): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    if (!id) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'schedule.delete: id required', false),
      };
    }
    const r = this.scheduleService.delete(id as TaskId);
    if (!r.ok) return this.scheduleError(r.code, r.message);
    return { ok: true, result: { deleted: true } };
  }

  private handleSchedulePause(id: string | undefined): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    if (!id) {
      return { ok: false, error: makeError('E_BAD_REQUEST', 'schedule.pause: id required', false) };
    }
    const r = this.scheduleService.pause(id as TaskId);
    if (!r.ok) return this.scheduleError(r.code, r.message);
    return { ok: true, result: { task: this.toScheduleView(r.value) } };
  }

  private handleScheduleResume(id: string | undefined): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    if (!id) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'schedule.resume: id required', false),
      };
    }
    const r = this.scheduleService.resume(id as TaskId);
    if (!r.ok) return this.scheduleError(r.code, r.message);
    return { ok: true, result: { task: this.toScheduleView(r.value) } };
  }

  private handleScheduleTrigger(id: string | undefined): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    if (!id) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'schedule.trigger: id required', false),
      };
    }
    const r = this.scheduleService.triggerNow(id as TaskId);
    if (!r.ok) return this.scheduleError(r.code, r.message);
    return { ok: true, result: { runId: r.value.runId } };
  }

  private handleScheduleHistory(envObj: { params?: unknown }): unknown {
    if (!this.scheduleService) return this.scheduleNotReady();
    const p = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as Partial<ScheduleHistoryParams>;
    if (!p.id) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'schedule.history: id required', false),
      };
    }
    const runs: ScheduleRun[] = this.scheduleService.history(p.id as TaskId, p.limit ?? 20);
    return { ok: true, result: { runs } };
  }

  // ───── §19 M5-16 / ADR-0045：权限规则管理 3 channel 私有方法 ─────

  private handlePermissionRulesList(envObj: { params?: unknown }): unknown {
    if (!this.guard) {
      return { ok: false, error: makeError('E_NOT_READY', 'guard not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      scope?: AllowScope;
    };
    const rules = this.guard.listRules(p.scope);
    return { ok: true, result: { rules: rules satisfies PermissionRule[] } };
  }

  private async handlePermissionRulesAdd(envObj: { params?: unknown }): Promise<unknown> {
    if (!this.guard) {
      return { ok: false, error: makeError('E_NOT_READY', 'guard not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      scope?: AllowScope;
      match?: unknown;
      effect?: 'allow' | 'deny' | 'ask';
      note?: string;
      projectKey?: string;
      sessionId?: string;
      runId?: string;
      source?: PermissionRule['source'];
      enabled?: boolean;
    };
    if (p.scope === undefined || p.match === undefined || p.effect === undefined) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'permission.rules.add: scope/match/effect required',
          false,
        ),
      };
    }
    // scope 绑定校验：长期规则必须带自己的作用域标识，否则永远匹配不上
    //   （fail-closed），不允许创建「有 scope 名但无绑定」的死规则。
    if (p.scope === 'once') {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'permission.rules.add: scope=once is not persistable (use permission.decide)',
          false,
        ),
      };
    }
    if (p.scope === 'session' && (typeof p.sessionId !== 'string' || p.sessionId === '')) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'permission.rules.add: sessionId required', false),
      };
    }
    if (p.scope === 'project' && (typeof p.projectKey !== 'string' || p.projectKey === '')) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'permission.rules.add: projectKey required', false),
      };
    }
    if (
      p.scope === 'run' &&
      (typeof p.sessionId !== 'string' ||
        p.sessionId === '' ||
        typeof p.runId !== 'string' ||
        p.runId === '')
    ) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'permission.rules.add: sessionId + runId required for scope=run',
          false,
        ),
      };
    }
    try {
      const input: Omit<PermissionRule, 'id' | 'createdAt' | 'hitCount'> = {
        scope: p.scope,
        projectKey: p.scope === 'project' ? (p.projectKey as string) : null,
        sessionId: p.scope === 'session' || p.scope === 'run' ? (p.sessionId as SessionId) : null,
        ...(p.scope === 'run' ? { runId: p.runId as RunId } : {}),
        match: p.match as PermissionRule['match'],
        effect: p.effect,
        fingerprint: '',
        ...(p.note !== undefined ? { note: p.note } : {}),
        ...(p.source !== undefined ? { source: p.source } : {}),
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
      };
      const rule = await this.guard.addRule(input);
      return { ok: true, result: { rule } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          `permission.rules.add failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  private async handlePermissionRulesRemove(id: string | undefined): Promise<unknown> {
    if (!this.guard) {
      return { ok: false, error: makeError('E_NOT_READY', 'guard not bound', false) };
    }
    if (!id) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'permission.rules.remove: id required', false),
      };
    }
    // §11.1 / §19 M5-16 验收：撤销后立即生效 = 内存 Map.delete 同步生效
    await this.guard.removeRule(id);
    return { ok: true, result: { removed: true } };
  }

  /** 规则启停：不删除规则，只切换是否参与判定。 */
  private handlePermissionRulesSetEnabled(envObj: { params?: unknown }): unknown {
    if (!this.guard) {
      return { ok: false, error: makeError('E_NOT_READY', 'guard not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      id?: unknown;
      enabled?: unknown;
    };
    if (typeof p.id !== 'string' || p.id === '' || typeof p.enabled !== 'boolean') {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'permission.rules.setEnabled: id + enabled required',
          false,
        ),
      };
    }
    const found = this.guard.setRuleEnabled(p.id, p.enabled);
    return { ok: true, result: { ruleId: p.id, enabled: p.enabled, found } };
  }

  /**
   * 规则试算：走 Guard.preview（与 authorize 同一条加工链），只读、不改 hitCount。
   */
  private handlePermissionRulesPreview(envObj: { params?: unknown }): unknown {
    if (!this.guard) {
      return { ok: false, error: makeError('E_NOT_READY', 'guard not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      toolName?: unknown;
      tier?: unknown;
      args?: unknown;
      sessionId?: unknown;
      runId?: unknown;
      workspaceRoot?: unknown;
    };
    if (typeof p.toolName !== 'string' || p.toolName === '') {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'permission.rules.preview: toolName required', false),
      };
    }
    const tier =
      p.tier === 'read' ||
      p.tier === 'write' ||
      p.tier === 'execute' ||
      p.tier === 'network' ||
      p.tier === 'destructive'
        ? p.tier
        : 'write';
    const args =
      typeof p.args === 'object' && p.args !== null && !Array.isArray(p.args)
        ? (p.args as Record<string, unknown>)
        : undefined;
    const result = this.guard.preview({
      detail: { toolName: p.toolName, tier, ...(args !== undefined ? { args } : {}) },
      ...(typeof p.sessionId === 'string' && p.sessionId !== ''
        ? { sessionId: p.sessionId as SessionId }
        : {}),
      ...(typeof p.runId === 'string' && p.runId !== '' ? { runId: p.runId as RunId } : {}),
      ...(typeof p.workspaceRoot === 'string' && p.workspaceRoot !== ''
        ? { workspaceRoot: p.workspaceRoot }
        : {}),
    });
    return { ok: true, result };
  }

  /**
   * 最近审批历史：跨会话读取 session events 里的
   * permission.requested / permission.decided 并按 requestId 配对。
   *
   *   - 数据源是 EventStore（持久化），不是 Guard 规则表
   *   - 只返回已裁决的请求（pending 不进历史）
   *   - limit 缺省 20，硬上限 100；为保证配对率，扫描窗口放大到 limit*4+20
   */
  private handlePermissionHistoryList(envObj: { params?: unknown }): unknown {
    const raw = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      limit?: unknown;
    };
    const requested =
      typeof raw.limit === 'number' && Number.isFinite(raw.limit) ? Math.floor(raw.limit) : 20;
    const limit = Math.min(Math.max(requested, 1), 100);
    const events = this.runtime.eventStore.listRecentEvents({
      types: ['permission.requested', 'permission.decided'],
      limit: Math.min(limit * 4 + 20, 500),
    });

    const asRecord = (v: unknown): Record<string, unknown> | null =>
      typeof v === 'object' && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    const isScope = (v: unknown): v is AllowScope =>
      v === 'once' || v === 'run' || v === 'session' || v === 'project' || v === 'global';
    const isEffect = (v: unknown): v is PermissionHistoryEntry['effect'] =>
      v === 'allow' || v === 'deny' || v === 'ask';

    // 先建 requestId → 工具元数据索引（事件按时间倒序，decided 可能排在 requested 前）
    const requests = new Map<string, { toolName: string; tier: PermissionHistoryEntry['tier'] }>();
    for (const ev of events) {
      if (ev.type !== 'permission.requested') continue;
      const payload = asRecord(ev.payload);
      if (payload === null) continue;
      const requestId = typeof payload['requestId'] === 'string' ? payload['requestId'] : null;
      const detail = asRecord(payload['detail']);
      const toolName =
        detail !== null && typeof detail['toolName'] === 'string' ? detail['toolName'] : null;
      const tier =
        detail !== null && typeof detail['tier'] === 'string'
          ? (detail['tier'] as PermissionHistoryEntry['tier'])
          : null;
      if (requestId === null || toolName === null || tier === null) continue;
      requests.set(`${ev.sessionId}:${requestId}`, { toolName, tier });
    }

    const entries: PermissionHistoryEntry[] = [];
    for (const ev of events) {
      if (ev.type !== 'permission.decided') continue;
      const payload = asRecord(ev.payload);
      if (payload === null) continue;
      const requestId = typeof payload['requestId'] === 'string' ? payload['requestId'] : null;
      if (requestId === null) continue;
      const meta = requests.get(`${ev.sessionId}:${requestId}`);
      if (meta === undefined) continue;
      const decision = asRecord(payload['decision']);
      const effect = decision !== null ? decision['effect'] : null;
      const scope = payload['scope'] ?? (decision !== null ? decision['scope'] : null);
      if (!isEffect(effect) || !isScope(scope)) continue;
      entries.push({
        requestId,
        at: ev.at as IsoTimestamp,
        sessionId: ev.sessionId,
        sessionTitle: ev.sessionTitle,
        runId: ev.runId as RunId | null,
        toolName: meta.toolName,
        tier: meta.tier,
        effect,
        scope,
        remembered: decision !== null && decision['remembered'] === true,
      });
      if (entries.length >= limit) break;
    }
    return { ok: true, result: { entries } };
  }

  /**
   * 内部用：在 router 已绑 pool 时取出 runtime 句柄（用于路由分发）。
   *   opts.runtime 必传（装配契约），本字段仅辅助访问。
   */
  // docs/PLAN-multi-session-parallel P10：主进程退出前优雅 abort 所有 in-flight run；
  //   防止 LLM provider 端继续扣费（已发的 prompt 不可退；只提前断流）。
  //   不抛错（§0.1 hard rule 10）：run 列表为空 / 已自然完成都视为 no-op。
  abortAllRuns(): { abortedCount: number; activeRunIds: readonly string[] } {
    const ids = (this.runtime.orchestrator.activeRunIds?.() ?? []) as readonly string[];
    let aborted = 0;
    for (const id of ids) {
      try {
        const ok = this.runtime.orchestrator.abortRun(id as never, 'shutdown');
        if (ok) aborted += 1;
      } catch {
        // ignore
      }
    }
    return { abortedCount: aborted, activeRunIds: ids };
  }

  /**
   * 人工审核决策入口。
   *   renderer 收到 'permission.requested' 事件后弹 PermissionDialog，
   *   用户点「允许一次 / 本会话允许 / 项目允许 / 全局允许 / 拒绝」→ 本 channel。
   *   critical 敏感项（detail.requiresReview=true）在 broker 内强制降级为 once。
   */
  private handlePermissionDecide(envObj: { params?: unknown }): unknown {
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      requestId?: unknown;
      decision?: unknown;
      reason?: unknown;
    };
    if (typeof p.requestId !== 'string' || p.requestId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'permission.decide: requestId required', false),
      };
    }
    const allowed = new Set([
      'allow',
      'deny',
      'allow_run',
      'allow_session',
      'allow_project',
      'allow_global',
    ]);
    if (typeof p.decision !== 'string' || !allowed.has(p.decision)) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'permission.decide: invalid decision', false),
      };
    }
    if (!this.permissionBroker) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'permission.decide: broker not bound', false),
      };
    }
    const accepted = this.permissionBroker.resolve(
      p.requestId,
      p.decision as
        | 'allow'
        | 'deny'
        | 'allow_run'
        | 'allow_session'
        | 'allow_project'
        | 'allow_global',
      typeof p.reason === 'string' ? p.reason : undefined,
    );
    if (!accepted) {
      return {
        ok: false,
        error: makeError(
          'E_NOT_FOUND',
          'permission.decide: request not pending (已超时或已处理)',
          false,
        ),
      };
    }
    return { ok: true, result: { accepted: true } };
  }

  // §human-input：renderer 端 ask_user 卡片提交后调本 channel 把答案投回 runtime。
  //   流程：
  //     1) orchestrator.humanInputBridge.submit({requestId, answers}) —— 解除 wait Promise
  //     2) orchestrator.resumeHuman({sessionId, requestId, answers}) —— 起新一轮 run，
  //        把 messageLog + answers 作为 pendingToolCallId 的 tool result 拼进去
  //   runtime 必须在 boot 时把 humanInput + humanInputResumeStore 装到 OrchestratorDeps。
  private async handleQuestionAnswer(envObj: { params?: unknown }): Promise<unknown> {
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
      requestId?: unknown;
      answers?: unknown;
      custom?: unknown;
    };
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'question.answer: sessionId required', false),
      };
    }
    if (typeof p.requestId !== 'string' || p.requestId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'question.answer: requestId required', false),
      };
    }
    if (!p.answers || typeof p.answers !== 'object') {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'question.answer: answers (object) required', false),
      };
    }
    // runtime 必须有 orchestrator 且 orchestrator 实现了 resumeHuman；缺能力 → E_NOT_READY
    const orchestrator = (
      this.runtime as unknown as {
        orchestrator?: {
          resumeHuman?: (input: {
            sessionId: import('@shanhai/contracts').SessionId;
            requestId: import('@shanhai/contracts').HumanInputRequestId;
            answers: Record<string, string>;
            custom?: Record<string, string>;
          }) => Promise<unknown>;
        };
      }
    )?.orchestrator;
    if (!orchestrator || typeof orchestrator.resumeHuman !== 'function') {
      return {
        ok: false,
        error: makeError(
          'E_NOT_READY',
          'question.answer: orchestrator.resumeHuman not available (humanInput bridge 未注入)',
          false,
        ),
      };
    }
    try {
      // §Bug6 §resume-truth：必须 await resumeHuman 的同步段（submit + 取 payload +
      //   start 新一轮）才能把「挂起记录已失效」真实返回给 renderer。
      //   修前 fire-and-forget + .catch(console.warn) 吞错 → renderer 收到 ok:true
      //   清掉弹窗，但后端根本没起新一轮 run（聊天记录无 user.choice、todo 不执行），
      //   表现为「会话突然停止」。典型触发：ask_user 挂起超过 5min 被 bridge DELETE。
      const handle = (await (orchestrator.resumeHuman as (i: unknown) => Promise<unknown>)({
        sessionId: p.sessionId,
        requestId: p.requestId,
        answers: p.answers as Record<string, string>,
        ...(p.custom && typeof p.custom === 'object'
          ? { custom: p.custom as Record<string, string> }
          : {}),
      })) as { done?: Promise<{ status?: string; runId?: RunId }> } | null;
      if (!handle?.done) {
        return {
          ok: false,
          error: makeError(
            'E_NOT_FOUND',
            `question.answer: 挂起记录已失效（已超时/取消，requestId=${p.requestId}）`,
            false,
          ),
        };
      }
      // 新 run 的收尾不阻塞 IPC 返回；renderer 端通过订阅 run.completed 拿结果
      // P1：resume 起的新 run 结束后，继续消费该会话的排队消息。
      void handle.done
        .catch(() => undefined)
        .then((outcome) => {
          this.handleRunSettled(p.sessionId as SessionId, outcome?.runId ?? ('' as RunId), {
            drain: outcome?.status !== 'awaiting_user',
          });
        });
      return {
        ok: true,
        result: { accepted: true },
      };
    } catch (e) {
      // resumeHuman 在 submit 失败（找不到 requestId）时返 null；
      //   真正抛错一般是 E_NOT_READY（humanInput 未装配）。两种都翻译成对应退出码。
      const err = e as Error & { name?: string };
      const msg = err?.message ?? String(e);
      if (msg.includes('no resume payload')) {
        return {
          ok: false,
          error: makeError('E_NOT_FOUND', `question.answer: 找不到挂起记录（${msg}）`, false),
        };
      }
      return {
        ok: false,
        error: makeError('E_INTERNAL', `question.answer failed: ${msg}`, false),
      };
    }
  }

  // §human-input §Bug4：ask_user 卡片点「取消」时调 —— 比 session.interrupt 轻量：
  //   不 abort 整个 run，仅清挂起的 ask_user 资源。orchestrator.cancelHuman 内部
  //   完成 bridge.cancel + cleanupByRequestId + delete pendingHumanInputs[runId]。
  //   UI 端先 dispatch pendingQuestion/clear → 再调本通道；后端失败 → UI 不清，
  //   让用户重试点取消。
  private async handleQuestionCancel(envObj: { params?: unknown }): Promise<unknown> {
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      requestId?: unknown;
      reason?: unknown;
      /** P1：可选；带上来后 cancel 成功即可继续消费该会话的排队消息 */
      sessionId?: unknown;
    };
    if (typeof p.requestId !== 'string' || p.requestId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'question.cancel: requestId required', false),
      };
    }
    const orchestrator = (
      this.runtime as unknown as {
        orchestrator?: {
          cancelHuman?: (i: unknown) => Promise<{ ok: boolean; reason?: string }>;
        };
      }
    ).orchestrator;
    if (!orchestrator?.cancelHuman) {
      return {
        ok: false,
        error: makeError(
          'E_NOT_READY',
          'question.cancel: orchestrator.cancelHuman not available (humanInput bridge 未注入)',
          false,
        ),
      };
    }
    try {
      const result = await orchestrator.cancelHuman({
        requestId: p.requestId,
        ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
      });
      // P1：ask_user 被取消 → 本轮不会再 resume，排队消息现在可以继续派发
      if (result.ok && typeof p.sessionId === 'string' && p.sessionId.length > 0) {
        void this.drainNextPending(p.sessionId as SessionId);
      }
      return {
        ok: result.ok,
        result: { cancelled: result.ok },
      };
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      return {
        ok: false,
        error: makeError('E_INTERNAL', `question.cancel failed: ${msg}`, false),
      };
    }
  }

  // §human-input §cross-restart-recovery：renderer 启动 / 切 session 时调本通道
  //   拉所有仍挂起的 ask_user。返回的 pending 直接进 store.pendingQuestionsBySession。
  //   - sessionId 可选（不传 = 跨 session 全部；传 = 仅该 session）
  //   - 返回的 record 含 requestId / sessionId / runId / questions / createdAt —— 足够 UI
  //     弹 AskUserDialog。
  private handleHumanInputListPending(envObj: { params?: unknown }): unknown {
    if (!this.humanInput) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'humanInput bridge not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
    };
    const sid =
      typeof p.sessionId === 'string' && p.sessionId.length > 0
        ? (p.sessionId as import('@shanhai/contracts').SessionId)
        : undefined;
    try {
      const pending = this.humanInput.listPending(sid);
      return {
        ok: true,
        result: { pending: pending.map((p) => ({ ...p })) },
      };
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      return {
        ok: false,
        error: makeError('E_INTERNAL', `humanInput.listPending failed: ${msg}`, false),
      };
    }
  }

  // ─── 皮肤系统 IPC handlers ──────────────────────────────────────────────

  private requireSkinRepo(): import('@shanhai/storage').SkinRepository {
    if (!this.skinRepo) {
      throw new Error('skinRepo not bound');
    }
    return this.skinRepo;
  }

  private handleSkinList(): unknown {
    try {
      const repo = this.requireSkinRepo();
      const skins = repo.list().map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        isDefault: s.isDefault,
        isActive: s.isActive,
        source: s.source,
        tokens: s.tokens,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      }));
      return { ok: true, result: { skins } };
    } catch (e) {
      return { ok: false, error: makeError('E_INTERNAL', (e as Error).message, false) };
    }
  }

  private handleSkinGet(envObj: { params?: unknown }): unknown {
    try {
      const repo = this.requireSkinRepo();
      const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
        id?: unknown;
      };
      const id = typeof p.id === 'string' ? p.id : '';
      if (!id) return { ok: false, error: makeError('E_INVALID_PARAMS', 'id is required', false) };
      const skin = repo.getById(id);
      if (!skin)
        return { ok: false, error: makeError('E_NOT_FOUND', `skin not found: ${id}`, false) };
      return {
        ok: true,
        result: {
          skin: {
            id: skin.id,
            name: skin.name,
            description: skin.description,
            isDefault: skin.isDefault,
            isActive: skin.isActive,
            source: skin.source,
            tokens: skin.tokens,
            createdAt: skin.createdAt,
            updatedAt: skin.updatedAt,
          },
        },
      };
    } catch (e) {
      return { ok: false, error: makeError('E_INTERNAL', (e as Error).message, false) };
    }
  }

  private handleSkinSave(envObj: { params?: unknown }): unknown {
    try {
      const repo = this.requireSkinRepo();
      const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
        id?: string;
        name?: string;
        description?: string;
        source?: string;
        tokens?: Record<string, string>;
      };
      if (!p.name)
        return { ok: false, error: makeError('E_INVALID_PARAMS', 'name is required', false) };
      if (!p.tokens || typeof p.tokens !== 'object')
        return { ok: false, error: makeError('E_INVALID_PARAMS', 'tokens is required', false) };
      const skin = repo.create({
        id: p.id ?? `skin-${Date.now()}`,
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        source: (p.source as never) ?? 'user',
        tokens: p.tokens,
      });
      return {
        ok: true,
        result: {
          skin: {
            id: skin.id,
            name: skin.name,
            description: skin.description,
            isDefault: skin.isDefault,
            isActive: skin.isActive,
            source: skin.source,
            tokens: skin.tokens,
            createdAt: skin.createdAt,
            updatedAt: skin.updatedAt,
          },
        },
      };
    } catch (e) {
      return { ok: false, error: makeError('E_INTERNAL', (e as Error).message, false) };
    }
  }

  private handleSkinDelete(envObj: { params?: unknown }): unknown {
    try {
      const repo = this.requireSkinRepo();
      const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
        id?: unknown;
      };
      const id = typeof p.id === 'string' ? p.id : '';
      if (!id) return { ok: false, error: makeError('E_INVALID_PARAMS', 'id is required', false) };
      const deleted = repo.delete(id);
      return { ok: true, result: { deleted } };
    } catch (e) {
      return { ok: false, error: makeError('E_INTERNAL', (e as Error).message, false) };
    }
  }

  private handleSkinSetDefault(envObj: { params?: unknown }): unknown {
    try {
      const repo = this.requireSkinRepo();
      const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
        id?: unknown;
      };
      const id = typeof p.id === 'string' ? p.id : '';
      if (!id) return { ok: false, error: makeError('E_INVALID_PARAMS', 'id is required', false) };
      repo.setDefault(id);
      return { ok: true, result: { ok: true } };
    } catch (e) {
      return { ok: false, error: makeError('E_INTERNAL', (e as Error).message, false) };
    }
  }

  private handleSkinSetActive(envObj: { params?: unknown }): unknown {
    try {
      const repo = this.requireSkinRepo();
      const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
        id?: unknown;
      };
      const id = typeof p.id === 'string' ? p.id : '';
      if (!id) return { ok: false, error: makeError('E_INVALID_PARAMS', 'id is required', false) };
      repo.setActive(id);
      return { ok: true, result: { ok: true } };
    } catch (e) {
      return { ok: false, error: makeError('E_INTERNAL', (e as Error).message, false) };
    }
  }

  private handleSkinReset(): unknown {
    try {
      const repo = this.requireSkinRepo();
      repo.clearActive();
      return { ok: true, result: { ok: true } };
    } catch (e) {
      return { ok: false, error: makeError('E_INTERNAL', (e as Error).message, false) };
    }
  }

  async dispose(): Promise<void> {
    if (this.textFlushTimer) {
      clearTimeout(this.textFlushTimer);
      this.textFlushTimer = null;
    }
    if (this.progressFlushTimer) {
      clearTimeout(this.progressFlushTimer);
      this.progressFlushTimer = null;
    }
    // §19 M5-08：清所有 session 订阅 + 释放绑定的 pool 句柄
    for (const [, bucket] of this.subsBySession) {
      for (const [, sub] of bucket) {
        try {
          sub.unsubscribeOrchestrator();
        } catch {
          // ignore
        }
      }
    }
    this.subsBySession.clear();
    // P1：释放排队监听（队列本身随进程结束，不需要落盘）
    for (const [, off] of this.queueWatchers) {
      try {
        off();
      } catch {
        // ignore
      }
    }
    this.queueWatchers.clear();
    this.stopQueueRetryTicker();
  }

  /**
   * §dedupe-fix：renderer 重载（Ctrl+R / dev HMR / 渲染进程崩溃后重建）时清掉
   *   上一代 renderer 遗留的事件订阅路由。
   *
   *   背景：`session.subscribe` 是「每次调用加一条 route」，只有窗口 `closed` 才
   *   dispose。renderer 重载后旧 route 仍指向同一个 webContents，新 renderer 再
   *   subscribe 会让同一个 AgentEvent 被 forward 多次；带 seq 的事件会被 reducer
   *   seqGuard 挡住，不带 seq 的（user.choice.recorded / question.asked / todo.updated
   *   / run.completed）会真的重复下发。
   *
   *   只清订阅路由与增量缓冲，不动 orchestrator / pool / 排队队列 —— 后台 run 继续推进，
   *   新 renderer 会重新走 `session.subscribe` 建立自己的路由，并用 history.load 补齐历史。
   */
  resetRendererSubscriptions(): void {
    for (const [, bucket] of this.subsBySession) {
      for (const [, sub] of bucket) {
        try {
          sub.unsubscribeOrchestrator();
        } catch {
          // §0.1 hard rule 10：单个取消失败不影响整体清理
        }
      }
    }
    this.subsBySession.clear();
    // 跨代 renderer 的增量缓冲直接丢弃：新 renderer 会通过 history.load 拿全量快照。
    this.textBuffers.clear();
    this.reasoningBuffers.clear();
    this.progressBuffer.clear();
  }

  route(env: {
    sessionId: string;
    event: AgentEvent;
    /** docs/PLAN-multi-session-parallel P8：EventStore.seq（透传到 envelope）。 */
    seq?: number;
  }): void {
    const ev = env.event;
    const backpressured =
      !this.sink.isConsumerHealthy() ||
      this.sink.pendingDeltaCount() > PENDING_BACKPRESSER_THRESHOLD;

    switch (ev.kind) {
      case 'text.delta': {
        if (backpressured) return;
        this.bufferText(env.sessionId, ev);
        return;
      }
      case 'reasoning.delta': {
        if (backpressured) return;
        this.bufferReasoning(env.sessionId, ev);
        return;
      }
      case 'tool.call.progress': {
        if (backpressured) return;
        this.bufferProgress(env.sessionId, ev);
        return;
      }
      case 'budget.update': {
        const ratio = ev.report.usageRatio;
        const elapsed = Date.now() - this.budgetLastFlushAt;
        if (
          this.budgetLastFlushAt === 0 ||
          elapsed >= this.budgetMinIntervalMs ||
          Math.abs(ratio - this.budgetLastRatio) > this.budgetSignificantDelta
        ) {
          this.budgetLastFlushAt = Date.now();
          this.budgetLastRatio = ratio;
          this.forward({ sessionId: env.sessionId, event: ev });
        }
        return;
      }
      default:
        this.forward({ sessionId: env.sessionId, event: ev });
        return;
    }
  }

  private bufferText(sessionId: string, ev: AgentEvent): void {
    if (ev.kind !== 'text.delta') return;
    const buf = this.textBuffers.get(ev.messageId) ?? {
      sessionId,
      messageId: ev.messageId,
      runId: ev.runId,
      text: '',
      bytes: 0,
    };
    buf.text += ev.text;
    buf.bytes += Buffer.byteLength(ev.text, 'utf-8');
    // 必须先写回缓冲区再判断阈值：否则超批内容在 flushTextBuffer 里查不到缓冲区，整批被静默丢弃
    this.textBuffers.set(ev.messageId, buf);
    if (buf.bytes >= TEXT_BATCH_MAX_BYTES) {
      this.flushTextBuffer(ev.messageId);
      return;
    }
    if (!this.textFlushTimer) {
      this.textFlushTimer = setTimeout(() => this.flushAllTextBuffers(), this.textBatchMs);
    }
  }

  private flushTextBuffer(messageId: string): void {
    const buf = this.textBuffers.get(messageId);
    if (!buf) return;
    this.textBuffers.delete(messageId);
    if (buf.text.length === 0) return;
    this.forward({
      sessionId: buf.sessionId,
      event: {
        kind: 'text.delta',
        runId: buf.runId,
        messageId: buf.messageId,
        text: buf.text,
      },
    });
  }

  /**
   * §Reasoning-UI：思维链增量按 runId 合并。
   *   之前 reasoning.delta 走到 bufferText 后被 `ev.kind !== 'text.delta'` 静默丢弃
   *   —— renderer 的「思考过程」永远是空的，思考只能靠内联 <think> 文本混在正文里。
   */
  private bufferReasoning(sessionId: string, ev: AgentEvent): void {
    if (ev.kind !== 'reasoning.delta') return;
    const buf = this.reasoningBuffers.get(ev.runId) ?? {
      sessionId,
      runId: ev.runId,
      text: '',
      bytes: 0,
    };
    buf.text += ev.text;
    buf.bytes += Buffer.byteLength(ev.text, 'utf-8');
    this.reasoningBuffers.set(ev.runId, buf);
    if (buf.bytes >= TEXT_BATCH_MAX_BYTES) {
      this.flushReasoningBuffer(ev.runId);
      return;
    }
    if (!this.textFlushTimer) {
      this.textFlushTimer = setTimeout(() => this.flushAllTextBuffers(), this.textBatchMs);
    }
  }

  private flushReasoningBuffer(runId: string): void {
    const buf = this.reasoningBuffers.get(runId);
    if (!buf) return;
    this.reasoningBuffers.delete(runId);
    if (buf.text.length === 0) return;
    this.forward({
      sessionId: buf.sessionId,
      event: { kind: 'reasoning.delta', runId: buf.runId, text: buf.text },
    });
  }

  private flushAllTextBuffers(): void {
    this.textFlushTimer = null;
    for (const [messageId] of this.textBuffers) {
      this.flushTextBuffer(messageId);
    }
    for (const [runId] of this.reasoningBuffers) {
      this.flushReasoningBuffer(runId);
    }
  }

  private bufferProgress(sessionId: string, ev: AgentEvent): void {
    if (ev.kind !== 'tool.call.progress') return;
    if (ev.event.type !== 'partial_output' || !ev.event.text) return;
    const cur = this.progressBuffer.get(ev.toolCallId) ?? {
      sessionId,
      toolCallId: ev.toolCallId,
      partialOutput: '',
      bytes: 0,
    };
    const newText = cur.partialOutput + ev.event.text;
    let bytes = Buffer.byteLength(newText, 'utf-8');
    if (bytes > this.partialOutputMaxBytes) {
      const truncated = newText.slice(-this.partialOutputMaxBytes);
      const omitted = newText.length - truncated.length;
      cur.partialOutput = `...[truncated ${omitted} bytes]...${truncated}`;
      bytes = this.partialOutputMaxBytes;
    } else {
      cur.partialOutput = newText;
    }
    cur.bytes = bytes;
    this.progressBuffer.set(ev.toolCallId, cur);
    if (!this.progressFlushTimer) {
      this.progressFlushTimer = setTimeout(() => this.flushAllProgress(), this.progressBatchMs);
    }
  }

  private flushAllProgress(): void {
    this.progressFlushTimer = null;
    // §13.3：100ms 窗口内合并的 partial_output 必须真的下发，否则工具流式输出全部丢失
    const pending = [...this.progressBuffer.values()];
    this.progressBuffer.clear();
    for (const state of pending) {
      if (state.partialOutput.length === 0) continue;
      this.forward({
        sessionId: state.sessionId,
        event: {
          kind: 'tool.call.progress',
          toolCallId: state.toolCallId,
          event: { type: 'partial_output', text: state.partialOutput },
        },
      });
    }
  }

  private forward(env: {
    sessionId: string;
    event: AgentEvent;
    /** docs/PLAN-multi-session-parallel P8：EventStore.seq → IpcEventEnvelope.seq。 */
    seq?: number;
  }): void {
    this.sink.send({
      channel: 'shanhai.event',
      sessionId: env.sessionId,
      event: env.event,
      at: new Date().toISOString(),
      ...(typeof env.seq === 'number' ? { seq: env.seq } : {}),
    } as Parameters<RouterSink['send']>[0]);
  }

  // ───── §19 M5-09 / ADR-0046：会话历史管理 5 channel 私有方法 ─────

  private handleSessionHistoryList(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      projectKey?: string;
      includeArchived?: boolean;
      limit?: number;
      titleContains?: string;
    };
    try {
      const sessions = this.history.list({
        ...(p.projectKey !== undefined ? { projectKey: p.projectKey } : {}),
        ...(p.includeArchived !== undefined ? { includeArchived: p.includeArchived } : {}),
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
        ...(p.titleContains !== undefined ? { titleContains: p.titleContains } : {}),
      });
      return { ok: true, result: { sessions } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `session.history.list failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  /**
   * §P2-C — 拉指定 session 的 events + meta（renderer 重启恢复 / 切到历史会话）。
   *   * sessionId 必填
   *   * limit 缺省 1000，硬上限 5000
   *   * fromSeq 缺省 0（增量同步用）
   *   * 失败 / meta 缺失 → 仍返 events（meta=null）；eventStore 缺失 → 返 { events:[], lastSeq:0, meta:null }
   */
  private handleSessionHistoryLoad(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
      limit?: number;
      fromSeq?: number;
      mode?: unknown;
    };
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.history.load: sessionId required', false),
      };
    }
    const opts: { fromSeq?: number; limit?: number; mode?: 'full' | 'summary' } = {};
    if (typeof p.limit === 'number' && p.limit > 0) opts.limit = p.limit;
    if (typeof p.fromSeq === 'number' && p.fromSeq >= 0) opts.fromSeq = p.fromSeq;
    // §Run-process：mode='summary' → 主进程裁掉思维链 / 工具输出明细，
    //   只回正文 + 摘要计数；明细等用户点开折叠块时按 runId 单独拉。
    if (p.mode === 'summary') opts.mode = 'summary';
    try {
      // §P2.6 §orphan-run：外部进程（AgentHub 托管 worker）被杀后只剩 run.started，
      //   先补终态再回放，否则侧栏/聊天头会一直显示「执行中」且停止按钮无效。
      this.closeOrphanRuns(p.sessionId as SessionId);
      const r = this.history.loadSessionWithMeta(p.sessionId as SessionId, opts);
      return {
        ok: true,
        result: {
          sessionId: p.sessionId,
          events: r.events,
          lastSeq: r.lastSeq,
          meta: r.meta,
          ...(r.runSummaries !== undefined ? { runSummaries: r.runSummaries } : {}),
        },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `session.history.load failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  /**
   * §Run-process — 拉单个 run 的「运行过程」明细（思考全文 + 工具结果）。
   *
   *   用户点开折叠块时才调；走 idx_event_run 索引 → 与会话总长度无关。
   *   history 未注入 → E_NOT_READY（向后兼容，与其它 session.history.* 一致）。
   */
  private handleSessionRunProcess(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
      runId?: unknown;
    };
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.run.process: sessionId required', false),
      };
    }
    if (typeof p.runId !== 'string' || p.runId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.run.process: runId required', false),
      };
    }
    try {
      const detail = this.history.loadRunProcess(p.sessionId as SessionId, p.runId);
      return {
        ok: true,
        result: {
          sessionId: p.sessionId,
          runId: p.runId,
          // §Run-process-simplify：只回原始事件；装配由 renderer reducer 做。
          events: detail.events,
        },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `session.run.process failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  // ───── 一轮输入的回退点（文件 + 提示词） ────────────────────────────

  /**
   * TurnCheckpointService 的鸭子类型句柄。
   *   - 老版本 runtime / 单测 fake runtime 可能没有该字段 → 返回 null，IPC 返 E_NOT_READY。
   *   - 避免 ipc-router 在运行时 import 整个 @shanhai/kernel barrel（拉原生 sqlite）。
   */
  private checkpointService(): {
    list(sessionId: SessionId): import('@shanhai/contracts').TurnCheckpointView[];
    plan(
      sessionId: SessionId,
      checkpointId: string,
    ): Promise<import('@shanhai/contracts').CheckpointPlanView>;
    rollback(input: {
      sessionId: SessionId;
      checkpointId: string;
      confirm: boolean;
      force?: boolean;
    }): Promise<import('@shanhai/contracts').CheckpointRollbackView>;
    /** 方案 B：取提问点锚点里保存的 resume payload（messageLog 等，不回传 renderer） */
    loadAskAnchorPayload?(sessionId: SessionId, checkpointId: string): AskAnchorPayloadLike | null;
    purgeSession(sessionId: SessionId): Promise<void>;
  } | null {
    const svc = (
      this.runtime as unknown as {
        turnCheckpoints?: {
          list?: unknown;
          plan?: unknown;
          rollback?: unknown;
        };
      }
    ).turnCheckpoints;
    if (!svc || typeof svc.list !== 'function' || typeof svc.plan !== 'function') return null;
    if (typeof svc.rollback !== 'function') return null;
    return svc as never;
  }

  private handleCheckpointList(envObj: { params?: unknown }): unknown {
    const svc = this.checkpointService();
    if (!svc) {
      return { ok: false, error: makeError('E_NOT_READY', '回退点服务未装配', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
    };
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'checkpoint.list: sessionId required', false),
      };
    }
    try {
      return { ok: true, result: { checkpoints: svc.list(p.sessionId as SessionId) } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_CHECKPOINT_RESTORE_FAILED',
          `checkpoint.list failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  private async handleCheckpointPlan(envObj: { params?: unknown }): Promise<unknown> {
    const svc = this.checkpointService();
    if (!svc) {
      return { ok: false, error: makeError('E_NOT_READY', '回退点服务未装配', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
      checkpointId?: unknown;
    };
    if (typeof p.sessionId !== 'string' || typeof p.checkpointId !== 'string') {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'checkpoint.plan: sessionId + checkpointId required',
          false,
        ),
      };
    }
    try {
      const plan = await svc.plan(p.sessionId as SessionId, p.checkpointId);
      return { ok: true, result: plan };
    } catch (e) {
      return { ok: false, error: checkpointErrorOf(e) };
    }
  }

  private async handleCheckpointRollback(envObj: { params?: unknown }): Promise<unknown> {
    const svc = this.checkpointService();
    if (!svc) {
      return { ok: false, error: makeError('E_NOT_READY', '回退点服务未装配', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
      checkpointId?: unknown;
      confirm?: unknown;
      force?: unknown;
    };
    if (typeof p.sessionId !== 'string' || typeof p.checkpointId !== 'string') {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'checkpoint.rollback: sessionId + checkpointId required',
          false,
        ),
      };
    }
    if (p.confirm !== true) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'checkpoint.rollback: 必须由用户在确认弹窗显式确认（confirm=true）',
          false,
        ),
      };
    }
    try {
      const result = await svc.rollback({
        sessionId: p.sessionId as SessionId,
        checkpointId: p.checkpointId,
        confirm: true,
        ...(p.force === true ? { force: true } : {}),
      });
      // 方案 B：回退到提问点 —— 不启动 run，而是重新注册挂起请求并再弹一次问题卡片。
      //   用户重新作答后由 question.answer → resumeHuman 正常续跑。
      if (result.kind === 'ask') {
        const requestId = await this.reopenAskQuestion(p.sessionId as SessionId, p.checkpointId);
        if (requestId && result.question) {
          result.question = { ...result.question, requestId };
        } else {
          // 重新发问失败：不留一张 requestId 为空的死卡（用户可再次点击该回退点重试）
          delete result.question;
        }
      }
      return { ok: true, result };
    } catch (e) {
      return { ok: false, error: checkpointErrorOf(e) };
    }
  }

  /**
   * 方案 B：把提问点锚点里保存的 messageLog 等交给 orchestrator 重新挂起、重新发问。
   *   返回新的 requestId；失败（锚点缺失 / bridge 未装配 / 会话仍在跑）返回 null。
   */
  private async reopenAskQuestion(
    sessionId: SessionId,
    checkpointId: string,
  ): Promise<string | null> {
    const payload =
      this.checkpointService()?.loadAskAnchorPayload?.(sessionId, checkpointId) ?? null;
    if (!payload) {
      // eslint-disable-next-line no-console
      console.warn('[ipc] checkpoint.rollback: ask anchor payload missing, skip reopen');
      return null;
    }
    const orchestrator = (
      this.runtime as unknown as {
        orchestrator?: {
          reopenQuestion?: (input: {
            sessionId: SessionId;
            runId: RunId;
            toolCallId: string;
            llmToolCallId: string;
            questions: import('@shanhai/contracts').HumanInputQuestion[];
            messageLog: import('@shanhai/contracts').LlmMessage[];
          }) => Promise<{ requestId: string } | null>;
        };
      }
    ).orchestrator;
    if (!orchestrator || typeof orchestrator.reopenQuestion !== 'function') return null;
    try {
      const r = await orchestrator.reopenQuestion({
        sessionId,
        runId: payload.runId,
        toolCallId: payload.pendingToolCallId,
        llmToolCallId: payload.llmToolCallId,
        questions: payload.questions,
        messageLog: payload.messageLog,
      });
      return r?.requestId ?? null;
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[ipc] checkpoint.rollback: reopenQuestion failed:', e);
      return null;
    }
  }

  // §human-input §cross-restart-recovery：写「用户选项」message 到 message 表。
  //   kernel resumeHuman 提交答案成功后调本通道 —— 让 renderer 重启 / 切 session
  //   时能通过 history.load 拉到 user_choice message 并在主对话气泡里回显。
  //
  //   设计取舍：kernel 端不直连 SQLite（§3.2 DI 保持 desktop 为唯一 main 进程），
  //   而是通过 IPC 走 main 进程的 history 服务（已注入 runtime）。
  //   kernel 端 duck-type 调 api.invoke（与现有 question.answer / question.cancel 同型）。
  private handleSessionHistoryAppendUserChoice(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'history not bound', false),
      };
    }
    // §3.2 duck-type：runtime 注入的 history 必须实现 appendUserChoice（kernel 包了）。
    const history = this.history as unknown as {
      appendUserChoice?: (
        sessionId: import('@shanhai/contracts').SessionId,
        questions: readonly import('@shanhai/contracts').UserQuestion[],
        answers: Readonly<Record<string, string>>,
        runId: import('@shanhai/contracts').RunId,
        at: import('@shanhai/contracts').IsoTimestamp,
      ) => number;
    };
    if (typeof history.appendUserChoice !== 'function') {
      return {
        ok: false,
        error: makeError(
          'E_NOT_IMPLEMENTED',
          'session.history.appendUserChoice: runtime 注入的 history service 未实现此方法（kernel 与 desktop 版本不匹配）',
          false,
        ),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: unknown;
      requestId?: unknown;
      questions?: unknown;
      answers?: unknown;
      runId?: unknown;
    };
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'session.history.appendUserChoice: sessionId required',
          false,
        ),
      };
    }
    if (typeof p.requestId !== 'string' || p.requestId.length === 0) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'session.history.appendUserChoice: requestId required',
          false,
        ),
      };
    }
    if (typeof p.runId !== 'string' || p.runId.length === 0) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'session.history.appendUserChoice: runId required',
          false,
        ),
      };
    }
    if (!Array.isArray(p.questions) || p.questions.length === 0) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'session.history.appendUserChoice: questions[] required',
          false,
        ),
      };
    }
    if (!p.answers || typeof p.answers !== 'object') {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'session.history.appendUserChoice: answers (object) required',
          false,
        ),
      };
    }
    try {
      const seq = history.appendUserChoice(
        p.sessionId as import('@shanhai/contracts').SessionId,
        p.questions as readonly import('@shanhai/contracts').UserQuestion[],
        p.answers as Record<string, string>,
        p.runId as import('@shanhai/contracts').RunId,
        new Date().toISOString() as import('@shanhai/contracts').IsoTimestamp,
      );
      return {
        ok: true,
        result: { appended: true, seq, requestId: p.requestId },
      };
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      return {
        ok: false,
        error: makeError('E_INTERNAL', `session.history.appendUserChoice failed: ${msg}`, false),
      };
    }
  }

  private handleSessionHistorySearch(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      query?: string;
      caseInsensitive?: boolean;
      maxResults?: number;
      projectKey?: string;
      messagesOnly?: boolean;
    };
    if (!p.query || p.query.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.history.search: query required', false),
      };
    }
    try {
      const r = this.history.search({
        query: p.query,
        ...(p.caseInsensitive !== undefined ? { caseInsensitive: p.caseInsensitive } : {}),
        ...(p.maxResults !== undefined ? { maxResults: p.maxResults } : {}),
        ...(p.projectKey !== undefined ? { projectKey: p.projectKey } : {}),
        ...(p.messagesOnly !== undefined ? { messagesOnly: p.messagesOnly } : {}),
      });
      return { ok: true, result: { hits: r.hits, sessionIds: r.sessionIds } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          `session.history.search failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  private handleSessionTagsSet(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: string;
      tags?: readonly string[];
    };
    if (!p.sessionId) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.tags.set: sessionId required', false),
      };
    }
    try {
      const tags = this.history.setTags(p.sessionId as SessionId, p.tags ?? []);
      return {
        ok: true,
        result: { sessionId: p.sessionId, tags: tags as readonly string[] },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `session.tags.set failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  private handleSessionArchive(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: string;
      archived?: boolean;
    };
    if (!p.sessionId) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.archive: sessionId required', false),
      };
    }
    try {
      const archived = p.archived !== false; // 缺省 true
      this.history.setArchived(p.sessionId as SessionId, archived);
      return { ok: true, result: { sessionId: p.sessionId, archived } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `session.archive failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  private handleSessionExport(envObj: { params?: unknown }): unknown {
    if (!this.history) {
      return { ok: false, error: makeError('E_NOT_READY', 'history not bound', false) };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      sessionId?: string;
      format?: 'json' | 'markdown';
    };
    if (!p.sessionId) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'session.export: sessionId required', false),
      };
    }
    const format: 'json' | 'markdown' = p.format === 'markdown' ? 'markdown' : 'json';
    try {
      if (format === 'markdown') {
        const r = this.history.exportMarkdown(p.sessionId as SessionId);
        return {
          ok: true,
          result: {
            sessionId: p.sessionId,
            exportedAt: new Date().toISOString(),
            format: 'markdown' as const,
            markdown: r.markdown,
            eventCount: r.eventCount,
            byteSize: r.byteSize,
          },
        };
      }
      const r = this.history.exportJson(p.sessionId as SessionId);
      return {
        ok: true,
        result: {
          sessionId: p.sessionId,
          exportedAt: new Date().toISOString(),
          format: 'json' as const,
          json: r.json,
          eventCount: r.eventCount,
          byteSize: r.byteSize,
        },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `session.export failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  // ───── §19 M5-18 / ADR-0048：仪表盘 v2 4 channel 私有方法 ─────
  //   v2 设计范围（§0.1 hard rule 9 单卡做窄）：三聚合按窗口聚合全局；不做 sessionId/runId
  //   过滤。Per-session / per-run 视图属 §14.2.2"本 run / 本会话"卡片，依赖按 session/run 维度的
  //   透视表 → 留 v3（按 run / session GROUP BY 用法扩 UsageRepository）。
  //   当前 v2 满足 SPEC §14.2.2 的按 role 堆叠柱状 / 按模型分组表格 / 缓存命中率折线 / 预算条
  //   + 熔断状态四个核心展示，dashboard 调用方按今日 / 本月 / 总 计 三个时间窗口出图。

  private handleUsageByRole(envObj: { params?: unknown }): unknown {
    if (!this.usage) {
      return { ok: false, error: makeError('E_NOT_READY', 'usage repo not bound', false) };
    }
    const p = parseUsageWindowParams(envObj);
    if (!p.ok) return { ok: false, error: p.error };
    const { from, to } = p;
    const rows = this.usage.byRole({ from, to });
    return {
      ok: true,
      result: {
        rows: rows.map(toUsageByRoleView),
        windowStart: from,
        windowEnd: to,
      } satisfies UsageByRoleResult,
    };
  }

  private handleUsageByModel(envObj: { params?: unknown }): unknown {
    if (!this.usage) {
      return { ok: false, error: makeError('E_NOT_READY', 'usage repo not bound', false) };
    }
    const p = parseUsageWindowParams(envObj);
    if (!p.ok) return { ok: false, error: p.error };
    const { from, to } = p;
    const rows = this.usage.byModel({ from, to });
    return {
      ok: true,
      result: {
        rows: rows.map(toUsageByModelView),
        windowStart: from,
        windowEnd: to,
      } satisfies UsageByModelResult,
    };
  }

  private handleUsageCacheHitSeries(envObj: { params?: unknown }): unknown {
    if (!this.usage) {
      return { ok: false, error: makeError('E_NOT_READY', 'usage repo not bound', false) };
    }
    const p = parseUsageWindowParams(envObj);
    if (!p.ok) return { ok: false, error: p.error };
    const { from, to } = p;
    const points = this.usage.cacheHitSeries({ from, to });
    return {
      ok: true,
      result: {
        points: points.map(toCacheHitPointView),
        windowStart: from,
        windowEnd: to,
      } satisfies CacheHitSeriesResult,
    };
  }

  // §C-rightpane-session-agg：右栏「本会话」聚合 — sessionAggregate
  //   - 必须有 sessionId（参数校验；缺 -> E_INVALID）
  //   - usage 没绑定 -> E_NOT_READY（向后兼容）
  private handleUsageSessionAggregate(envObj: { params?: unknown }): unknown {
    if (!this.usage) {
      return { ok: false, error: makeError('E_NOT_READY', 'usage repo not bound', false) };
    }
    const sid = parseSessionIdParam(envObj.params);
    if (sid === null) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'sessionAggregate requires {sessionId} string', false),
      };
    }
    const agg = this.usage.sessionAggregate(sid);
    return {
      ok: true,
      result: {
        sessionId: sid as SessionId,
        aggregate: agg,
      } satisfies SessionAggregateResult,
    };
  }

  // §C-rightpane-session-agg：右栏「本会话」缓存命中率
  //   - sessionId 必填（缺 -> E_INVALID）
  //   - 该 sid 无任何 usage_record -> hit=null（合法空态，UI 显示「—」）
  private handleUsageSessionCacheHit(envObj: { params?: unknown }): unknown {
    if (!this.usage) {
      return { ok: false, error: makeError('E_NOT_READY', 'usage repo not bound', false) };
    }
    const sid = parseSessionIdParam(envObj.params);
    if (sid === null) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'sessionCacheHit requires {sessionId} string', false),
      };
    }
    const hit = this.usage.sessionCacheHit(sid);
    return {
      ok: true,
      result: {
        sessionId: sid as SessionId,
        hit,
      } satisfies SessionCacheHitResult,
    };
  }

  // §Cache-diag / P1：本会话「逐次 LLM 请求」的缓存命中明细。
  //   - sessionId 必填（缺 -> E_BAD_REQUEST）
  //   - 无记录 → points=[]（合法空态，UI 显示「暂无数据」）
  //   - 每点含 coverageRatio（覆盖率）+ prevPromptTokens / isChainBreak（断链）+ isColdStart
  private handleUsageSessionCacheHitRequests(envObj: { params?: unknown }): unknown {
    if (!this.usage) {
      return { ok: false, error: makeError('E_NOT_READY', 'usage repo not bound', false) };
    }
    const sid = parseSessionIdParam(envObj.params);
    if (sid === null) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'sessionCacheHitRequests requires {sessionId} string',
          false,
        ),
      };
    }
    const rows = this.usage.sessionCacheHitByRequest(sid);
    return {
      ok: true,
      result: {
        sessionId: sid as SessionId,
        points: rows.map((r) => ({
          seq: r.seq,
          at: r.at,
          runId: r.runId,
          promptTokens: r.promptTokens,
          cachedTokens: r.cachedTokens,
          cacheableTokens: r.cacheableTokens,
          coverageRatio: r.coverageRatio,
          prevPromptTokens: r.prevPromptTokens,
          isChainBreak: r.isChainBreak,
          isColdStart: r.isColdStart,
        })),
      } satisfies SessionCacheHitRequestsResult,
    };
  }

  private handleUsageBudgetStatus(): unknown {
    if (!this.usage || !this.globalCostCap) {
      return {
        ok: false,
        error: makeError(
          'E_NOT_READY',
          'usage / globalCostCap not bound (required for budgetStatus)',
          false,
        ),
      };
    }
    const now = new Date();
    const cap = this.globalCostCap.check(this.usage, now);
    const view: BudgetStatusResult['status'] = {
      allowed: cap.allowed,
      scope: cap.scope,
      usedCostUsd: cap.usedCostUsd,
      capCostUsd: cap.capCostUsd,
      remainingUsd: cap.remainingUsd,
      reason: cap.reason,
      dailyUsedCostUsd: cap.daily.totalCostUsd,
      dailyCapCostUsd: this.globalCostCap.getDailyCap(),
      monthlyUsedCostUsd: cap.monthly.totalCostUsd,
      monthlyCapCostUsd: this.globalCostCap.getMonthlyCap(),
      asOfIsoTimestamp: now.toISOString(),
    };
    return { ok: true, result: { status: view } satisfies BudgetStatusResult };
  }

  // ─── §19 M5-17 / ADR-0051 Trace 浏览器 ────────────────────────────────────

  /** shanhai.trace.query：按 runId / sessionId / traceId 拉 span 列表 */
  private handleTraceQuery(envObj: { params?: unknown }): unknown {
    if (!this.traceRepository) {
      return {
        ok: false,
        error: makeError(
          'E_NOT_READY',
          'traceRepository not bound (required for trace.query)',
          false,
        ),
      };
    }
    const params = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      runId?: string;
      sessionId?: string;
      traceId?: string;
      limit?: number;
    };
    let spans: TraceSpanSummary[];
    if (params.runId) {
      spans = this.traceRepository.queryByRun(params.runId as RunId, {
        ...(params.limit ? { limit: params.limit } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId as SessionId } : {}),
      });
    } else if (params.traceId) {
      spans = this.traceRepository.queryByTraceId(params.traceId, {
        ...(params.limit ? { limit: params.limit } : {}),
      });
    } else {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'trace.query requires runId or traceId', false),
      };
    }
    // §15.2 §3841 隐私：list 不返 attrs/events（仅元数据），符合视图层 SpanView
    const limit = Math.min(Math.max(params.limit ?? 500, 1), 5000);
    const views: SpanView[] = spans.map((s) => ({
      id: s.id,
      parentId: s.parentId,
      // §12.1 列允许 NULL（旧 schema 兼容），但 §15.2 §3817 字面 traceId 必填：
      //   null → fallback span.id（顶层 span 的常规情况）
      traceId: s.traceId ?? s.id,
      name: s.name,
      kind: s.kind,
      startedAt: s.startedAt,
      durationMs: s.durationMs,
      status: s.status,
      tokens: null, // §15.2 §3841 列表不含 tokens（避免泄露 cost 字段）
      costUsd: null,
      sessionId: s.sessionId,
      runId: s.runId,
    }));
    const result: TraceListResult = {
      spans: views,
      truncated: spans.length >= limit,
    };
    return { ok: true, result };
  }

  /** shanhai.trace.get：按 id 拉单条 span 完整（含 attrs / events / tokens） */
  private handleTraceGet(envObj: { params?: unknown }): unknown {
    if (!this.traceRepository) {
      return {
        ok: false,
        error: makeError(
          'E_NOT_READY',
          'traceRepository not bound (required for trace.get)',
          false,
        ),
      };
    }
    const params = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      id?: string;
    };
    if (!params.id) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'trace.get requires id', false),
      };
    }
    const span = this.traceRepository.getById(params.id);
    const result: TraceGetResult = { span };
    return { ok: true, result };
  }

  // ───── §19 M4-09 / ADR-0052：Skills 加载器 4 channel 私有方法 ─────
  //
  //   channel 均走 SkillsLoaderRuntime 内的同一实例（§3.2 DI 通过 RouterOptions.skillsLoader 注入）；
  //   未注入时返 E_NOT_READY（向后兼容）。
  //   shanhai.skills.reload：DeepSeek Harness 语义 —— 手动重新扫描目录（新增 / 修改免重启）。

  /** 把 catalogView 映射成 IPC 视图（catalog / reload 共用） */
  private buildSkillsCatalog(origin?: SkillOrigin): {
    skills: SkillCatalogView[];
    totalCount: number;
    activatedCount: number;
  } {
    const all = this.skillsLoader?.catalogView() ?? [];
    const filtered = origin ? all.filter((s) => s.origin === origin) : all;
    const skills: SkillCatalogView[] = filtered.map((s) => ({
      name: s.name,
      origin: s.origin,
      displayName: s.displayName,
      description: s.description,
      ...(s.whenToUse ? { whenToUse: s.whenToUse } : {}),
      ...(s.whenNotToUse ? { whenNotToUse: s.whenNotToUse } : {}),
      ...(s.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
      ...(s.userInvocable === false ? { userInvocable: false } : {}),
      ...(s.resourceCount !== undefined ? { resourceCount: s.resourceCount } : {}),
      triggers: s.triggers,
      activated: s.activated,
      disabled: s.disabled,
      source: s.source,
    }));
    return {
      skills,
      totalCount: skills.length,
      activatedCount: skills.filter((s) => s.activated).length,
    };
  }

  /** shanhai.skills.catalog：列出全部 skill（按 origin 过滤可选） */
  private handleSkillsCatalog(envObj: { params?: unknown }): unknown {
    if (!this.skillsLoader) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'skills loader not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      origin?: SkillOrigin;
    };
    return { ok: true, result: this.buildSkillsCatalog(p.origin) };
  }

  /** shanhai.skills.reload：重新扫描磁盘 + 返回最新 catalog / 诊断 */
  private async handleSkillsReload(envObj: { params?: unknown }): Promise<unknown> {
    if (!this.skillsLoader) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'skills loader not bound', false),
      };
    }
    await this.skillsLoader.reload();
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      origin?: SkillOrigin;
    };
    const result: SkillsReloadResult = {
      ...this.buildSkillsCatalog(p.origin),
      diagnostics: this.skillsLoader.diagnostics().map((d) => ({
        path: d.path,
        code: d.code,
        message: d.message,
      })),
    };
    return { ok: true, result };
  }

  /** shanhai.skills.activate：激活 skill 并返完整内容 */
  private handleSkillsActivate(envObj: { params?: unknown }): unknown {
    if (!this.skillsLoader) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'skills loader not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      name?: string;
    };
    if (!p.name || typeof p.name !== 'string') {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'skills.activate requires name (string)', false),
      };
    }
    const skill = this.skillsLoader.activate(p.name);
    if (!skill) {
      return { ok: true, result: { skill: null } };
    }
    const view: SkillActivatedView = {
      name: skill.name,
      displayName: skill.displayName,
      origin: skill.origin,
      instructions: skill.instructions,
      triggers: skill.triggers,
      ...(skill.allowedTools ? { allowedTools: skill.allowedTools } : {}),
      ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
      ...(skill.whenNotToUse ? { whenNotToUse: skill.whenNotToUse } : {}),
      ...(skill.disableModelInvocation === true ? { disableModelInvocation: true } : {}),
      ...(skill.userInvocable === false ? { userInvocable: false } : {}),
      ...(skill.directory.length > 0 ? { directory: skill.directory } : {}),
      ...(skill.resources.length > 0 ? { resources: skill.resources } : {}),
      source: skill.source,
    };
    return { ok: true, result: { skill: view } };
  }

  /** shanhai.skills.deactivate：取消激活 */
  private handleSkillsDeactivate(envObj: { params?: unknown }): unknown {
    if (!this.skillsLoader) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'skills loader not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      name?: string;
    };
    if (!p.name || typeof p.name !== 'string') {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'skills.deactivate requires name (string)', false),
      };
    }
    const wasActivated = this.skillsLoader.isActivated(p.name);
    this.skillsLoader.deactivate(p.name);
    return { ok: true, result: { deactivated: wasActivated } };
  }

  /**
   * shanhai.skills.disable：用户显式禁用 skill。
   *   §19 M4-09 修复：禁用优先级高于激活 —— 禁用后模型完全不可见 / 不可 load /
   *   classifier 不再匹配 / 斜杠命令不可用；禁用同时取消激活。
   */
  private handleSkillsDisable(envObj: { params?: unknown }): unknown {
    if (!this.skillsLoader) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'skills loader not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      name?: string;
    };
    if (!p.name || typeof p.name !== 'string') {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'skills.disable requires name (string)', false),
      };
    }
    const disabled = this.skillsLoader.disable(p.name);
    return { ok: true, result: { disabled } };
  }

  /**
   * shanhai.skills.enable：解除禁用（恢复为「未激活」）。
   *   注意：解除禁用 ≠ 激活；用户仍需点「激活」才能让模型使用。
   */
  private handleSkillsEnable(envObj: { params?: unknown }): unknown {
    if (!this.skillsLoader) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'skills loader not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      name?: string;
    };
    if (!p.name || typeof p.name !== 'string') {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'skills.enable requires name (string)', false),
      };
    }
    const enabled = this.skillsLoader.enable(p.name);
    return { ok: true, result: { enabled } };
  }

  // ───── §19 M4-11 / ADR-0054：Slash 命令 invoke（builtin / skill） ─────
  //
  //   §14.6 / §9.8：slash.invoke 路由 SlashCommandRegistry.invoke(line)
  //   注入 slashRegistry 后可用；不注入时返 E_NOT_READY（向后兼容）
  //   refresh / prompt hint 透传给 renderer 触发 UI 副作用（reload / modal）
  private async handleSlashInvoke(envObj: { params?: unknown }): Promise<unknown> {
    if (!this.slashRegistry) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'slash registry not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      line?: string;
      sessionId?: string;
    };
    if (!p.line || typeof p.line !== 'string') {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'slash.invoke: line (string) required', false),
      };
    }
    try {
      const r = await this.slashRegistry.invoke(p.line);
      return {
        ok: true,
        result: {
          text: r.text,
          ...(r.refresh !== undefined && r.refresh !== null ? { refresh: r.refresh } : {}),
          ...(r.prompt !== undefined && r.prompt !== null ? { prompt: r.prompt } : {}),
        },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `slash.invoke failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  // ───── §19 M3-01 / ADR-0056：channel 状态（embedding / vector / semantic + 降级原因） ─────
  //
  //   §5.6.4 三向校验缺失 / §18.3 原生模块缺失 / §6 「降级原则」场景下，
  //   renderer 状态栏可见「向量检索已降级为 cosine-js」等提示。
  //
  //   走 runtime.channelStatus 直接读——runtime 必有，无需 RouterOptions 注入。
  private handleCapabilitiesStatus(): {
    ok: boolean;
    result?: import('@shanhai/contracts').CapabilitiesStatusResult;
  } {
    const status = this.runtime.channelStatus;
    return {
      ok: true,
      result: {
        status,
        asOfIsoTimestamp: new Date().toISOString() as never,
      },
    };
  }

  // ───── §19 M3-02 v2 / ADR-0060：API embedding 用户同意 ─────
  //
  //   §15.5 / §0.10 守门：consent 落盘后由 desktop main.ts 经 IPC 暴露，
  //   renderer 不得直接写文件系统。3 channel 全部走 storage/src/consent：
  //     - check：读 `<dataDir>/embeddings/consent.json` 中 api-embedding 记录；
  //       granted=true → 返 record；否则 record=NULL。
  //     - grant：原子写 consent.json；caller 已显示 PrivacyConsentDialog。
  //     - revoke：从 consent.json 删除 api-embedding key（用户主动关 API）。
  //
  //   未注入 dataDir 时 3 条 channel 返 E_NOT_READY（向后兼容；§3.2 分层）。

  /** shanhai.embedding.consent.check：返回当前 api-embedding 同意状态 + record */
  private handleEmbeddingConsentCheck(): {
    ok: boolean;
    result?: EmbeddingConsentCheckResult;
    error?: { code: string; userMessage: string; retryable: boolean };
  } {
    if (!this.dataDir) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'consent store dataDir not bound', false),
      };
    }
    try {
      const file = readConsent(this.dataDir);
      const rec = file.consents[EmbeddingConsentKindConst.API_EMBEDDING];
      const granted = rec !== undefined && rec.granted === true;
      return {
        ok: true,
        result: {
          granted,
          record: granted && rec ? rec : null,
          asOfIsoTimestamp: new Date().toISOString() as never,
        },
      };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `embedding.consent.check failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  /** shanhai.embedding.consent.grant：原子写 consent.json（caller = PrivacyConsentDialog onAgree） */
  private handleEmbeddingConsentGrant(envObj: { params?: unknown }): {
    ok: boolean;
    result?: EmbeddingConsentGrantResult;
    error?: { code: string; userMessage: string; retryable: boolean };
  } {
    if (!this.dataDir) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'consent store dataDir not bound', false),
      };
    }
    const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
      endpoint?: string | null;
      purpose?: string | null;
      grantedAt?: string;
    };
    const record: ConsentRecord = {
      granted: true,
      grantedAt: p.grantedAt ?? new Date().toISOString(),
      endpoint: typeof p.endpoint === 'string' ? p.endpoint : null,
      purpose: typeof p.purpose === 'string' ? p.purpose : null,
    };
    try {
      writeConsent(this.dataDir, record);
      // 触发 hasApiEmbeddingConsent 同步校验，避免 schema 漂移
      const verified = hasApiEmbeddingConsent(this.dataDir);
      if (!verified) {
        return {
          ok: false,
          error: makeError(
            'E_INTERNAL',
            'embedding.consent.grant: post-write verification failed',
            false,
          ),
        };
      }
      return { ok: true, result: { record } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `embedding.consent.grant failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  /** shanhai.embedding.consent.revoke：从 consent.json 删除 api-embedding key */
  private handleEmbeddingConsentRevoke(): {
    ok: boolean;
    result?: EmbeddingConsentRevokeResult;
    error?: { code: string; userMessage: string; retryable: boolean };
  } {
    if (!this.dataDir) {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'consent store dataDir not bound', false),
      };
    }
    try {
      revokeConsent(this.dataDir);
      return { ok: true, result: { revoked: true } };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `embedding.consent.revoke failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  // ─── §19 M4-04 / ADR-0062 MCP 管理 UI 8 channel handler ──────────────────

  private requireMcpBridge():
    | {
        ready: true;
        bridge: import('@shanhai/plugins').McpBridge;
        dataDir: string;
        cfgFile: McpConfigFile;
      }
    | { ready: false; error: { code: string; userMessage: string; retryable: boolean } } {
    if (!this.mcpBridge || !this.dataDir) {
      return {
        ready: false,
        error: makeError('E_NOT_READY', 'mcp bridge / dataDir not bound', false),
      };
    }
    return {
      ready: true,
      bridge: this.mcpBridge,
      dataDir: this.dataDir,
      cfgFile: loadMcpConfigAt(this.dataDir),
    };
  }

  private static configToUi(c: McpServerConfig): McpServerConfigForUi {
    const out: McpServerConfigForUi = {
      id: c.id,
      transport: c.transport,
      enabled: c.enabled,
      timeoutMs: c.timeoutMs,
      autoApprove: c.autoApprove,
    };
    if (c.command !== undefined) out.command = c.command;
    if (c.args !== undefined) out.args = c.args;
    if (c.env !== undefined) out.env = c.env;
    if (c.url !== undefined) out.url = c.url;
    if (c.headers !== undefined) out.headers = c.headers;
    if (c.toolAllowlist !== undefined) out.toolAllowlist = c.toolAllowlist;
    if (c.toolDenylist !== undefined) out.toolDenylist = c.toolDenylist;
    if (c.permissionTierOverride !== undefined)
      out.permissionTierOverride = c.permissionTierOverride;
    return out;
  }

  private static statusToUi(e: McpServerStatusEntry): McpServerStatusEntryForUi {
    const out: McpServerStatusEntryForUi = {
      id: e.id,
      status: e.status,
      toolCount: e.toolCount,
    };
    if (e.connectedAt !== undefined) out.connectedAt = e.connectedAt;
    if (e.errorMessage !== undefined) out.errorMessage = e.errorMessage;
    return out;
  }

  private static uiToConfig(c: McpServerConfigForUi): McpServerConfig {
    const out: McpServerConfig = {
      id: c.id,
      transport: c.transport,
      enabled: c.enabled,
      timeoutMs: c.timeoutMs,
      autoApprove: c.autoApprove,
    };
    if (c.command !== undefined) out.command = c.command;
    if (c.args !== undefined) out.args = c.args;
    if (c.env !== undefined) out.env = c.env;
    if (c.url !== undefined) out.url = c.url;
    if (c.headers !== undefined) out.headers = c.headers;
    if (c.toolAllowlist !== undefined) out.toolAllowlist = c.toolAllowlist;
    if (c.toolDenylist !== undefined) out.toolDenylist = c.toolDenylist;
    if (c.permissionTierOverride !== undefined)
      out.permissionTierOverride = c.permissionTierOverride;
    return out;
  }

  private static connToStatusEntry(conn: McpConnection): McpServerStatusEntry {
    const out: McpServerStatusEntry = {
      id: conn.serverId,
      status: conn.status,
      toolCount: conn.tools.length,
    };
    if (conn.connectedAt !== undefined) out.connectedAt = conn.connectedAt;
    if (conn.errorMessage !== undefined) out.errorMessage = conn.errorMessage;
    return out;
  }

  private buildListEntry(
    bridge: import('@shanhai/plugins').McpBridge,
    serverId: string,
  ): McpServerListEntry {
    const cfg = bridge.listConfigs().find((c) => c.id === serverId);
    const status = bridge.status().find((e) => e.id === serverId);
    const fallbackStatus: McpServerStatusEntry = {
      id: serverId,
      status: 'disabled',
      toolCount: 0,
    };
    const fallbackConfig: McpServerConfig = {
      id: serverId,
      transport: 'stdio',
      enabled: false,
      timeoutMs: 30000,
      autoApprove: false,
    };
    return {
      config: IpcRouter.configToUi(cfg ?? fallbackConfig),
      connection: IpcRouter.statusToUi(status ?? fallbackStatus),
    };
  }

  private handleMcpList(): unknown {
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const { bridge } = ready;
    const serverIds = new Set<string>();
    for (const c of bridge.listConfigs()) serverIds.add(c.id);
    for (const e of bridge.status()) serverIds.add(e.id);
    const servers: McpServerListEntry[] = Array.from(serverIds).map((id) =>
      this.buildListEntry(bridge, id),
    );
    const listOutcome: McpListResult = { servers };
    return { ok: true, result: listOutcome };
  }

  private handleMcpGet(serverId: string | undefined): unknown {
    if (!serverId)
      return { ok: false, error: makeError('E_BAD_REQUEST', 'mcp.get: missing serverId', false) };
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const { bridge } = ready;
    const cfg = bridge.listConfigs().find((c) => c.id === serverId);
    if (!cfg)
      return {
        ok: false,
        error: makeError('E_NOT_FOUND', `mcp server not in config: ${serverId}`, false),
      };
    const status = bridge.status().find((e) => e.id === serverId) ?? {
      id: serverId,
      status: 'disabled',
      toolCount: 0,
    };
    const out: McpGetResult = {
      config: IpcRouter.configToUi(cfg),
      connection: IpcRouter.statusToUi(status),
    };
    return { ok: true, result: out };
  }

  private async handleMcpAdd(envObj: { params?: unknown }): Promise<unknown> {
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const params = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as McpAddParams;
    const config = params.config;
    if (!config || typeof config.id !== 'string' || config.id.length === 0) {
      return { ok: false, error: makeError('E_BAD_REQUEST', 'mcp.add: missing config.id', false) };
    }
    try {
      const conn = await ready.bridge.connect(IpcRouter.uiToConfig(config));
      const cfg = ready.bridge.listConfigs().find((c) => c.id === config.id);
      if (!cfg)
        return {
          ok: false,
          error: makeError('E_INTERNAL', 'mcp.add: post-connect config missing', false),
        };
      saveMcpConfigAt(ready.dataDir, mcpUpsertServer(ready.cfgFile, cfg));
      const out: McpAddResult = {
        config: IpcRouter.configToUi(cfg),
        connection: IpcRouter.statusToUi(IpcRouter.connToStatusEntry(conn)),
      };
      return { ok: true, result: out };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `mcp.add failed: ${(e as Error)?.message ?? String(e)}`,
          true,
        ),
      };
    }
  }

  private async handleMcpUpdate(
    serverId: string | undefined,
    envObj: { params?: unknown },
  ): Promise<unknown> {
    if (!serverId)
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'mcp.update: missing serverId', false),
      };
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const params = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as McpUpdateParams;
    const config = params.config;
    if (!config)
      return { ok: false, error: makeError('E_BAD_REQUEST', 'mcp.update: missing config', false) };
    try {
      await ready.bridge.disconnect(serverId);
      const conn = await ready.bridge.connect(IpcRouter.uiToConfig(config));
      const cfg = ready.bridge.listConfigs().find((c) => c.id === config.id);
      if (!cfg)
        return {
          ok: false,
          error: makeError('E_INTERNAL', 'mcp.update: post-connect config missing', false),
        };
      saveMcpConfigAt(ready.dataDir, mcpUpsertServer(ready.cfgFile, cfg));
      const out: McpUpdateResult = {
        config: IpcRouter.configToUi(cfg),
        connection: IpcRouter.statusToUi(IpcRouter.connToStatusEntry(conn)),
      };
      return { ok: true, result: out };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `mcp.update failed: ${(e as Error)?.message ?? String(e)}`,
          true,
        ),
      };
    }
  }

  private handleMcpRemove(serverId: string | undefined): unknown {
    if (!serverId)
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'mcp.remove: missing serverId', false),
      };
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const existed = ready.cfgFile.servers.find((s) => s.id === serverId);
    if (!existed)
      return {
        ok: false,
        error: makeError('E_NOT_FOUND', `mcp server not in config: ${serverId}`, false),
      };
    void ready.bridge.disconnect(serverId).catch(() => undefined);
    saveMcpConfigAt(ready.dataDir, mcpRemoveServer(ready.cfgFile, serverId));
    const out: McpRemoveResult = { removedServerId: serverId };
    return { ok: true, result: out };
  }

  private async handleMcpSetEnabled(
    serverId: string | undefined,
    enabled: boolean | undefined,
  ): Promise<unknown> {
    if (!serverId)
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'mcp.setEnabled: missing serverId', false),
      };
    if (typeof enabled !== 'boolean')
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'mcp.setEnabled: missing enabled', false),
      };
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const cfg = ready.cfgFile.servers.find((s) => s.id === serverId);
    if (!cfg)
      return {
        ok: false,
        error: makeError('E_NOT_FOUND', `mcp server not in config: ${serverId}`, false),
      };
    const next: McpServerConfig = { ...cfg, enabled };
    saveMcpConfigAt(ready.dataDir, mcpUpsertServer(ready.cfgFile, next));
    try {
      if (enabled) {
        await ready.bridge.connect(next);
      } else {
        await ready.bridge.disconnect(serverId);
      }
      const conn = ready.bridge.getConnectionByServerId(serverId);
      const fallbackStatus: McpServerStatusEntry = {
        id: serverId,
        status: enabled ? 'connecting' : 'disabled',
        toolCount: 0,
      };
      const out: McpSetEnabledResult = {
        config: IpcRouter.configToUi(next),
        connection: IpcRouter.statusToUi({
          id: serverId,
          status: conn?.status ?? fallbackStatus.status,
          toolCount: conn?.tools.length ?? 0,
          ...(conn?.connectedAt ? { connectedAt: conn.connectedAt } : {}),
          ...(conn?.errorMessage ? { errorMessage: conn.errorMessage } : {}),
        }),
      };
      return { ok: true, result: out };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `mcp.setEnabled failed: ${(e as Error)?.message ?? String(e)}`,
          true,
        ),
      };
    }
  }

  private async handleMcpReconnect(serverId: string | undefined): Promise<unknown> {
    if (!serverId)
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'mcp.reconnect: missing serverId', false),
      };
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const cfg = ready.cfgFile.servers.find((s) => s.id === serverId);
    if (!cfg)
      return {
        ok: false,
        error: makeError('E_NOT_FOUND', `mcp server not in config: ${serverId}`, false),
      };
    try {
      await ready.bridge.disconnect(serverId);
      const conn = await ready.bridge.connect(cfg);
      const out: McpReconnectResult = {
        config: IpcRouter.configToUi(cfg),
        connection: IpcRouter.statusToUi({
          id: conn.serverId,
          status: conn.status,
          toolCount: conn.tools.length,
          ...(conn.connectedAt ? { connectedAt: conn.connectedAt } : {}),
          ...(conn.errorMessage ? { errorMessage: conn.errorMessage } : {}),
        }),
      };
      return { ok: true, result: out };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `mcp.reconnect failed: ${(e as Error)?.message ?? String(e)}`,
          true,
        ),
      };
    }
  }

  private handleMcpTools(serverId: string | undefined): unknown {
    if (!serverId)
      return { ok: false, error: makeError('E_BAD_REQUEST', 'mcp.tools: missing serverId', false) };
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const conn = ready.bridge.getConnectionByServerId(serverId);
    if (!conn)
      return {
        ok: false,
        error: makeError('E_NOT_FOUND', `mcp server not connected: ${serverId}`, false),
      };
    const tools = conn.tools.map((t) => {
      const out: { name: string; description?: string; inputSchema?: unknown } = { name: t.name };
      if (t.description !== undefined) out.description = t.description;
      if (t.inputSchema !== undefined) out.inputSchema = t.inputSchema;
      return out;
    });
    const out: McpToolsResult = { serverId, tools };
    return { ok: true, result: out };
  }

  // ─── ADR-0094：终端镜像控制（窄通道） ─────────────────────────────

  /** 窄通道动作白名单：防 renderer 透传任意动作。 */
  private static readonly TERMINAL_CONTROL_ACTIONS = new Set([
    'list',
    'attach',
    'detach',
    'input',
    'resize',
    'kill',
    'snapshot',
  ] as const);

  /**
   * ADR-0094：终端面板控制入口（list / attach 接管 / detach 交还 / input 键盘写回 /
   *   resize / kill / snapshot 初始同步）。
   *   直调 runtime.terminals（kernel bootstrap 装配的 TerminalService）—— 不经 pool、
   *   不进 MCP。接管仲裁核心：attach → owner=user（terminal_send 被拒），detach 交还。
   *   input 仅在 owner=user 时放行（未接管时面板不应写入；防呆双保险）。
   */
  private async handleTerminalControl(envObj: { params?: unknown }): Promise<unknown> {
    const params = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as Partial<TerminalControlParams>;
    const action = params.action;
    if (typeof action !== 'string' || !IpcRouter.TERMINAL_CONTROL_ACTIONS.has(action as never)) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'terminal.control: action 必须是 list/attach/detach/input/resize/kill/snapshot',
          false,
        ),
      };
    }
    const terminals = this.runtime.terminals;
    if (terminals === undefined || typeof (terminals as { list?: unknown }).list !== 'function') {
      return {
        ok: false,
        error: makeError('E_NOT_READY', 'runtime 未装配终端服务（旧版内核）', false),
      };
    }
    const sid = params.sessionId;
    if (typeof sid !== 'string' || sid.length === 0) {
      return {
        ok: false,
        error: makeError('E_BAD_REQUEST', 'terminal.control: sessionId required', false),
      };
    }
    const sessionId = sid as SessionId;
    const terminalId = params.terminalId;

    const listResult = (): TerminalControlResult => ({
      ok: true,
      text: `terminals: ${terminals.list(sessionId).length}`,
      terminals: [...terminals.list(sessionId)],
    });

    try {
      switch (action) {
        case 'list':
          return { ok: true, result: listResult() };
        case 'attach': {
          if (typeof terminalId !== 'string') {
            return { ok: false, error: makeError('E_BAD_REQUEST', 'terminalId required', false) };
          }
          const r = terminals.setOwner(sessionId, terminalId, 'user');
          if (!r.ok) return { ok: false, error: makeError('E_NOT_FOUND', r.error.message, false) };
          return {
            ok: true,
            result: {
              ok: true,
              text: `已接管终端 ${terminalId}（模型写入被拒绝）`,
              terminals: [...terminals.list(sessionId)],
            } satisfies TerminalControlResult,
          };
        }
        case 'detach': {
          if (typeof terminalId !== 'string') {
            return { ok: false, error: makeError('E_BAD_REQUEST', 'terminalId required', false) };
          }
          const r = terminals.setOwner(sessionId, terminalId, 'agent');
          if (!r.ok) return { ok: false, error: makeError('E_NOT_FOUND', r.error.message, false) };
          return {
            ok: true,
            result: {
              ok: true,
              text: `已交还终端 ${terminalId}（模型恢复写入）`,
              terminals: [...terminals.list(sessionId)],
            } satisfies TerminalControlResult,
          };
        }
        case 'input': {
          if (typeof terminalId !== 'string' || typeof params.data !== 'string') {
            return {
              ok: false,
              error: makeError('E_BAD_REQUEST', 'terminalId + data required', false),
            };
          }
          // 仅用户接管期间放行键盘写回：面板未接管时不该有键盘输入路径
          const st = terminals.status(sessionId, terminalId);
          if (st.ok && st.value.owner === 'user') {
            const r = terminals.send(sessionId, terminalId, params.data);
            if (!r.ok) return { ok: false, error: makeError('E_INTERNAL', r.error.message, false) };
            return { ok: true, result: { ok: true, text: 'ok' } satisfies TerminalControlResult };
          }
          return {
            ok: false,
            error: makeError(
              'E_PERMISSION_DENIED',
              '未接管终端，键盘写回被拒绝（先 attach）',
              false,
            ),
          };
        }
        case 'resize': {
          if (typeof terminalId !== 'string') {
            return { ok: false, error: makeError('E_BAD_REQUEST', 'terminalId required', false) };
          }
          const cols = Number(params.cols);
          const rows = Number(params.rows);
          if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 2) {
            return {
              ok: false,
              error: makeError('E_BAD_REQUEST', 'cols/rows 必须是 >=2 的整数', false),
            };
          }
          const r = terminals.resize(sessionId, terminalId, Math.floor(cols), Math.floor(rows));
          if (!r.ok) return { ok: false, error: makeError('E_NOT_FOUND', r.error.message, false) };
          return {
            ok: true,
            result: { ok: true, text: 'resized' } satisfies TerminalControlResult,
          };
        }
        case 'kill': {
          if (typeof terminalId !== 'string') {
            return { ok: false, error: makeError('E_BAD_REQUEST', 'terminalId required', false) };
          }
          const r = terminals.kill(sessionId, terminalId, 'SIGTERM');
          if (!r.ok) return { ok: false, error: makeError('E_NOT_FOUND', r.error.message, false) };
          return {
            ok: true,
            result: {
              ok: true,
              text: `已终止终端 ${terminalId}`,
              terminals: [...terminals.list(sessionId)],
            } satisfies TerminalControlResult,
          };
        }
        case 'snapshot': {
          if (typeof terminalId !== 'string') {
            return { ok: false, error: makeError('E_BAD_REQUEST', 'terminalId required', false) };
          }
          const st = terminals.status(sessionId, terminalId);
          if (!st.ok)
            return { ok: false, error: makeError('E_NOT_FOUND', st.error.message, false) };
          // maxChars 透传：缺省 8000（模型「看这一屏」节流）；面板/浮层重连补传大值
          //   以重建完整历史（服务端 buffer 上限见 terminal-service MAX_BUFFER_CHARS）
          const snap = terminals.snapshot(sessionId, terminalId, params.maxChars ?? 8000);
          if (!snap.ok)
            return { ok: false, error: makeError('E_INTERNAL', snap.error.message, false) };
          const out: TerminalControlResult = {
            ok: true,
            text: 'snapshot',
            snapshot: { terminalId, data: snap.value.data, backend: st.value.backend },
          };
          return { ok: true, result: out };
        }
        default:
          return {
            ok: false,
            error: makeError('E_BAD_REQUEST', `unknown action: ${action}`, false),
          };
      }
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `terminal.control failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }

  // ─── Wave 3c / ADR-0092：浏览器预览投屏控制（窄通道） ───────────────────

  /** 窄通道枚举白名单：防止 renderer 把任意参数透传给 MCP 工具。 */
  private static readonly BROWSER_PREVIEW_ACTIONS = new Set(['start', 'stop']);
  private static readonly BROWSER_PREVIEW_DEVICES = new Set(['desktop', 'tablet', 'mobile']);

  private async handleBrowserPreview(envObj: { params?: unknown }): Promise<unknown> {
    const params = (
      envObj.params && typeof envObj.params === 'object' ? envObj.params : {}
    ) as Partial<BrowserPreviewControlParams>;
    const action = params.action;
    // §browser-session（ADR-0095）：投屏归属会话。
    //   renderer 会话切换时必须带上当前会话 id —— 否则投屏会作用在别的会话上，
    //   且帧会回流到错误的面板（跨会话污染）。
    const sessionId =
      typeof params.sessionId === 'string' && params.sessionId.length > 0 ? params.sessionId : null;
    if (action === undefined || !IpcRouter.BROWSER_PREVIEW_ACTIONS.has(action)) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'browser.preview: action 必须是 "start" 或 "stop"',
          false,
        ),
      };
    }
    const device = params.device;
    if (device !== undefined && !IpcRouter.BROWSER_PREVIEW_DEVICES.has(device)) {
      return {
        ok: false,
        error: makeError(
          'E_BAD_REQUEST',
          'browser.preview: device 必须是 "desktop" | "tablet" | "mobile"',
          false,
        ),
      };
    }
    const ready = this.requireMcpBridge();
    if (!ready.ready) return { ok: false, error: ready.error };
    const conn = ready.bridge.getConnectionByServerId('browser');
    if (!conn) {
      return {
        ok: false,
        error: makeError('E_NOT_FOUND', 'browser mcp server 未连接（预览面板不可用）', false),
      };
    }
    try {
      // §browser-session（ADR-0095）：会话 id 走 MCP 请求 `_meta`（不进工具入参
      //   schema —— 模型看不见，也伪造不了）。
      const value = (await ready.bridge.callTool(
        'browser',
        'browser_preview',
        {
          action,
          ...(device !== undefined ? { device } : {}),
        },
        sessionId === null ? undefined : { [MCP_SESSION_META_KEY]: sessionId },
      )) as unknown;
      const out: BrowserPreviewControlResult = {
        text: typeof value === 'string' ? value : JSON.stringify(value),
      };
      return { ok: true, result: out };
    } catch (e) {
      return {
        ok: false,
        error: makeError(
          'E_INTERNAL',
          `browser.preview failed: ${(e as Error)?.message ?? String(e)}`,
          false,
        ),
      };
    }
  }
}

export function isStateChangeEvent(kind: AgentEvent['kind']): boolean {
  switch (kind) {
    case 'text.delta':
    case 'reasoning.delta':
    case 'tool.call.progress':
    case 'budget.update':
      return false;
    default:
      return true;
  }
}

// §19 M5-08 / ADR-0042：router.handle 错误响应统一形态
//   复用 §17.2 / ADR-0031 退出码的 contract：{ ok: false, error: { code, userMessage, retryable } }
function makeError(
  code: string,
  userMessage: string,
  retryable: boolean,
): {
  code: string;
  userMessage: string;
  retryable: boolean;
} {
  return { code, userMessage, retryable };
}

/** 方案 B：提问点锚点的内部 payload（只用于重建 resume，不回传 renderer） */
interface AskAnchorPayloadLike {
  requestId: string;
  runId: RunId;
  pendingToolCallId: string;
  llmToolCallId: string;
  questions: import('@shanhai/contracts').HumanInputQuestion[];
  messageLog: import('@shanhai/contracts').LlmMessage[];
}

/** CheckpointError（kernel）→ IPC 错误形态；保留 details（冲突文件清单 / 校验失败清单） */
function checkpointErrorOf(e: unknown): {
  code: string;
  userMessage: string;
  retryable: boolean;
  details?: unknown;
} {
  const err = e as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof err?.code === 'string' ? err.code : 'E_CHECKPOINT_RESTORE_FAILED';
  const userMessage =
    typeof err?.message === 'string' && err.message.length > 0 ? err.message : String(e);
  return {
    code,
    userMessage,
    retryable: code === 'E_CHECKPOINT_BUSY',
    ...(err?.details !== undefined ? { details: err.details } : {}),
  };
}

function notFoundSessionError(channel: string): unknown {
  return {
    ok: false,
    error: makeError('E_BAD_REQUEST', `${channel}: sessionId required`, false),
  };
}

/** pid 存活判定（EPERM = 存在但无权发信号）；§P2.6 僵尸 run 收尾用。 */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * §Bug-fix：把 renderer 上送的 history 标准化成 StartInput.history 形态。
 *   renderer 端 buildHistoryForSend 已按时间交错合并 user/assistant/system，
 *   这里仅做白名单过滤 + 类型守卫：
 *     - 仅 role ∈ {'user','assistant','system','tool'} 留下
 *     - content 必须是 string
 *     - 丢弃 tool_calls（tool 角色相关 tool 链路不在本期修复范围，留 main 侧 EventStore 补齐）
 *   返回新数组（不 mutate 入参）。
 */
interface HistoryTurnNorm {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** §M4-18-a：多模态 parts（目前仅 user 轮图片） */
  parts?: import('@shanhai/contracts').LlmMessagePart[];
}

/** §M4-18-a：renderer 上送的图片附件（已归一化）。 */
interface IncomingImageAttachment {
  kind: 'image';
  name: string;
  mimeType: string;
  /** 2026-11-18：图片来源（让 Agent 看这一屏 = browser_preview）；缺省 user_upload。 */
  source?: 'user_upload' | 'clipboard' | 'screenshot' | 'browser_preview';
  /** 纯 base64（不含 `data:` 前缀）、但 */
  data: string;
}

const MAX_SEND_IMAGES = 8;
/** base64 字符数上限（≈ 9MB 原始字节，压缩后远小于此）。 */
const MAX_SEND_IMAGE_BASE64 = 12 * 1024 * 1024;
const SEND_IMAGE_MIME_RE = /^image\/(png|jpe?g|webp|gif|bmp)$/i;

/**
 * §M4-18-a：归一化 renderer 上送的 attachments。
 *   - 只接受 kind='image' 且 mime 在白名单内；
 *   - 过滤空 data / 超大项（不抛错，静默丢弃非法项，避免一条坏数据阻断整条消息）；
 *   - 最多 MAX_SEND_IMAGES 张。
 */
function normalizeSendAttachments(raw: unknown): IncomingImageAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: IncomingImageAttachment[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SEND_IMAGES) break;
    if (!item || typeof item !== 'object') continue;
    const a = item as {
      kind?: unknown;
      name?: unknown;
      mimeType?: unknown;
      data?: unknown;
      source?: unknown;
    };
    if (a.kind !== 'image') continue;
    if (typeof a.mimeType !== 'string' || !SEND_IMAGE_MIME_RE.test(a.mimeType)) continue;
    if (typeof a.data !== 'string' || a.data.length === 0) continue;
    if (a.data.length > MAX_SEND_IMAGE_BASE64) continue;
    const source =
      a.source === 'browser_preview' || a.source === 'clipboard' || a.source === 'screenshot'
        ? a.source
        : undefined;
    out.push({
      kind: 'image',
      name: typeof a.name === 'string' && a.name.length > 0 ? a.name : `图片 ${out.length + 1}`,
      mimeType: a.mimeType,
      data: a.data,
      ...(source !== undefined ? { source } : {}),
    });
  }
  return out;
}

/**
 * 文本 / 文件附件归一化。正文不在这里读取（除了 renderer 已读好的小文本），
 * 主进程只在 ingest 阶段按 path 读盘，避免 IPC 传输大字节。
 */
function normalizeDocumentAttachments(raw: unknown): SessionSendDocument[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: SessionSendDocument[] = [];
  for (const item of raw) {
    if (out.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    if (!item || typeof item !== 'object') continue;
    const a = item as {
      kind?: unknown;
      name?: unknown;
      mimeType?: unknown;
      text?: unknown;
      path?: unknown;
      data?: unknown;
      bytes?: unknown;
    };
    if (a.kind !== 'text' && a.kind !== 'file') continue;
    const name =
      typeof a.name === 'string' && a.name.trim().length > 0
        ? a.name.trim().slice(0, 200)
        : `附件 ${out.length + 1}`;
    const mimeType =
      typeof a.mimeType === 'string' && a.mimeType.length > 0
        ? a.mimeType
        : 'application/octet-stream';
    const bytes =
      typeof a.bytes === 'number' && Number.isFinite(a.bytes) && a.bytes > 0 ? a.bytes : undefined;
    if (a.kind === 'text') {
      if (typeof a.text !== 'string' || a.text.length === 0) continue;
      if (a.text.length > MAX_TEXT_ATTACHMENT_CHARS) continue;
      out.push({
        kind: 'text',
        name,
        mimeType,
        text: a.text,
        ...(bytes !== undefined ? { bytes } : {}),
      });
      continue;
    }
    if (typeof a.path !== 'string' && typeof a.data !== 'string') continue;
    out.push({
      kind: 'file',
      name,
      mimeType,
      ...(bytes !== undefined ? { bytes } : {}),
      ...(typeof a.path === 'string' ? { path: a.path } : {}),
      ...(typeof a.data === 'string' ? { data: a.data } : {}),
    });
  }
  return out;
}

const HISTORY_ROLES: ReadonlySet<HistoryTurnNorm['role']> = new Set([
  'system',
  'user',
  'assistant',
  'tool',
]);
function normalizeHistoryTurns(history: unknown): HistoryTurnNorm[] {
  if (!Array.isArray(history)) return [];
  const out: HistoryTurnNorm[] = [];
  for (const item of history) {
    if (!item || typeof item !== 'object') continue;
    const r = (item as { role?: unknown }).role;
    const c = (item as { content?: unknown }).content;
    if (typeof r !== 'string' || !HISTORY_ROLES.has(r as HistoryTurnNorm['role'])) continue;
    if (typeof c !== 'string') continue;
    out.push({ role: r as HistoryTurnNorm['role'], content: c });
  }
  return out;
}

/**
 * docs/PLAN-multi-session-parallel P4：把 EventStore 事件投影成 HistoryTurnNorm。
 *   只取「完整闭合」的 turn：user（message.appended role=user）、system、
 *   assistant（message.appended role=assistant，run.completed 后的完整文本）。
 *   tool 结果：本实现先聚合进 assistant 文本（保守做法，避免丢上下文）；
 *   工具调用本轮由 orchestrator 内部从 messageLog 喂给 LLM，不需要在历史里。
 */
function eventsToHistoryTurns(
  events: ReadonlyArray<{ type: string; payload: unknown; at: string }>,
): HistoryTurnNorm[] {
  type Turn = {
    role: HistoryTurnNorm['role'];
    content: string;
    at: number;
    parts?: import('@shanhai/contracts').LlmMessagePart[];
  };
  const acc: Turn[] = [];
  for (const ev of events) {
    const at = Date.parse(ev.at);
    if (ev.type === 'message.appended') {
      const p = ev.payload as {
        message?: {
          role?: string;
          parts?: Array<{
            type?: string;
            text?: string;
            mimeType?: string;
            data?: string;
            name?: string;
            status?: string;
            artifactId?: string;
            artifactAlias?: string;
          }>;
        };
      } | null;
      const role = p?.message?.role;
      const parts = p?.message?.parts ?? [];
      const text = parts
        .filter((pt) => pt.type === 'text' && typeof pt.text === 'string')
        .map((pt) => pt.text ?? '')
        .join('');
      // §M4-18-a：图片 part 继续带进下一条 prompt 的 history（多模态对话语义）。
      const imageParts = parts
        .filter(
          (pt): pt is { type: 'image'; mimeType: string; data: string } =>
            pt.type === 'image' &&
            typeof pt.mimeType === 'string' &&
            typeof pt.data === 'string' &&
            pt.data.length > 0,
        )
        .map((pt) => ({ type: 'image' as const, mimeType: pt.mimeType, data: pt.data }));
      // 附件正文不在消息里：只投影一行引用，模型需要时用 artifact_read 重读。
      const attachmentLines = parts
        .filter((pt) => pt.type === 'attachment_ref' && typeof pt.name === 'string')
        .map(
          (pt, i) =>
            `【历史附件 ${i + 1}：${pt.name}｜${pt.status ?? 'ready'}｜artifact ${
              pt.artifactAlias ?? pt.artifactId ?? '不可读'
            }】`,
        );
      const content = attachmentLines.length > 0 ? `${text}\n${attachmentLines.join('\n')}` : text;
      if (role === 'user' || role === 'system' || role === 'assistant') {
        if (content.length > 0 || imageParts.length > 0) {
          acc.push({
            role,
            content,
            at,
            ...(imageParts.length > 0
              ? {
                  parts: [
                    ...(content.length > 0 ? [{ type: 'text' as const, text: content }] : []),
                    ...imageParts,
                  ],
                }
              : {}),
          });
        }
      }
    }
  }
  acc.sort((a, b) => a.at - b.at);
  return acc.map((x) => ({
    role: x.role,
    content: x.content,
    ...(x.parts ? { parts: x.parts } : {}),
  }));
}

// ───── §19 M5-18 / ADR-0048：仪表盘 v2 envelope 解析 + 视图映射 helpers ─────

interface ParsedUsageWindow {
  ok: true;
  from: ReturnType<typeof String>;
  to: ReturnType<typeof String>;
}
interface BadUsageWindow {
  ok: false;
  error: unknown;
}

// §C-rightpane-session-agg：从 envelope params 提取 sessionId，缺/非字符串返 null。
//   不抛；调用方把 null 翻译成 E_BAD_REQUEST（与现有 parseUsageWindowParams 风格一致）。
function parseSessionIdParam(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as { sessionId?: unknown };
  if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) return null;
  return p.sessionId;
}

function parseUsageWindowParams(envObj: { params?: unknown }): ParsedUsageWindow | BadUsageWindow {
  const p = (envObj.params && typeof envObj.params === 'object' ? envObj.params : {}) as {
    from?: string;
    to?: string;
  };
  if (!p.from || !p.to) {
    return {
      ok: false,
      error: makeError(
        'E_BAD_REQUEST',
        'usage.* requires {from, to} ISO timestamps in params',
        false,
      ),
    };
  }
  // v2 §14.2.2 暂不启用 sessionId/runId 过滤（详见 renderer 时窗降级注释）。
  //   保留 envelope 字段以便后续 §14.2.2 "本 run / 本会话" 卡片平滑升级。
  return { ok: true, from: p.from, to: p.to } as ParsedUsageWindow;
}

function toUsageByRoleView(r: {
  role: ReturnType<typeof String>;
  totalCostUsd: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  callCount: number;
}): import('@shanhai/contracts').UsageByRoleRowView {
  return {
    role: String(r.role),
    totalCostUsd: r.totalCostUsd,
    totalPromptTokens: r.totalPromptTokens,
    totalCompletionTokens: r.totalCompletionTokens,
    totalCachedTokens: r.totalCachedTokens,
    callCount: r.callCount,
  };
}

function toUsageByModelView(r: {
  providerId: ReturnType<typeof String>;
  modelId: ReturnType<typeof String>;
  totalCostUsd: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  callCount: number;
}): import('@shanhai/contracts').UsageByModelRowView {
  return {
    providerId: String(r.providerId),
    modelId: String(r.modelId),
    totalCostUsd: r.totalCostUsd,
    totalPromptTokens: r.totalPromptTokens,
    totalCompletionTokens: r.totalCompletionTokens,
    totalCachedTokens: r.totalCachedTokens,
    callCount: r.callCount,
  };
}

function toCacheHitPointView(r: {
  date: ReturnType<typeof String>;
  totalPromptTokens: number;
  totalCachedTokens: number;
  hitRatio: number;
}): import('@shanhai/contracts').CacheHitPointView {
  return {
    date: String(r.date),
    totalPromptTokens: r.totalPromptTokens,
    totalCachedTokens: r.totalCachedTokens,
    hitRatio: r.hitRatio,
  };
}

function lockError(e: unknown, channel: string): unknown {
  if (e && typeof e === 'object' && 'code' in e) {
    const code = String((e as { code: unknown }).code);
    if (code === 'E_POOL_LOCK_HELD' || code === 'E_POOL_CAPACITY') {
      const userMessage =
        code === 'E_POOL_LOCK_HELD'
          ? '会话正被其它进程持有，请稍后再试'
          : 'Runtime pool 容量已满，请先关闭其它会话';
      return { ok: false, error: makeError(code, userMessage, true) };
    }
  }
  return {
    ok: false,
    error: makeError(
      'E_INTERNAL',
      `${channel} failed: ${(e as Error)?.message ?? String(e)}`,
      false,
    ),
  };
}

// ───── §C+.7 — 标题截断工具（首屏侧栏用，长了会撑爆布局） ──────────────

/**
 * 把 user 首条消息截断成短标题：
 *   - 折叠前后空白
 *   - 折叠中间空白为单空格（去掉换行 / 多空格）
 *   - 在 `maxChars` 字符处切断；超出加 `…`（占 1 字符宽度）
 *   - 全空白或空文本 → 返回 `''`
 *
 * 例：maxChars=32
 *   '帮我重构一下 user-store 的 reducer'                → '帮我重构一下 user-store 的 reducer'
 *   '帮我看一下\n\n   这个文件   打开后报错：...'        → '帮我看一下 这个文件 打开后报错：…'
 */
export function truncateForTitle(raw: string, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const normalized = raw.trim().replace(/\s+/g, ' ');
  if (normalized.length === 0) return '';
  // Array.from 保证中文字符不被 UTF-16 surrogate 拆成两半
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  const head = chars.slice(0, Math.max(1, maxChars - 1)).join('');
  return `${head}…`;
}
