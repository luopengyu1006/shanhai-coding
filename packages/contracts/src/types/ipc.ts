import type { ResourceKind } from '../utils/resource.ts';
import type { AgentEvent } from './agent-event.ts';
import type { AttachmentSummary, SessionSendAttachment } from './attachment.ts';
import type { IsoTimestamp, ProfileId, RunId, SessionId } from './ids.ts';
import type { PendingInput, SendMode } from './pending-input.ts';
import type {
  AllowScope,
  PermissionMode,
  PermissionRule,
  PermissionTier,
  UserQuestion,
} from './permission.ts';
import type { McpServerStatus, McpTransport } from './plugin.ts';
import type { SchedulePayload, ScheduleRule, ScheduleRun, ScheduleStatus } from './schedule.ts';
import type { TodoListItem, TodoProgress } from './tool.ts';
import type { SpanView } from './trace.ts';

/**
 * RendererEvent — §C+ / ADR-0080：renderer 端通过 `shanhai.event` 信道接收的事件全集
 *
 *  历史上 `IpcEventEnvelope.event` 字段类型为 `AgentEvent`（runtime stream event 联合）；
 *  §C+ 8 域接入后，5 个 request-response 域（mcp / permission / history / skills / trace）
 *  的 list / catalog / query 也通过同一 envelope 推送 —— 它们在契约层是 IPC result，不是 AgentEvent。
 *  （原 task 域已于 §10.6 v1 下线时移除，定时任务统一走 shanhai.schedule.*）
 *
 *  本类型把这些「renderer 端可见的事件形态」合并成一个判别联合：
 *    - AgentEvent 子集（runtime stream event，session reducer 唯一关心的）
 *    - 5 个 list / catalog / query request response event（store 接 invoke result 时消费）
 *
 *  §0.4 显式失败：未知 kind 走 store reducer 的「暂不处理」分支。
 */
export interface RendererMcpServerListEvent {
  kind: 'mcp.server.list';
  at: IsoTimestamp;
  sessionId: SessionId;
  servers: readonly McpServerListEntry[];
}

// ───── Permission 域（§19 M5-16） ──────────────────────────────────────────
export interface RendererPermissionRulesListEvent {
  kind: 'permission.rules.list';
  at: IsoTimestamp;
  sessionId: SessionId;
  /** 过滤 scope：'all' = 不过滤；其余对应 AllowScope */
  scope: AllowScope | 'all';
  rules: readonly PermissionRule[];
}

// ───── History 域（§19 M5-09） ──────────────────────────────────────────────
export interface RendererHistoryListEvent {
  kind: 'history.list';
  at: IsoTimestamp;
  sessionId: SessionId;
  sessions: SessionHistoryListResult['sessions'];
}

// ───── Skills 域（§19 M4-09） ───────────────────────────────────────────────
export interface RendererSkillsCatalogEvent {
  kind: 'skills.catalog';
  at: IsoTimestamp;
  sessionId: SessionId;
  catalog: readonly SkillCatalogView[];
  totalCount: number;
  activatedCount: number;
}

// ───── Trace 域（§19 M5-17） ────────────────────────────────────────────────
export interface RendererTraceQueryEvent {
  kind: 'trace.query';
  at: IsoTimestamp;
  sessionId: SessionId;
  runId: RunId | null;
  spans: readonly SpanView[];
  truncated: boolean;
}

export type RendererEvent =
  | AgentEvent
  | (
      | RendererMcpServerListEvent
      | RendererPermissionRulesListEvent
      | RendererHistoryListEvent
      | RendererSkillsCatalogEvent
      | RendererTraceQueryEvent
    );

export type RendererEventKind = RendererEvent['kind'];

export type IpcRequestId = string & { readonly __brand: 'IpcRequestId' };

export type IpcChannel =
  | 'shanhai.session.list'
  | 'shanhai.session.create'
  | 'shanhai.session.open'
  | 'shanhai.session.send'
  | 'shanhai.session.interrupt'
  // 运行中输入队列（P1）：列出 / 取消该会话排队中的消息
  | 'shanhai.session.pending.list'
  | 'shanhai.session.pending.cancel'
  | 'shanhai.session.close'
  | 'shanhai.session.subscribe'
  | 'shanhai.session.unsubscribe'
  // P2-9：切会话 / 重启后拉取工作记忆 todo 快照（todo.updated 事件只在写入时下发）
  | 'shanhai.session.todos'
  // §C+.7 — 标题生成：取 session 首条 user 消息 + 前一两条 assistant 摘要，调 model 出短标题
  | 'shanhai.session.title.generate'
  | 'shanhai.pool.status'
  | 'shanhai.permission.decide'
  | 'shanhai.permission.rules.list'
  | 'shanhai.permission.rules.add'
  | 'shanhai.permission.rules.remove'
  // 规则启停 / 规则试算（设置页排障）
  | 'shanhai.permission.rules.setEnabled'
  | 'shanhai.permission.rules.preview'
  // 审批历史（最近 N 条已裁决请求；数据源 session events）
  | 'shanhai.permission.history.list'
  // 审批模式（strict / balanced / open）读取与切换
  | 'shanhai.permission.mode.get'
  | 'shanhai.permission.mode.set'
  | 'shanhai.question.answer'
  | 'shanhai.question.cancel'
  // §human-input §cross-restart-recovery：renderer 启动 / 切 session 时拉
  //   所有仍挂起的 ask_user（用于 desktop 重启后立即弹卡）。
  | 'shanhai.humanInput.listPending'
  | 'shanhai.config.get'
  | 'shanhai.config.set'
  | 'shanhai.memory.list'
  | 'shanhai.memory.update'
  // v1.87 / §7.8：记忆设置面板（不参与 envelope、不走 IpcRouter；desktop 主进程直接 ipcMain.handle）
  | 'shanhai.memorySettings.list'
  | 'shanhai.memorySettings.setInjection'
  | 'shanhai.memorySettings.archiveStale'
  // v1.91+ / §Settings-redesign：清空全部记忆（hard delete，not 归档）。
  | 'shanhai.memorySettings.purgeAll'
  // P3：记忆价值闭环（点赞/点踩 + 为什么注入）
  | 'shanhai.memorySettings.feedback'
  | 'shanhai.memorySettings.why'
  // P3/P4：记忆编辑 / 删除 / 待确认队列 / 固化 / AGENTS 提案 / Pack 版本管理
  | 'shanhai.memorySettings.update'
  | 'shanhai.memorySettings.remove'
  | 'shanhai.memorySettings.reviewQueue'
  | 'shanhai.memorySettings.resolveReview'
  | 'shanhai.memorySettings.consolidate'
  | 'shanhai.memorySettings.agentsProposal'
  | 'shanhai.memorySettings.packPreview'
  | 'shanhai.memorySettings.packRefresh'
  | 'shanhai.memorySettings.packVersions'
  | 'shanhai.memorySettings.packRollback'
  | 'shanhai.artifact.read'
  | 'shanhai.tool.invoke'
  // §10.6 v2 — 多规则定时任务（after/at/every/daily/weekly/cron）
  | 'shanhai.schedule.list'
  | 'shanhai.schedule.create'
  | 'shanhai.schedule.update'
  | 'shanhai.schedule.delete'
  | 'shanhai.schedule.pause'
  | 'shanhai.schedule.resume'
  | 'shanhai.schedule.trigger'
  | 'shanhai.schedule.history'
  // §19 M5-09 / ADR-0046 — 会话历史管理：列表 / 全文搜索 / 标签 / 归档 / 导出
  | 'shanhai.session.history.list'
  | 'shanhai.session.history.search'
  | 'shanhai.session.tags.set'
  | 'shanhai.session.archive'
  | 'shanhai.session.export'
  // §P2-C — 重启恢复 / 切到历史 session 时的按需加载：从 EventStore 全量拉 events
  | 'shanhai.session.history.load'
  // §Run-process — 按 runId 懒加载「运行过程」明细（思考全文 + 工具结果）
  | 'shanhai.session.run.process'
  // §human-input §cross-restart-recovery — 写「用户选项」message：让历史回放能
  //   在主对话气泡里展示 ask_user 当时的提问 + 用户选的选项。
  | 'shanhai.session.history.appendUserChoice'
  // §P2-D — 单条 / 批量删除会话（点 sidebar 删除按钮触发）
  | 'shanhai.session.delete'
  // §branch — 会话分支：把「截至某个 run 结论」的上下文完整复刻到新会话
  | 'shanhai.session.branch'
  // §19 M5-18 / ADR-0048 — 仪表盘 v2：按 role / 按模型 / 缓存命中率 / 预算熔断
  | 'shanhai.usage.byRole'
  | 'shanhai.usage.byModel'
  | 'shanhai.usage.cacheHitSeries'
  | 'shanhai.usage.budgetStatus'
  // §C-rightpane-session-agg：右栏「本会话」聚合（session 级 SQLite 真值）
  | 'shanhai.usage.sessionAggregate'
  | 'shanhai.usage.sessionCacheHit'
  // §Cache-diag / P1：逐次 LLM 请求的缓存命中明细（定位断链发生在哪一轮）
  | 'shanhai.usage.sessionCacheHitRequests'
  // §19 M5-17 / ADR-0051 — Trace 浏览器：按 runId 拉 span 列表 + 单 span 详情
  | 'shanhai.trace.query'
  | 'shanhai.trace.get'
  // §19 M4-09 / ADR-0052 — Skills 加载器：catalog / activate / deactivate / reload
  | 'shanhai.skills.catalog'
  | 'shanhai.skills.activate'
  | 'shanhai.skills.deactivate'
  | 'shanhai.skills.reload'
  // §19 M4-09 修复：禁用 / 解除禁用
  | 'shanhai.skills.disable'
  | 'shanhai.skills.enable'
  // §19 M4-11 / ADR-0054 — Slash 命令路由：invoke 内置 / 技能斜杠命令
  | 'shanhai.slash.invoke'
  // §19 M3-01 / ADR-0056 — Channel 状态查询：embedding / vector / semantic 实际启用 + 降级原因
  | 'shanhai.capabilities.status'
  // §19 M3-02 v2 / ADR-0060 — API embedding 用户同意（check / grant / revoke）
  | 'shanhai.embedding.consent.check'
  | 'shanhai.embedding.consent.grant'
  | 'shanhai.embedding.consent.revoke'
  // §19 M4-04 / ADR-0062 — MCP 管理 UI（list / get / add / update / remove / setEnabled / reconnect / tools）
  | 'shanhai.mcp.list'
  | 'shanhai.mcp.get'
  | 'shanhai.mcp.add'
  | 'shanhai.mcp.update'
  | 'shanhai.mcp.remove'
  | 'shanhai.mcp.setEnabled'
  | 'shanhai.mcp.reconnect'
  | 'shanhai.mcp.tools'
  // v1.83+ 阶段 D — 自定义标题栏：renderer 接管整套 OS 标题栏（titleBarStyle:'hidden'），
  //   通过专用 IPC channel 操作 BrowserWindow（min / max / close / isMaximized）。
  //   这些 channel 不走 IpcRouter（不参与 envelope envelope / runtime 业务流），
  //   由 main.ts 直接 ipcMain.handle 装配；仅放进白名单 + 类型联合保证 type safety。
  | 'shanhai.window.minimize'
  | 'shanhai.window.unmaximize'
  | 'shanhai.window.maximize'
  | 'shanhai.window.toggleMaximize'
  | 'shanhai.window.close'
  | 'shanhai.window.isMaximized'
  // §19 M5+ / v1.92+ Models-rescue：全局模型 catalog（<userData>/models.json）
  //   走 IPC_ROUTER_SKIPLIST（与 memorySettings 同型）；desktop 主进程直挂 ipcMain.handle
  | 'shanhai.models.list'
  | 'shanhai.models.add'
  | 'shanhai.models.update'
  | 'shanhai.models.remove'
  | 'shanhai.models.setDefault'
  // §19 M5+ / v1.92+ Models-rescue：模型配置探活（铸·模提交前真实发一次最简 chat）
  | 'shanhai.models.testValidity'
  // §19 M5+ / v1.92+ Models-rescue：per-session 模型绑定（sessions.active_model_id）
  | 'shanhai.session.setActiveModel'
  | 'shanhai.session.getActiveModel'
  // 工作区绑定：选择目录 / 列出已登记项目 / 切换 / 移除
  | 'shanhai.workspace.list'
  | 'shanhai.workspace.pick'
  | 'shanhai.workspace.open'
  | 'shanhai.workspace.remove'
  // 中栏快捷入口：在已登记的工作根打开系统终端 / 资源管理器
  | 'shanhai.workspace.openTerminal'
  | 'shanhai.workspace.reveal'
  // 会话级目录绑定：每条会话一个项目目录（多项目并行）
  | 'shanhai.session.setWorkspace'
  // ADR-0088 / 资源卡片：本地文件 stat / 系统打开 / 在文件夹中显示。
  | 'shanhai.resource.stat'
  | 'shanhai.resource.open'
  | 'shanhai.resource.reveal'
  // 一轮输入的回退点：列表 / 预检 / 执行回退（文件 + 提示词）
  //   - list：本会话的回退点时间线
  //   - plan：dry-run 出受影响文件 + 将丢弃的消息数
  //   - rollback：真正执行（必须用户显式确认；冲突时拒绝）
  | 'shanhai.checkpoint.list'
  | 'shanhai.checkpoint.plan'
  | 'shanhai.checkpoint.rollback'
  // 任务书（Mission）· 规格驱动开发：计划 / 执行 / 批量 / 批准 / 报告 / 选择文档
  //   首版由 desktop 主进程直挂（IPC_ROUTER_SKIPLIST），复用 @shanhai/cli 的 mission 状态机；
  //   过程事件走独立推送通道 shanhai.mission.event（见 MissionEventView）。
  | 'shanhai.mission.plan'
  | 'shanhai.mission.run'
  | 'shanhai.mission.batch'
  | 'shanhai.mission.approve'
  | 'shanhai.mission.abort'
  | 'shanhai.mission.report'
  | 'shanhai.mission.history'
  | 'shanhai.mission.pickDoc'
  // Wave 3c / ADR-0092 — 浏览器预览投屏控制（窄通道：仅 start/stop + 设备预设；
  //   绕开通用 shanhai.tool.invoke，避免 renderer 绕过 Guard 任意调工具）。
  //   投屏帧 / 下载事件走独立推送通道 shanhai.browser.preview.event（mission.event 同型）。
  | 'shanhai.browser.preview'
  // ADR-0094 — 终端镜像控制（窄通道：list/attach/detach/input/resize/kill/snapshot；
  //   接管仲裁 owner=user 时 terminal_send 被拒。输出流走 shanhai.terminal.event 推送）。
  | 'shanhai.terminal.control'
  // §remote-settings — 飞书远程机器人配置（desktop 主进程直挂，IPC_ROUTER_SKIPLIST）
  | 'shanhai.remoteSettings.get'
  | 'shanhai.remoteSettings.set'
  | 'shanhai.remoteSettings.status'
  | 'shanhai.remoteSettings.restart'
  // 皮肤系统：AI 生成 / 用户导入的皮肤配色管理
  | 'shanhai.skin.list'
  | 'shanhai.skin.get'
  | 'shanhai.skin.save'
  | 'shanhai.skin.delete'
  | 'shanhai.skin.setDefault'
  | 'shanhai.skin.setActive'
  | 'shanhai.skin.reset';

export interface IpcRequestEnvelope<TParams = unknown> {
  channel: IpcChannel;
  requestId: IpcRequestId;
  params: TParams;
  at: IsoTimestamp;
}

export interface IpcResponseEnvelope<TResult = unknown, TError = unknown> {
  channel: IpcChannel;
  requestId: IpcRequestId;
  ok: boolean;
  result?: TResult;
  error?: { code: string; userMessage: string; retryable: boolean; details?: TError };
  at: IsoTimestamp;
}

export interface IpcEventEnvelope<_TPayload = unknown> {
  channel: 'shanhai.event';
  sessionId: SessionId;
  /** §C+ / ADR-0080：从 AgentEvent 扩展到 RendererEvent（含 6 个 request-response 域） */
  event: RendererEvent;
  at: IsoTimestamp;
  /** docs/PLAN-multi-session-parallel P8：EventStore.seq 序号；
   *   reducer 按 lastSeq 守卫去重，防止网络抖动 / 重连重复。0 表示未知（旧流）。 */
  seq?: number;
}

export interface SessionCreateParams {
  workspaceRoot: string;
  title?: string;
  profileId: ProfileId;
  // §19 M5+ / v1.92+ Models-rescue：创建会话时直接绑模型（不传 → 走 models.json.activeModelId 兜底）
  modelId?: string | null;
}

/**
 * §C+.7 — 标题生成参数。
 *   caller（renderer）负责把首条 user 消息 + 可选 assistant 摘要塞进 `messages`；
 *   router 端按 config 选择「title 模型」或 fallback 到「chat 模型」。
 *   - `null` 的 providerId/modelId 让 router 按 fallback 链路决策
 */
export interface SessionTitleGenerateParams {
  sessionId: SessionId;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  /** 覆盖：title 模型的 providerId；null = 走 config.title.providerId */
  providerId?: string | null;
  /** 覆盖：title 模型的 modelId；null = 走 config.title.modelId */
  modelId?: string | null;
  /** 覆盖：title 模型输出字符上限；null = 走 config.title.maxOutputChars */
  maxOutputChars?: number | null;
}

/**
 * §C+.7 — 标题生成结果。`modelUsed` 反馈实际命中的模型（用于 UI 标记 / 调试）。
 */
export interface SessionTitleGenerateResult {
  title: string;
  modelUsed: {
    providerId: string;
    modelId: string;
    /** 'title'：用户专配； 'chat-fallback'：title 模型未配时降级到聊天模型 */
    source: 'title' | 'chat-fallback';
  } | null;
}

export interface SessionSendParams {
  sessionId: SessionId;
  text: string;
  /**
   * 运行中输入的发送模式（缺省 'auto'）：
   *   - 'auto'：会话空闲 → 立即起 run；已有 run → 主进程入队
   *   - 'queue'：强制入队
   */
  mode?: SendMode;
  /**
   * §M4-18-a — 输入框附件。
   *   - image：data 为纯 base64（不含 `data:` 前缀）；主进程转成
   *     `ContentPart{type:'image'}` 落库，并在 LlmMessage.parts 里作为 vision part 发给模型；
   *   - text：文本类文件 / 粘贴的长文本，正文由主进程 ingest 后外置到 ArtifactStore，
   *     消息文本只保留用户输入 + 附件清单；
   *   - file：二进制文件，优先携带本地绝对路径，由主进程解析（docx 等）；
   *   - 运行中（有 active run / 会话待答）带附件的发送会被显式拒绝（E_BAD_REQUEST），
   *     排队通道不承载附件，避免静默丢失。
   */
  attachments?: SessionSendAttachment[];
}

export interface PermissionDecideParams {
  requestId: string;
  decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global';
  reason?: string;
}

export interface QuestionAnswerParams {
  requestId: string;
  answers: Record<string, string>;
  /** 「其他（自行输入）」的自由文本：key = 问题下标 */
  custom?: Record<string, string>;
}

export interface ConfigSetParams {
  path: string;
  value: unknown;
}

export interface MemoryUpdateParams {
  memoryId: string;
  patch: {
    content?: string;
    status?: 'active' | 'pinned' | 'archived' | 'rejected';
    tags?: string[];
  };
}

export interface ArtifactReadParams {
  artifactId: string;
  offset?: number;
  limit?: number;
}

export interface ToolInvokeParams {
  sessionId: SessionId;
  toolName: string;
  args: unknown;
}

// §19 M5-18 / ADR-0048 — 仪表盘 v2 envelope
//   三个 SQL 聚合共享同一窗口 + sessionId 过滤：
//   - 不传 sessionId/runId 时按窗口聚合整个账户（默认）
//   - 传 sessionId 时只聚合该会话（用于「本会话」分页）
//   - 传 runId 时只聚合该 run（用于「本 run」分页；sessionId/runId 二选一）
export interface UsageWindowParams {
  from: IsoTimestamp;
  to: IsoTimestamp;
  sessionId?: SessionId | null;
  runId?: RunId | null;
}

export interface UsageByRoleRowView {
  role: string;
  totalCostUsd: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  callCount: number;
}

export interface UsageByModelRowView {
  providerId: string;
  modelId: string;
  totalCostUsd: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  callCount: number;
}

export interface CacheHitPointView {
  date: string;
  totalPromptTokens: number;
  totalCachedTokens: number;
  hitRatio: number;
}

export interface UsageByRoleResult {
  rows: UsageByRoleRowView[];
  windowStart: IsoTimestamp;
  windowEnd: IsoTimestamp;
}

export interface UsageByModelResult {
  rows: UsageByModelRowView[];
  windowStart: IsoTimestamp;
  windowEnd: IsoTimestamp;
}

export interface CacheHitSeriesResult {
  points: CacheHitPointView[];
  windowStart: IsoTimestamp;
  windowEnd: IsoTimestamp;
}

/**
 * §C-rightpane-session-agg：右栏「本会话」视图所需聚合（session 级 SQLite 真值）。
 *   - 用于 pnpm dev 重启 / 切左侧历史会话时一帧拉到正确数值
 *   - prompt/completion/cached 都是按 run 累加（usage_record.session_id 索引覆盖）
 *   - lastModel 反馈最近一次调用的 provider/model，便于 renderer 解析 contextWindow
 *   - recordCount=0 时所有数值字段都是 0 / null（合法空态，非错误）
 */
export interface SessionAggregateView {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalCostUsd: number;
  recordCount: number;
  lastModel: { providerId: string; modelId: string } | null;
  /**
   * §C-rightpane-context-correct：最近一次 LLM 调用的 prompt_tokens。
   *   - 用于右栏"上下文占用"显示（lastPromptTokens / contextWindow）
   *   - recordCount=0 时为 null（无数据）
   */
  lastPromptTokens: number | null;
}

export interface SessionAggregateResult {
  sessionId: SessionId;
  aggregate: SessionAggregateView;
}

/**
 * §C-rightpane-session-agg：本会话缓存命中率（cached/prompt）。
 *   - recordCount=0 → hitRatio=null（UI 显示「—」）
 */
export interface SessionCacheHitView {
  promptTokens: number;
  cachedTokens: number;
  hitRatio: number | null;
  recordCount: number;
}

export interface SessionCacheHitResult {
  sessionId: SessionId;
  hit: SessionCacheHitView | null;
}

/**
 * §Cache-diag / P1：本会话「逐次 LLM 请求」的缓存命中明细。
 *   - 一行 = 一次 LLM 请求（usage_record 一行一次请求），按时间升序
 *   - coverageRatio：缓存覆盖率 = cached / prompt（分母含结构性不可缓存部分）
 *   - prevPromptTokens：上一条请求的 prompt token（null = 本会话第 1 条）
 *   - isChainBreak：断链 —— 命中量 < 上一条 prompt 的 20%
 *     → 请求前缀在**早期**就与已缓存内容分叉了
 *   - isColdStart：是否为该 session 的第 1 次请求（冷启动，预期 cached=0）
 *
 *   ⚠️ 已删除 prefixHitRatio（cached / cacheable）：provider 的缓存单元是**整个请求**
 *   （tools + system + history + 当前消息），cacheable 只是我们自设的稳定 system 段，
 *   两者不是同一个单元 → 比值可以 > 1（实测 485%），那个口径没有意义。
 */
export interface SessionCacheHitRequestPointView {
  /** 会话内第几次 LLM 请求（1-based，稳定序号） */
  seq: number;
  at: IsoTimestamp;
  runId: string | null;
  promptTokens: number;
  cachedTokens: number;
  cacheableTokens: number;
  coverageRatio: number | null;
  /** 上一条请求的 prompt token（null = 本会话第 1 条） */
  prevPromptTokens: number | null;
  /** 断链：命中量 < 上一条 prompt 的 20% → 前缀在早期分叉 */
  isChainBreak: boolean;
  isColdStart: boolean;
}

export interface SessionCacheHitRequestsResult {
  sessionId: SessionId;
  points: SessionCacheHitRequestPointView[];
}

// §16.6 / §6.8 — BudgetStatus（仪表盘 v2 预算条 + 熔断状态）
//   allowed: true 表示可继续；false 表示已触发 cap
//   scope: 'daily' | 'monthly' | null —— null 表示通过（未触 cap）
export interface BudgetStatusView {
  allowed: boolean;
  scope: 'daily' | 'monthly' | null;
  usedCostUsd: number;
  capCostUsd: number | null;
  remainingUsd: number | null;
  reason: string;
  dailyUsedCostUsd: number;
  dailyCapCostUsd: number | null;
  monthlyUsedCostUsd: number;
  monthlyCapCostUsd: number | null;
  asOfIsoTimestamp: IsoTimestamp;
}

export interface BudgetStatusResult {
  status: BudgetStatusView;
}

export interface SessionSendResult {
  runId: RunId;
  messageId: string;
  /** true = 消息已进入该会话的待发送队列（当前 run 结束后自动发送） */
  queued?: boolean;
  /** true = 消息已作为插话注入当前 run（未起新 run） */
  steered?: boolean;
  /** queued=true 时本次入队的条目 */
  pending?: PendingInput;
  /** queued=true 时该会话当前的完整队列 */
  pendingAll?: readonly PendingInput[];
  /** 本次发送附件的解析摘要（供 UI 提示 unsupported / 大文件等） */
  attachments?: AttachmentSummary[];
}

/** shanhai.session.pending.list params */
export interface PendingInputListParams {
  sessionId: SessionId;
}

/** shanhai.session.pending.list result */
export interface PendingInputListResult {
  pending: readonly PendingInput[];
}

/** shanhai.session.pending.cancel params */
export interface PendingInputCancelParams {
  sessionId: SessionId;
  pendingId: string;
}

/** shanhai.session.pending.cancel result */
export interface PendingInputCancelResult {
  cancelled: boolean;
  pending: readonly PendingInput[];
}

export interface SessionInterruptParams {
  sessionId: SessionId;
  runId: RunId;
}

export interface SessionCloseParams {
  sessionId: SessionId;
}

/**
 * §19 M5-08 / ADR-0042 Step 1：renderer 在「订阅一个 session 的事件流」时调用。
 *   返回 unsubscribe 函数（由 preload 包成调用方 closure）。
 *   不影响其它 session 的订阅；与 §13.3 背压语义正交。
 */
export interface SessionSubscribeParams {
  sessionId: SessionId;
}

export interface PoolStatusResult {
  poolMax: number;
  active: number;
  /** 当前 attach 的 sessionId 列表 */
  attached: SessionId[];
  /** 心跳异常 / 锁已被 sweep 的 sessionId 列表（caller 决策用） */
  orphans: SessionId[];
}

// ───── §10.6 v2 定时任务 IPC envelope ─────────────────────

/** shanhai.schedule.list params */
export interface ScheduleListParams {
  status?: ScheduleStatus;
  sessionId?: SessionId;
  limit?: number;
}

/** shanhai.schedule.list result（附带规则描述，供 UI 直接展示不用再解析 rule） */
export interface ScheduleListResult {
  tasks: ScheduleRecordView[];
}

/** 任务视图：记录 + 规则可读描述（UI 卡片直接渲染）。 */
export interface ScheduleRecordView {
  id: string;
  title: string;
  status: ScheduleStatus;
  rule: ScheduleRule;
  /** 规则的人类可读描述，如「每天 09:00（Asia/Shanghai）」。 */
  ruleText: string;
  scheduledAt: string;
  sessionId: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** 执行目录（面板展示 / 编辑用）。 */
  workspaceRoot: string;
  /** 投递时发送的指令（面板预览用）。 */
  prompt: string;
}

/** shanhai.schedule.create params */
export interface ScheduleCreateParams {
  title: string;
  rule: ScheduleRule;
  payload: SchedulePayload;
  sessionId?: string | null;
  enabled?: boolean;
}

/** shanhai.schedule.create / update result */
export interface ScheduleMutationResult {
  task: ScheduleRecordView;
}

/** shanhai.schedule.update params（compare-and-update） */
export interface ScheduleUpdateParams {
  id: string;
  title?: string;
  rule?: ScheduleRule;
  payload?: Partial<SchedulePayload>;
  /** 读取时的快照；不匹配返 schedule_conflict。 */
  expected?: { scheduledAt: string; updatedAt: string };
}

/** shanhai.schedule.delete / pause / resume params */
export interface ScheduleIdParams {
  id: string;
}

/** shanhai.schedule.history params */
export interface ScheduleHistoryParams {
  id: string;
  limit?: number;
}

/** shanhai.schedule.history result */
export interface ScheduleHistoryResult {
  runs: ScheduleRun[];
}

export interface QuestionAskedResult {
  questions: UserQuestion[];
}

// ───── §19 M5-16 权限规则管理 IPC envelope ─────────────────────

/** shanhai.permission.mode.get result */
export interface PermissionModeGetResult {
  mode: PermissionMode;
}

/** shanhai.permission.mode.set params */
export interface PermissionModeSetParams {
  mode: PermissionMode;
}

/** shanhai.permission.mode.set result */
export interface PermissionModeSetResult {
  mode: PermissionMode;
}

/** shanhai.permission.rules.list params：可选 scope 过滤 */
export interface PermissionRulesListParams {
  scope?: AllowScope;
}

/** shanhai.permission.rules.list result */
export interface PermissionRulesListResult {
  rules: PermissionRule[];
}

/** shanhai.permission.rules.remove params：按 id 撤销 */
export interface PermissionRuleRemoveParams {
  id: string;
}

/** shanhai.permission.rules.remove result */
export interface PermissionRuleRemoveResult {
  removed: true;
}

/** shanhai.permission.rules.setEnabled params：启用 / 停用一条规则 */
export interface PermissionRuleSetEnabledParams {
  id: string;
  enabled: boolean;
}

/** shanhai.permission.rules.setEnabled result */
export interface PermissionRuleSetEnabledResult {
  ruleId: string;
  enabled: boolean;
  /** false = 规则不存在（例如已被其它窗口撤销） */
  found: boolean;
}

/**
 * shanhai.permission.rules.add params：M5-16 不暴露 UI 入口，留口给 M5-09 或后续卡。
 *   形状 = Omit<PermissionRule, 'id' | 'createdAt' | 'hitCount'>
 *   （id 由 Guard.addRule 内部分配；hitCount 初始 0；createdAt = now）
 */
export type PermissionRuleAddParams = Omit<PermissionRule, 'id' | 'createdAt' | 'hitCount'>;

/** shanhai.permission.rules.add result：返回构造好的完整规则（含分配的 id + 初始 hitCount） */
export interface PermissionRuleAddResult {
  rule: PermissionRule;
}

// ───── §19 M5-09 / ADR-0046 会话历史管理 IPC envelope ─────────────────────

/** shanhai.session.history.list params：可选过滤 */
export interface SessionHistoryListParams {
  /** 按 project_key 过滤；缺省 = 当前 workspace 的 project_key */
  projectKey?: string;
  /** 是否含 archived；缺省 false */
  includeArchived?: boolean;
  /** 返回上限；缺省 100 */
  limit?: number;
  /** 关键词过滤（按 title 包含匹配；server 侧 LIKE） */
  titleContains?: string;
}

/** shanhai.session.history.list result */
export interface SessionHistoryListResult {
  sessions: Array<{
    id: SessionId;
    title: string;
    projectKey: string;
    status: 'idle' | 'running' | 'awaiting_permission' | 'paused' | 'failed' | 'archived';
    tags: readonly string[];
    parentSessionId: SessionId | null;
    createdAt: IsoTimestamp;
    updatedAt: IsoTimestamp;
    lastEventSeq: number;
  }>;
}

/** shanhai.session.history.search params：ripgrep 通道扫 events JSON */
export interface SessionHistorySearchParams {
  /** 关键词（regex 子串）；非空 */
  query: string;
  /** 大小写不敏感；缺省 false */
  caseInsensitive?: boolean;
  /** 命中上限；缺省 50 */
  maxResults?: number;
  /** 限定 projectKey；缺省不过滤 */
  projectKey?: string;
  /** 仅扫 message 类事件（type 以 'message' 开头）；缺省 true */
  messagesOnly?: boolean;
}

/** 单条搜索命中 */
export interface SessionHistorySearchHit {
  sessionId: SessionId;
  seq: number;
  type: string;
  runId: string | null;
  at: IsoTimestamp;
  /** 含 query 的 payload 文本片段（前后各 60 字符） */
  snippet: string;
}

/** shanhai.session.history.search result */
export interface SessionHistorySearchResult {
  hits: readonly SessionHistorySearchHit[];
  /** 命中的 sessionId 集合（用于 UI 标记） */
  sessionIds: readonly SessionId[];
}

/** shanhai.session.tags.set params：覆盖式写标签数组 */
export interface SessionTagsSetParams {
  sessionId: SessionId;
  tags: readonly string[];
}

/** shanhai.session.tags.set result */
export interface SessionTagsSetResult {
  sessionId: string;
  tags: readonly string[];
}

/** shanhai.session.archive params：归档（status=archived；不删数据） */
export interface SessionArchiveParams {
  sessionId: SessionId;
  /** 缺省 true：true 归档 / false 取消归档 */
  archived?: boolean;
}

/** shanhai.session.archive result */
export interface SessionArchiveResult {
  sessionId: string;
  archived: boolean;
}

/** shanhai.session.export params：导出该 session 全部 events + meta */
export interface SessionExportParams {
  sessionId: SessionId;
}

/** shanhai.session.export result */
export interface SessionExportResult {
  sessionId: string;
  exportedAt: IsoTimestamp;
  /** JSON 序列化文本（调用方负责写文件 / 复制） */
  json: string;
  /** 事件条数 */
  eventCount: number;
  /** 大小字节数（utf-8） */
  byteSize: number;
}

/**
 * §P2-C — shanhai.session.history.load params：从 EventStore 拉该 session
 *   全量已提交 events，用于 renderer 重启恢复 / 切到历史会话时的按需加载。
 *   - limit：默认 1000；硬上限 5000（与 scanForSearch 同档）
 *   - fromSeq：可选，仅拉 seq > fromSeq（增量同步）；缺省 0
 */
export interface SessionHistoryLoadParams {
  sessionId: SessionId;
  limit?: number;
  fromSeq?: number;
  /**
   * §Run-process — 加载模式：
   *   - 'full'（缺省）：全量事件（老行为，保留兼容）
   *   - 'summary'：**裁剪明细** —— 思考正文与工具结果只留摘要（字数 / 个数），
   *     明细等用户点开「运行过程」时再按 runId 懒加载（shanhai.session.run.process）。
   *
   *   动机：会话越大，跨 IPC 的思维链 + 工具输出越占带宽（27MB 会话实测秒级打开）。
   *   折叠态只需要「N 轮对话 / N 次工具 / 思考 N 字」这三个数。
   */
  mode?: 'full' | 'summary';
}

/**
 * §Run-process — 单个 run 的摘要（mode='summary' 时随 history.load 一起返回）。
 *
 *   明细被裁剪后，renderer 无法从事件里算出「思考 N 字」——
 *   唯一可靠来源是主进程在裁剪前统计好的字数。
 */
export interface RunProcessSummary {
  runId: string;
  /** 本 run 全部轮次的思考总字数（裁剪后的明细为空时用它渲染摘要） */
  reasoningChars: number;
}

/** §Run-process — 按 runId 拉「运行过程」明细（思考全文 + 工具结果）。 */
export interface SessionRunProcessParams {
  sessionId: SessionId;
  runId: string;
}

/**
 * §Run-process — 单个 run 的原始事件（与 EventStore.readEventsForRun 同形）。
 *
 *   §Run-process-simplify：这里**不再**由主进程装配「轮次 / 工具明细」。
 *   主进程只负责把该 run 的原始事件回传，装配（轮次边界、思考归并、工具回填）
 *   统一由 renderer 的 reducer 完成 —— 避免主进程与 renderer 各写一份
 *   装配逻辑而迟早漂移。
 */
export interface SessionRunProcessEvent {
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  at: string;
}

/** §Run-process — 单个 run 的「运行过程」明细（原始事件）。 */
export interface SessionRunProcessResult {
  sessionId: string;
  runId: string;
  /** 该 run 的全部原始事件（按 seq 升序） */
  events: SessionRunProcessEvent[];
}

/**
 * §human-input §cross-restart-recovery — shanhai.session.history.appendUserChoice params：
 *   写「用户选项」message，让历史回放能在主对话气泡里展示 ask_user 当时的提问 + 用户选的选项。
 *   - sessionId：写哪个 session 的事件流
 *   - requestId：对应哪一次 ask_user（与 PermissionDecideParams.requestId / QuestionAnswerParams.requestId 同型）
 *   - questions：当时弹出的问题（用于气泡展示提问原文，与 QuestionAskedResult.questions 同源）
 *   - answers：用户选的选项（key = 问题 id / multi-select 选项名；value = 选中的标签）
 */
export interface SessionHistoryAppendUserChoiceParams {
  sessionId: SessionId;
  requestId: string;
  questions: UserQuestion[];
  answers: Record<string, string>;
}

/** shanhai.session.history.appendUserChoice result */
export interface SessionHistoryAppendUserChoiceResult {
  appended: true;
  /** 新写入 message 的 seq（renderer 立即追加到 UI 用） */
  seq: number;
}

/**
 * §P2-C — shanhai.session.history.load result。
 *   顺序：按 seq ASC（与 history.search 的 SCAN 输出一致）。
 *   注意：payloads 是 canonicalStringify 形态；caller 反序列化即可。
 */
export interface SessionHistoryLoadResult {
  sessionId: string;
  events: ReadonlyArray<{
    seq: number;
    type: string;
    /** 解码后的对象（payload 反序列化） */
    payload: unknown;
    runId: string | null;
    at: string;
  }>;
  /** 本次返回的最大 seq 号（caller 可缓存，下次传 fromSeq 增量拉） */
  lastSeq: number;
  /** 该 session 在主表中存的元数据；缺失时返 null（兜底） */
  meta: {
    title: string;
    createdAt: string;
    updatedAt: string;
  } | null;
  /**
   * §Run-process — mode='summary' 时给出每个 run 的思考字数（明细已裁剪）。
   *   mode='full' 时缺省（undefined）。
   */
  runSummaries?: RunProcessSummary[];
}

/**
 * §P2-D — 单条 / 批量删除会话
 *   - 不传 sessionId + deleteAll=true → 清空 sessions 表里所有非 archived 行
 *   - 传 sessionIds: [...] → 批量删（事务内）
 *   - 单条也走同一接口（sessionIds=[id]）
 */
export interface SessionDeleteParams {
  sessionIds?: readonly SessionId[];
  deleteAll?: boolean;
  /** 缺省 false；true 时连 archived 也一起删（强清空） */
  includeArchived?: boolean;
}

export interface SessionDeleteResult {
  /** 实际删除的条数（前端可以确认后刷新 sidebar） */
  deletedCount: number;
}

/**
 * §branch — 会话分支参数。
 *
 *   语义：把源会话「截至 runId 这个 run 的结论」为止的全部上下文，
 *   完整复刻到一个新会话（parent_session_id 指向源会话）。
 *
 *   切点语义（重要）：
 *     - 切点 = **整个 run**（不是单条气泡、也不是 run 内部的某个 tool 中途）。
 *       一个 assistant 气泡 = 一个 run，内部可能含多条 assistant message
 *       与成对的 tool 结果；切在 run 中间会产出「tool 消息没有配对的
 *       assistant(tool_calls)」的非法序列 → provider 直接 400。
 *     - 切点**包含**该 run 的结论本身（用户要在结论之上继续追问）。
 */
export interface SessionBranchParams {
  /** 源会话 id */
  sourceSessionId: SessionId;
  /** 分支点：目标 run 的 id（通常是用户 hover 的那条结论气泡所属 run） */
  runId: string;
}

/** §branch — 会话分支结果。 */
export interface SessionBranchResult {
  /** 新建（复刻）出来的会话 id */
  sessionId: SessionId;
  /** 新会话标题（默认 `${源标题} · 分支`） */
  title: string;
  /** 父会话 id（新会话的血缘来源 = 源会话） */
  parentSessionId: SessionId;
  /** 复刻的事件条数（调试 / UI 提示用） */
  copiedEvents: number;
}

/**
 * 一轮输入回退点（§turn-checkpoint）IPC 参数
 *   - list / plan / rollback 共用 sessionId + checkpointId 的定位方式
 *   - force 仅用于「预检发现三方合并冲突」时由用户显式二次确认后重试；
 *     默认 false（冲突即拒绝，绝不静默覆盖）
 */
export interface CheckpointListParams {
  sessionId: SessionId;
}
export interface CheckpointPlanParams {
  sessionId: SessionId;
  checkpointId: string;
}
export interface CheckpointRollbackParams {
  sessionId: SessionId;
  checkpointId: string;
  /** true = 用户已在确认弹窗明确点击「仍要回退」 */
  confirm: boolean;
  /** true = 忽略冲突强制回退（默认 false；仅 confirm=true 时生效） */
  force?: boolean;
}

/** shanhai.session.todos 的返回体（P2-9：切会话 / 重启后的任务条回填）。 */
export interface SessionTodosResult {
  items: TodoListItem[];
  progress: TodoProgress;
}

export interface WhitelistedChannel {
  name: IpcChannel;
  params?: string;
  result?: string;
}

export const IPC_WHITELIST: readonly IpcChannel[] = [
  'shanhai.session.list',
  'shanhai.session.create',
  'shanhai.session.open',
  'shanhai.session.send',
  'shanhai.session.interrupt',
  'shanhai.session.pending.list',
  'shanhai.session.pending.cancel',
  'shanhai.session.close',
  'shanhai.session.subscribe',
  'shanhai.session.unsubscribe',
  // P2-9 — 会话 todo 快照
  'shanhai.session.todos',
  // §C+.7 — 标题生成
  'shanhai.session.title.generate',
  'shanhai.pool.status',
  'shanhai.permission.decide',
  'shanhai.permission.rules.list',
  'shanhai.permission.rules.add',
  'shanhai.permission.rules.remove',
  'shanhai.permission.rules.setEnabled',
  'shanhai.permission.rules.preview',
  'shanhai.permission.history.list',
  'shanhai.permission.mode.get',
  'shanhai.permission.mode.set',
  'shanhai.question.answer',
  'shanhai.question.cancel',
  'shanhai.humanInput.listPending',
  'shanhai.config.get',
  'shanhai.config.set',
  'shanhai.memory.list',
  'shanhai.memory.update',
  // v1.87 / §7.8：记忆设置面板（renderer → 主进程直调，需在白名单让 preload 转发；不归 IpcRouter 管）
  'shanhai.memorySettings.list',
  'shanhai.memorySettings.setInjection',
  'shanhai.memorySettings.archiveStale',
  'shanhai.memorySettings.purgeAll',
  // P3：记忆价值闭环
  'shanhai.memorySettings.feedback',
  'shanhai.memorySettings.why',
  // P3/P4：编辑 / 删除 / 待确认 / 固化 / 提案 / Pack
  'shanhai.memorySettings.update',
  'shanhai.memorySettings.remove',
  'shanhai.memorySettings.reviewQueue',
  'shanhai.memorySettings.resolveReview',
  'shanhai.memorySettings.consolidate',
  'shanhai.memorySettings.agentsProposal',
  'shanhai.memorySettings.packPreview',
  'shanhai.memorySettings.packRefresh',
  'shanhai.memorySettings.packVersions',
  'shanhai.memorySettings.packRollback',
  'shanhai.artifact.read',
  'shanhai.tool.invoke',
  // §10.6 v2 — 定时任务
  'shanhai.schedule.list',
  'shanhai.schedule.create',
  'shanhai.schedule.update',
  'shanhai.schedule.delete',
  'shanhai.schedule.pause',
  'shanhai.schedule.resume',
  'shanhai.schedule.trigger',
  'shanhai.schedule.history',
  'shanhai.session.history.list',
  'shanhai.session.history.search',
  'shanhai.session.tags.set',
  'shanhai.session.archive',
  'shanhai.session.export',
  // §P2-C — 按 sessionId 全量 / 增量拉 events
  'shanhai.session.history.load',
  // §Run-process — 按 runId 懒加载运行过程明细
  'shanhai.session.run.process',
  'shanhai.session.history.appendUserChoice',
  'shanhai.session.delete',
  // §branch — 会话分支（复制事件前缀 + 重建 LLM 上下文到新会话）
  'shanhai.session.branch',
  // §19 M5-18 / ADR-0048 — 仪表盘 v2
  'shanhai.usage.byRole',
  'shanhai.usage.byModel',
  'shanhai.usage.cacheHitSeries',
  'shanhai.usage.budgetStatus',
  // §C-rightpane-session-agg：右栏「本会话」聚合
  'shanhai.usage.sessionAggregate',
  'shanhai.usage.sessionCacheHit',
  // §Cache-diag / P1：逐次请求明细
  'shanhai.usage.sessionCacheHitRequests',
  // §19 M5-17 / ADR-0051
  'shanhai.trace.query',
  'shanhai.trace.get',
  // §19 M4-09 / ADR-0052
  'shanhai.skills.catalog',
  'shanhai.skills.activate',
  'shanhai.skills.deactivate',
  'shanhai.skills.reload',
  // §19 M4-09 修复：禁用 / 解除禁用
  'shanhai.skills.disable',
  'shanhai.skills.enable',
  // §19 M4-11 / ADR-0054
  'shanhai.slash.invoke',
  // §19 M3-01 / ADR-0056
  'shanhai.capabilities.status',
  // §19 M3-02 v2 / ADR-0060 — API embedding 用户同意
  'shanhai.embedding.consent.check',
  'shanhai.embedding.consent.grant',
  'shanhai.embedding.consent.revoke',
  // §19 M4-04 / ADR-0062 — MCP 管理 UI
  'shanhai.mcp.list',
  'shanhai.mcp.get',
  'shanhai.mcp.add',
  'shanhai.mcp.update',
  'shanhai.mcp.remove',
  'shanhai.mcp.setEnabled',
  'shanhai.mcp.reconnect',
  'shanhai.mcp.tools',
  // Wave 3c / ADR-0092 — 浏览器预览投屏控制（窄通道）
  'shanhai.browser.preview',
  // ADR-0094 — 终端镜像面板控制（窄通道：list/attach/detach/input/resize/kill/snapshot）
  'shanhai.terminal.control',
  // v1.83+ 阶段 D — 自定义标题栏窗口控制（白名单内仍允许 preload invoke 校验 + 类型安全）
  'shanhai.window.minimize',
  'shanhai.window.unmaximize',
  'shanhai.window.maximize',
  'shanhai.window.toggleMaximize',
  'shanhai.window.close',
  'shanhai.window.isMaximized',
  // §19 M5+ / v1.92+ Models-rescue：全局 catalog + per-session 绑定
  'shanhai.models.list',
  'shanhai.models.add',
  'shanhai.models.update',
  'shanhai.models.remove',
  'shanhai.models.setDefault',
  // §19 M5+ / v1.92+ Models-rescue：模型配置探活（铸·模提交前调用）
  'shanhai.models.testValidity',
  'shanhai.session.setActiveModel',
  'shanhai.session.getActiveModel',
  // 工作区绑定（desktop 主进程直挂：选择目录需 Electron dialog）
  'shanhai.workspace.list',
  'shanhai.workspace.pick',
  'shanhai.workspace.open',
  'shanhai.workspace.remove',
  // 中栏快捷入口：打开终端 / 资源管理器（主进程直挂，需 shell / child_process）
  'shanhai.workspace.openTerminal',
  'shanhai.workspace.reveal',
  // 资源卡片（ADR-0088）：主进程直挂，需要 fs / shell
  'shanhai.resource.stat',
  'shanhai.resource.open',
  'shanhai.resource.reveal',
  // 会话级目录绑定
  'shanhai.session.setWorkspace',
  // 一轮输入的回退点（列表 / 预检 / 执行）
  'shanhai.checkpoint.list',
  'shanhai.checkpoint.plan',
  'shanhai.checkpoint.rollback',
  // 任务书（Mission）
  'shanhai.mission.plan',
  'shanhai.mission.run',
  'shanhai.mission.batch',
  'shanhai.mission.approve',
  'shanhai.mission.abort',
  'shanhai.mission.report',
  'shanhai.mission.history',
  'shanhai.mission.pickDoc',
  // §remote-settings — 飞书机器人配置（主进程直挂）
  'shanhai.remoteSettings.get',
  'shanhai.remoteSettings.set',
  'shanhai.remoteSettings.status',
  'shanhai.remoteSettings.restart',
  // 皮肤系统
  'shanhai.skin.list',
  'shanhai.skin.get',
  'shanhai.skin.save',
  'shanhai.skin.delete',
  'shanhai.skin.setDefault',
  'shanhai.skin.setActive',
  'shanhai.skin.reset',
];

/**
 * v1.83+ 阶段 D — IpcRouter.attachToIpcMain() 在 attach 时会遍历 IPC_WHITELIST 给每个
 *   channel 挂 handler（统一转发到 this.handleEnvelope）。但有些 channel 不走 envelope
 *   业务流（比如窗口控制：是 BrowserWindow 的直接 method call），由 caller 单独
 *   ipcMain.handle。本列表告诉 IpcRouter 跳过这些 channel，避免重复注册报错。
 *
 *   同步约束：列入本表的 channel 必须仍在 IPC_WHITELIST 中（renderer 端 preload 校验
 *   + 类型联合仍然需要它们）；同时 caller 必须在 IpcRouter.attachToIpcMain 之后
 *   自行 ipcMain.handle（顺序无关 —— IpcRouter 已不抢这些 channel）。
 */
export const IPC_ROUTER_SKIPLIST: readonly IpcChannel[] = [
  // 自定义标题栏窗口控制（直调 BrowserWindow 方法，不走 envelope）
  'shanhai.window.minimize',
  'shanhai.window.unmaximize',
  'shanhai.window.maximize',
  'shanhai.window.toggleMaximize',
  'shanhai.window.close',
  'shanhai.window.isMaximized',
  // 审批模式读写：desktop 主进程直挂（settings 文件 + Guard 热切换，与 memorySettings 同型）
  'shanhai.permission.mode.get',
  'shanhai.permission.mode.set',
  // v1.87 / §7.8：记忆设置面板（直调主进程 side-effect handler，不走 envelope）
  'shanhai.memorySettings.list',
  'shanhai.memorySettings.setInjection',
  'shanhai.memorySettings.archiveStale',
  'shanhai.memorySettings.purgeAll',
  // P3：记忆价值闭环
  'shanhai.memorySettings.feedback',
  'shanhai.memorySettings.why',
  // P3/P4：编辑 / 删除 / 待确认 / 固化 / 提案 / Pack
  'shanhai.memorySettings.update',
  'shanhai.memorySettings.remove',
  'shanhai.memorySettings.reviewQueue',
  'shanhai.memorySettings.resolveReview',
  'shanhai.memorySettings.consolidate',
  'shanhai.memorySettings.agentsProposal',
  'shanhai.memorySettings.packPreview',
  'shanhai.memorySettings.packRefresh',
  'shanhai.memorySettings.packVersions',
  'shanhai.memorySettings.packRollback',
  // §19 M5+ / v1.92+ Models-rescue：catalog CRUD + setActive 走 desktop 主进程
  //   直挂（IPC_ROUTER_SKIPLIST 与 memorySettings 同型），不进 IpcRouter。
  'shanhai.models.list',
  'shanhai.models.add',
  'shanhai.models.update',
  'shanhai.models.remove',
  'shanhai.models.setDefault',
  // §19 M5+ / v1.92+ Models-rescue：testValidity 走主进程直挂（与同型其他 channel 一致）
  'shanhai.models.testValidity',
  'shanhai.session.setActiveModel',
  'shanhai.session.getActiveModel',
  // 工作区绑定：选择目录需 Electron dialog + BrowserWindow，desktop 主进程直挂
  'shanhai.workspace.list',
  'shanhai.workspace.pick',
  'shanhai.workspace.open',
  'shanhai.workspace.remove',
  // 快捷打开终端 / 资源管理器：主进程直挂（不参与 runtime 业务流）
  'shanhai.workspace.openTerminal',
  'shanhai.workspace.reveal',
  // 资源卡片（ADR-0088）：主进程直挂，需要 fs / shell
  'shanhai.resource.stat',
  'shanhai.resource.open',
  'shanhai.resource.reveal',
  // 任务书（Mission）：复用 @shanhai/cli 的 mission 执行器，desktop 主进程直挂
  'shanhai.mission.plan',
  'shanhai.mission.run',
  'shanhai.mission.batch',
  'shanhai.mission.approve',
  'shanhai.mission.abort',
  'shanhai.mission.report',
  'shanhai.mission.history',
  'shanhai.mission.pickDoc',
  // §remote-settings — 飞书机器人配置（主进程直挂，不参与 runtime 业务流）
  'shanhai.remoteSettings.get',
  'shanhai.remoteSettings.set',
  'shanhai.remoteSettings.status',
  'shanhai.remoteSettings.restart',
];

// ───── §19 M5-17 / ADR-0051 Trace 浏览器 IPC envelope ─────────────────────

// 类型由 ./types/trace.ts 提供：TraceQueryParams / TraceListResult / TraceGetParams / TraceGetResult
import type { TraceGetParams, TraceGetResult, TraceListResult, TraceQueryParams } from './trace.ts';

export type { TraceGetParams, TraceGetResult, TraceListResult, TraceQueryParams };

// ───── §19 M5+ / v1.92+ Models-rescue IPC envelope ────────────────────────

// 类型由 ./types/models.ts 提供：ModelCardView / Models*Params / Models*Result / SessionSetActiveModel*
import type {
  ModelCardView,
  ModelEffort,
  ModelsAddParams,
  ModelsAddResult,
  ModelsListResult,
  ModelsRemoveParams,
  ModelsRemoveResult,
  ModelsSetDefaultParams,
  ModelsSetDefaultResult,
  ModelsTestValidityParams,
  ModelsTestValidityResult,
  ModelsUpdateParams,
  ModelsUpdateResult,
  ModelType,
  SessionGetActiveModelParams,
  SessionGetActiveModelResult,
  SessionSetActiveModelParams,
  SessionSetActiveModelResult,
} from './models.ts';

export type {
  ModelCardView,
  ModelEffort,
  ModelsAddParams,
  ModelsAddResult,
  ModelsListResult,
  ModelsRemoveParams,
  ModelsRemoveResult,
  ModelsSetDefaultParams,
  ModelsSetDefaultResult,
  ModelsTestValidityParams,
  ModelsTestValidityResult,
  ModelsUpdateParams,
  ModelsUpdateResult,
  ModelType,
  SessionGetActiveModelParams,
  SessionGetActiveModelResult,
  SessionSetActiveModelParams,
  SessionSetActiveModelResult,
};

// ───── §19 M4-09 / ADR-0052 Skills 加载器 IPC envelope ────────────────────

// Skill catalog 视图（系统注入用的轻量段 + 完整 catalog 视图）
export interface SkillCatalogView {
  name: string;
  origin: 'builtin' | 'user' | 'plugin' | 'mcp_prompt';
  displayName: string;
  description: string;
  whenToUse?: string;
  whenNotToUse?: string;
  /** DSH disable-model-invocation：true → 仅用户手动触发 */
  disableModelInvocation?: boolean;
  /** DSH user-invocable：false → 不出现在斜杠命令 / 不可手动触发 */
  userInvocable?: boolean;
  /** 资源文件数量（references / scripts 等） */
  resourceCount?: number;
  triggers: readonly string[];
  activated: boolean;
  /**
   * 用户显式禁用（§19 M4-09 修复）。
   *   禁用优先级高于激活：禁用后模型完全不可见 / 不可 load / 斜杠命令不可用。
   */
  disabled: boolean;
  source: string;
}

// 激活后的 skill 完整内容（供上层拼接到 system prompt / context）
export interface SkillActivatedView {
  name: string;
  displayName: string;
  origin: 'builtin' | 'user' | 'plugin' | 'mcp_prompt';
  instructions: string;
  triggers: readonly string[];
  allowedTools?: readonly string[];
  whenToUse?: string;
  whenNotToUse?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  directory?: string;
  resources?: readonly string[];
  source: string;
}

// catalog list 入参：可选 origin 限定（仅显示 builtin / user / plugin）
export interface SkillsCatalogParams {
  origin?: 'builtin' | 'user' | 'plugin' | 'mcp_prompt';
}

export interface SkillsCatalogResult {
  skills: readonly SkillCatalogView[];
  totalCount: number;
  activatedCount: number;
}

export interface SkillsActivateParams {
  name: string;
}

export interface SkillsActivateResult {
  skill: SkillActivatedView | null;
}

export interface SkillsDeactivateParams {
  name: string;
}

export interface SkillsDeactivateResult {
  deactivated: boolean;
}

/** §19 M4-09 修复：用户显式禁用 skill（优先级高于激活） */
export interface SkillsDisableParams {
  name: string;
}

export interface SkillsDisableResult {
  disabled: boolean;
}

/** §19 M4-09 修复：解除禁用（恢复为「未激活」） */
export interface SkillsEnableParams {
  name: string;
}

export interface SkillsEnableResult {
  enabled: boolean;
}

// §DeepSeek Harness 语义：手动重新扫描技能目录（新增 / 修改后免重启）
export interface SkillsReloadParams {
  origin?: 'builtin' | 'user' | 'plugin' | 'mcp_prompt';
}

export interface SkillDiagnosticView {
  path: string;
  code: string;
  message: string;
}

export interface SkillsReloadResult extends SkillsCatalogResult {
  diagnostics: readonly SkillDiagnosticView[];
}

// §19 M4-11 / ADR-0054 — Slash 命令 invoke envelope
//   line: `/budget` / `/status` / `/skill <name>` / 用户自定义 `/<name>`
//   result.refresh / result.prompt 用于 renderer 侧触发副作用（reload / modal）
export interface SlashInvokeParams {
  line: string;
  /** 当前活动 session（可选） */
  sessionId?: SessionId | null;
}

export interface SlashInvokeResult {
  text: string;
  refresh?: 'memory' | 'session' | 'budget' | 'config' | null;
  prompt?: 'confirm_yolo' | 'pick_session' | 'pick_memory' | null;
}

// §19 M3-01 / ADR-0056 — Channel 状态（embedding / vector / semantic 实际启用 + 降级原因）
//
//   用途：让 renderer 在状态栏显示「向量检索已降级为 cosine-js」等提示，
//   对应 §5.6.4 三向校验失败 / §18.3 原生模块缺失 / §6 「降级原则」等场景。
//
//   字段契约：
//   - embeddingKind: 实际装配的 embedding 后端（mock / local-onnx / api）。
//     注：§19 M3-02 v1 仍走 local-onnx（M3-04 / M6-04）；api 通道待 P1-A 与装配卡完成。
//   - vectorKind: 实际装配的 vector 后端（sqlite-vec / cosine-js）。
//     若 spec.backend='sqlite-vec' 但 extension 加载失败 → cosine-js + degraded=true + reason。
//   - semanticEnabled: §5.6.4 三向校验通过与否（任一维度对不上 / 缺后端 → false）。
//   - degraded: 任一通道降级即 true（用于状态栏黄色警示）。
//   - reason: 人类可读的降级原因（来自 selectVectorBackend.reason 或 buildOnnxWithAutoDownload）。
export interface ChannelStatus {
  embeddingKind: 'mock' | 'local-onnx' | 'api';
  vectorKind: 'sqlite-vec' | 'cosine-js';
  semanticEnabled: boolean;
  degraded: boolean;
  /** 降级原因；degraded=false 时缺省 null。空字符串视为缺省。 */
  reason: string | null;
}

export interface CapabilitiesStatusParams {
  // 预留：未来 v2 支持按 sessionId 过滤（多 session 切换时）
  sessionId?: SessionId | null;
}

export interface CapabilitiesStatusResult {
  status: ChannelStatus;
  /** 采集时间（ISO），renderer 缓存判断用 */
  asOfIsoTimestamp: IsoTimestamp;
}

// §19 M3-02 v2 / ADR-0060 — API embedding 用户同意 IPC envelope
//
//   §15.5 / §0.10 守门：consent 落盘后仍由 desktop main.ts 经 IPC 暴露，
//   renderer 不得直接写文件系统。ConsentRecord 协议与 storage/consent
//   包 ConsentRecord 字段一一对应（endpoint / purpose / grantedAt 都是 nullable）。
//
//   - check: 启动 / 进入 chat 时拉一次（cached at asOfIsoTimestamp）
//   - grant: 用户在 PrivacyConsentDialog 点击「同意」
//   - revoke: 用户在 Settings / 命令面板主动撤销（关 API embedding）
export interface EmbeddingConsentCheckParams {
  // 预留：未来 v2 支持按 workspace / profileId 分桶
  workspaceId?: string | null;
}

export interface EmbeddingConsentCheckResult {
  granted: boolean;
  /** 已落盘的 record；未授权时为 null */
  record: ConsentRecord | null;
  asOfIsoTimestamp: IsoTimestamp;
}

export interface EmbeddingConsentGrantParams {
  endpoint: string | null;
  purpose: string | null;
  /** 显式 ISO timestamp；缺省 = main.ts 内 now() */
  grantedAt?: IsoTimestamp;
}

export interface EmbeddingConsentGrantResult {
  record: ConsentRecord;
}

export interface EmbeddingConsentRevokeParams {
  // 预留：未来 v2 支持按 workspace 撤销（多 workspace 隔离）
  workspaceId?: string | null;
}

export interface EmbeddingConsentRevokeResult {
  revoked: true;
}

/**
 * 与 storage/src/consent/consent-store.ts ConsentRecord 字段一一对应。
 * 这里 duplicate 类型，避免 renderer 跨层依赖 storage（§3.2）。
 */
export interface ConsentRecord {
  granted: boolean;
  grantedAt: string;
  endpoint: string | null;
  purpose: string | null;
}

// ───── §19 M4-04 / ADR-0062 MCP 管理 UI envelope ─────────────────────────
//
// 设计要点（§0.1 hard rule 9 — 做窄）：
//   1) 8 个 channel 严格分离：list / get / add / update / remove / setEnabled / reconnect / tools
//   2) envelope 与 storage/McpServerConfig / plugins/McpConfigFile 字段一一对应；§3.2 跨层不导 storage / plugins
//   3) list / get / tools 返回 connection 状态（status / toolCount / lastError）让 UI 能画「启用 / 禁用 / 错误 / 连接中」
//   4) add / update 返回 server config + connection；remove 返回被移除的 id；reconnect / setEnabled 返回新 connection
//
// 数据形态来源：
//   - McpServerConfig → plugins/mcp-config.ts（与 contracts/plugin.ts:McpServerConfig 同源）
//   - McpConnection  → contracts/plugin.ts（McpBridge 内 connections 字段）
//   - McpServerStatusEntry → contracts/plugin.ts（list 入口）

export interface McpServerListEntry {
  config: McpServerConfigForUi;
  connection: McpServerStatusEntryForUi;
}

/** 与 contracts/plugin.ts:McpServerConfig 字段一一对应（去掉 runtime 字段如 id/transport 全保留） */
export interface McpServerConfigForUi {
  id: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  permissionTierOverride?: PermissionTier;
  timeoutMs: number;
  autoApprove: boolean;
}

/** 与 contracts/plugin.ts:McpServerStatusEntry 字段对应；toolCount 来自 connection.tools.length */
export interface McpServerStatusEntryForUi {
  id: string;
  status: McpServerStatus;
  toolCount: number;
  connectedAt?: IsoTimestamp;
  errorMessage?: string;
}

/** MCP tool 暴露给 UI 的简化视图（schema 留 unknown 避免过度耦合） */
export interface McpToolForUi {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export type McpListParams = Record<string, never>;

export interface McpListResult {
  servers: McpServerListEntry[];
}

export interface McpGetParams {
  serverId: string;
}

export interface McpGetResult {
  config: McpServerConfigForUi;
  connection: McpServerStatusEntryForUi;
}

export interface McpAddParams {
  config: McpServerConfigForUi;
}

export interface McpAddResult {
  config: McpServerConfigForUi;
  connection: McpServerStatusEntryForUi;
}

export interface McpUpdateParams {
  serverId: string;
  config: McpServerConfigForUi;
}

export interface McpUpdateResult {
  config: McpServerConfigForUi;
  connection: McpServerStatusEntryForUi;
}

export interface McpRemoveParams {
  serverId: string;
}

export interface McpRemoveResult {
  removedServerId: string;
}

export interface McpSetEnabledParams {
  serverId: string;
  enabled: boolean;
}

export interface McpSetEnabledResult {
  config: McpServerConfigForUi;
  connection: McpServerStatusEntryForUi;
}

export interface McpReconnectParams {
  serverId: string;
}

export interface McpReconnectResult {
  config: McpServerConfigForUi;
  connection: McpServerStatusEntryForUi;
}

export interface McpToolsParams {
  serverId: string;
}

export interface McpToolsResult {
  serverId: string;
  tools: McpToolForUi[];
}

// ─────────────────────────────────────────────────────────────────────────────
// 浏览器预览投屏（Wave 3c / ADR-0092）—— desktop 右栏「浏览器预览」面板
//
//   控制：invoke 'shanhai.browser.preview'（窄通道；desktop 主进程转发给
//         MCP browser server 的 browser_preview 工具）；
//   推送：webContents.send('shanhai.browser.preview.event', payload)
//         —— mission.event 同型专用推送通道，不进 shanhai.event 信封、不落 SQLite
//         （投屏帧是高频 UI 流，见 ADR-0092 决策 1）。
// ─────────────────────────────────────────────────────────────────────────────

/** 设备预设：desktop = 配置视口原样；tablet 768×1024；mobile 390×844（真实改浏览器视口）。 */
export type BrowserPreviewDevice = 'desktop' | 'tablet' | 'mobile';

/**
 * §browser-session（ADR-0095）：MCP 请求 `_meta` 里携带会话 id 的键名。
 *
 *   调用方（plugins 的 McpBridge）注入 → MCP server 侧读取 → browser host 按会话
 *   隔离标签页与投屏帧。
 *
 *   刻意**不进工具入参 schema**：模型看不见它，也就无法伪造别人的会话 id；
 *   工具 schema 多个字段还会挤占模型的工具预算（ADR-0093 严格 schema 纪律）。
 *
 *   注意：browser-agent 包不依赖 contracts（边界纪律），那边有一份**同名常量**
 *   （packages/browser-agent/src/host/session-context.ts）—— 两处必须保持一致。
 */
export const MCP_SESSION_META_KEY = 'shanhai/sessionId';

/** 'shanhai.browser.preview' params */
export interface BrowserPreviewControlParams {
  action: 'start' | 'stop';
  device?: BrowserPreviewDevice;
  /**
   * §browser-session：投屏归属会话（ADR-0095）。
   *   缺省时主进程按「当前激活会话」补齐；显式传则以传入值为准。
   */
  sessionId?: string;
}

/** 'shanhai.browser.preview' result */
export interface BrowserPreviewControlResult {
  text: string;
}

/**
 * 投屏帧（'shanhai.browser.preview.event' 推送负载）：base64 jpeg，帧不落盘。
 *
 * §browser-session（ADR-0095）：`sessionId` = 该帧归属的会话。
 *   浏览器按会话隔离标签页后，同一浏览器进程会同时产出多个会话的帧；
 *   renderer 靠它过滤 —— 否则切会话会看到别的会话的画面（且「让 Agent 看这一屏」
 *   会把别的会话的截图注入当前会话）。
 */
export interface BrowserPreviewFramePayload {
  kind: 'frame';
  sessionId: string;
  data: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  timestamp: number;
}

/**
 * 下载事件（'shanhai.browser.preview.event' 推送负载）：CDP 下载生命周期归并上报。
 *
 * §browser-session（ADR-0095）：`sessionId` = 该下载归属的会话（同投屏帧）。
 */
export interface BrowserDownloadEventPayload {
  kind: 'download';
  sessionId: string;
  state: 'begin' | 'completed' | 'canceled' | 'interrupted';
  guid?: string;
  filename?: string;
  url?: string;
  totalBytes?: number;
}

export type BrowserPreviewEventPayload = BrowserPreviewFramePayload | BrowserDownloadEventPayload;

// ─────────────────────────────────────────────────────────────────────────────
// 终端镜像（ADR-0094）—— desktop 右栏「终端镜像」面板
//
//   控制：invoke 'shanhai.terminal.control'（窄通道；desktop 主进程直调
//         kernel 的 TerminalsServiceHandle，不经 pool、不进 MCP）；
//   推送：webContents.send('shanhai.terminal.event', payload)
//         —— 与 shanhai.browser.preview.event 同型专用推送通道，不进
//         shanhai.event 信封、不落 SQLite（输出流是高频 UI 流）。
//   接管（决策 3）：attach → owner='user'，terminal_send 被拒；detach 交还。
// ─────────────────────────────────────────────────────────────────────────────

/** 'shanhai.terminal.control' params */
export interface TerminalControlParams {
  action: 'list' | 'attach' | 'detach' | 'input' | 'resize' | 'kill' | 'snapshot';
  sessionId: string;
  terminalId?: string;
  /** action='input'：键盘写回 stdin 的原始按键序列（含控制字符，如 \r / \x03） */
  data?: string;
  cols?: number;
  rows?: number;
  /**
   * action='snapshot'：最多返回多少字符（服务端按行首对齐截尾部）。
   * 缺省 8000（模型「看这一屏」节流语义）；面板/浮层重挂载补全传大值
   * （如 512KB，对应服务端 MAX_BUFFER_CHARS）以重建完整历史。
   */
  maxChars?: number;
}

/** 'shanhai.terminal.control' result */
export interface TerminalControlResult {
  ok: true;
  /** 人读回执（与 BrowserPreviewControlResult.text 同型） */
  text: string;
  /** list / attach / detach 后的活跃终端视图（面板据此刷新标签与状态） */
  terminals?: import('./tool.ts').TerminalSessionInfo[];
  /** snapshot 后的清洗尾部文本（面板重挂载时重建 xterm 内容） */
  snapshot?: { terminalId: string; data: string; backend: string };
}

/** 输出流（'shanhai.terminal.event' 推送）：原始 ANSI 流，xterm.js 直吃。 */
export interface TerminalOutputEventPayload {
  kind: 'output';
  sessionId: string;
  terminalId: string;
  data: string;
  at: number;
}

/** 状态变化（'shanhai.terminal.event' 推送）：alive/exit/owner 变化后的全量视图。 */
export interface TerminalStateEventPayload {
  kind: 'state';
  sessionId: string;
  terminal: import('./tool.ts').TerminalSessionInfo;
}

export type TerminalEventPayload = TerminalOutputEventPayload | TerminalStateEventPayload;

// ─────────────────────────────────────────────────────────────────────────────
// 工作区（项目目录）绑定 —— 选择目录 / 多项目切换
//
//   channel 走 IPC_ROUTER_SKIPLIST：desktop 主进程直挂 ipcMain.handle，
//   因为「选择目录」需要 Electron dialog 与 BrowserWindow 关联，IpcRouter
//   保持零 electron 依赖（单测可在纯 Node 下跑）。
// ─────────────────────────────────────────────────────────────────────────────

/** 一个已登记项目在 UI 侧的视图 */
export interface WorkspaceProjectView {
  /** 规范化后的绝对路径（工作区绑定的唯一基准） */
  root: string;
  /** 展示名（目录 basename） */
  name: string;
  lastOpenedAt: IsoTimestamp;
  /** 是否为当前激活项目 */
  active: boolean;
  /** 目录当前是否仍存在（缺失时 UI 置灰并提示重新选择） */
  missing: boolean;
}

/** shanhai.workspace.list result */
export interface WorkspaceListResult {
  activeRoot: string | null;
  projects: WorkspaceProjectView[];
}

/** shanhai.workspace.pick result（用户取消时 cancelled=true） */
export interface WorkspacePickResult {
  cancelled: boolean;
  state: WorkspaceListResult;
}

/** shanhai.workspace.open params */
export interface WorkspaceOpenParams {
  root: string;
}

/** shanhai.workspace.remove params */
export interface WorkspaceRemoveParams {
  root: string;
}

/**
 * shanhai.workspace.openTerminal / shanhai.workspace.reveal params。
 *   root 必须是已登记（workspaces.json）且磁盘仍存在的项目根；
 *   主进程会再做一次白名单 + 目录校验，不信任渲染进程传入的任意路径。
 */
export interface WorkspaceLaunchParams {
  root: string;
}

/** 快捷打开（终端 / 资源管理器）统一回包；失败走 envelope.error */
export interface WorkspaceLaunchResult {
  opened: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// 资源卡片（ADR-0088 · ResourceRef）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * shanhai.resource.stat / open / reveal params。
 *   - path 可以是绝对路径或相对 workspaceRoot 的路径；
 *   - workspaceRoot 仅作为相对路径的解析基准，主进程会校验它属于已登记项目；
 *   - 主进程最终用 realpath 做越界 / symlink 校验，不信任渲染进程。
 */
export interface ResourceStatParams {
  path: string;
  workspaceRoot?: string;
}

export type ResourceStatReason = 'nonexistent' | 'outside_workspace' | 'not_file' | 'denied';

/** shanhai.resource.stat result（不抛错；exists=false 时带 reason） */
export interface ResourceStatResult {
  exists: boolean;
  /** 解析后的绝对路径；无法解析时回填入参 */
  path: string;
  name: string;
  bytes: number;
  mime: string;
  kind: ResourceKind;
  mtimeMs: number;
  reason?: ResourceStatReason;
}

/** shanhai.resource.open / reveal params */
export type ResourceActionParams = ResourceStatParams;

/** shanhai.resource.open / reveal result */
export interface ResourceActionResult {
  opened: boolean;
}

/** open / remove 的统一回包：变更后的完整状态 */
export type WorkspaceStateResult = WorkspaceListResult;

// ─────────────────────────────────────────────────────────────────────────────
// 会话级目录绑定 —— 每条会话一个项目目录（多项目并行）
// ─────────────────────────────────────────────────────────────────────────────

/** shanhai.session.setWorkspace params */
export interface SessionWorkspaceSetParams {
  sessionId: string;
  /** 目标项目目录（绝对路径或可解析路径） */
  root: string;
}

/** shanhai.session.setWorkspace result */
export interface SessionWorkspaceSetResult {
  sessionId: string;
  /** 归一化后的绝对路径 */
  workspaceRoot: string;
  /** 由 workspaceRoot 稳定派生的 ProjectKeyId */
  projectKey: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 皮肤系统 —— AI 生成 / 用户导入的皮肤配色管理
// ─────────────────────────────────────────────────────────────────────────────

/** 皮肤视图（IPC 返回给 renderer 的形态） */
export interface SkinView {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  isActive: boolean;
  source: 'builtin' | 'ai-generated' | 'user-imported' | 'user';
  tokens: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

/** shanhai.skin.list result */
export interface SkinListResult {
  skins: SkinView[];
}

/** shanhai.skin.get params */
export interface SkinGetParams {
  id: string;
}

/** shanhai.skin.get result */
export interface SkinGetResult {
  skin: SkinView;
}

/** shanhai.skin.save params */
export interface SkinSaveParams {
  id?: string;
  name: string;
  description?: string;
  source?: 'builtin' | 'ai-generated' | 'user-imported' | 'user';
  tokens: Record<string, string>;
}

/** shanhai.skin.save result */
export interface SkinSaveResult {
  skin: SkinView;
}

/** shanhai.skin.delete params */
export interface SkinDeleteParams {
  id: string;
}

/** shanhai.skin.delete result */
export interface SkinDeleteResult {
  deleted: boolean;
}

/** shanhai.skin.setDefault params */
export interface SkinSetDefaultParams {
  id: string;
}

/** shanhai.skin.setDefault result */
export interface SkinSetDefaultResult {
  ok: true;
}

/** shanhai.skin.setActive params */
export interface SkinSetActiveParams {
  id: string;
}

/** shanhai.skin.setActive result */
export interface SkinSetActiveResult {
  ok: true;
}

/** shanhai.skin.reset params（重置为默认皮肤，清除激活状态） */
export type SkinResetParams = Record<string, never>;

/** shanhai.skin.reset result */
export interface SkinResetResult {
  ok: true;
}
