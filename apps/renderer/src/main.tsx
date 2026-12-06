import type {
  CheckpointPlanView,
  CheckpointRollbackView,
  PendingInput,
  RunStatus,
  SendMode,
  SensitiveFinding,
  TodoListItem,
  TurnCheckpointView,
  UserQuestion,
  ViewEnvelope,
} from '@shanhai/contracts';
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { type ChannelStatus, ChannelStatusBar } from './app/channel-status.tsx';
import {
  type EmbeddingConsentRecord,
  PrivacyConsentDialog,
} from './app/embedding-consent-dialog.tsx';
import {
  Dashboard,
  InputBox,
  PermissionDialog,
  PerTurnCacheHits,
  TodoStrip,
  UncommittedSnapshotBanner,
  YoloPanel,
} from './app/layout.tsx';
import type {
  McpServerListEntryView,
  McpToolView,
  McpTransport,
} from './app/mcp-settings-panel.tsx';
import { ModelSwitcher } from './app/model-switcher.tsx';
import type {
  PermissionMode,
  PermissionRuleView,
  PermissionScope,
} from './app/permission-rules.tsx';
import { ProjectSwitcher, type WorkspaceProjectItem } from './app/project-switcher.tsx';
import type {
  ScheduleCreateDraft,
  ScheduleRunView,
  ScheduleTaskView,
} from './app/schedule-panel.tsx';
import type { SkillCatalogView, SkillsOriginFilter } from './app/skills-catalog.tsx';
import { type SpanDetailView, type SpanView, TracePanel } from './app/trace.tsx';
import { RemoteBridgePill } from './components/banners/RemoteBridgePill.tsx';
// Wave 3c / ADR-0092：右栏浏览器预览投屏面板
import { BrowserPreviewPanel } from './components/browser/BrowserPreviewPanel.tsx';
import { AskUserDialog } from './components/chat/AskUserDialog.tsx';
import {
  RunBubble,
  type RunToolCallLite,
  type RunTurnView,
  UserChoiceBubble,
  UserMessageBubble,
} from './components/chat/ChatMessage.tsx';
import { MessageNavigator } from './components/chat/MessageNavigator.tsx';
import { QuickLaunch } from './components/chat/QuickLaunch.tsx';
import { MissionDrawer } from './components/overlays/MissionDrawer.tsx';
import { ScheduleDrawer } from './components/overlays/ScheduleDrawer.tsx';
import { SettingsDialog, type SettingsTab } from './components/overlays/SettingsDialog.tsx';
import { SessionList } from './components/session/SessionList.tsx';
// ADR-0094：右栏终端镜像面板（xterm.js + 接管/交还）
import { TerminalMirrorPanel } from './components/terminal/TerminalMirrorPanel.tsx';
import { CheckpointPanel } from './components/trace/CheckpointPanel.tsx';
import { RollbackDialog } from './components/trace/RollbackDialog.tsx';
import { useDashboardPanelProps } from './hooks/panels/use-dashboard-panel-props.ts';
import { useMcpSettingsPanelProps } from './hooks/panels/use-mcp-settings-panel-props.ts';
import { usePermissionRulesPanelProps } from './hooks/panels/use-permission-rules-panel-props.ts';
import { useSchedulePanelProps } from './hooks/panels/use-schedule-panel-props.ts';
import { useSkillsCatalogPanelProps } from './hooks/panels/use-skills-catalog-panel-props.ts';
import { useTracePanelProps } from './hooks/panels/use-trace-panel-props.ts';
import { useStickToBottom } from './hooks/use-stick-to-bottom.ts';
import type { ShanhaiApi } from './ipc/bridge.ts';
import { type InputAttachment, makeBrowserPreviewFrameAttachment } from './lib/attachments.ts';
import { copyText } from './lib/resource-client.ts';
import { useDensity } from './lib/use-density.ts';
import type { SessionResultBadge } from './store/session-store.ts';

export interface YoloRiskItem {
  key: string;
  label: string;
  detail?: string;
  checked: boolean;
}

export interface AppProps {
  sessions: Array<{ id: string; title: string; updatedAt: string; workspaceRoot?: string }>;
  activeSessionId: string | null;
  busy: boolean;
  /**
   * 工作区入口闸门：locked = 顶栏只让看不让切；open = draft，可切。
   *   由 store.workspaceGate 派生；store-to-props.mergeSessionStore 写进来。
   *   缺省 = 'open'（AppPropsBootstrap 未接 / 旧装配 / 单测）。
   */
  workspaceGate?: 'open' | 'locked';
  // docs/PLAN-multi-session-parallel P5：并行运行中 sessionId 集合（侧栏徽标 + tab 状态）；
  //   由 store-to-props.mergeSessionStore 从 runsBySession.streaming 派生。
  runningSessionIds?: readonly string[];
  /**
   * §Sidebar-result-badge — sessionId → 结果徽标种类。
   *   语义：“这条会话有结果，你还没看”（点进会话即清除）。
   *   - completed：正常跑完
   *   - failed：失败 / 超时
   *   - interrupted：被中断 / 预算超限
   *   - attention：跑完但卡在等你回答
   *   由 store.unreadResults 投影（见 store-to-props / AppPropsBootstrap）。
   */
  sessionResultBadges?: Readonly<Record<string, SessionResultBadge>>;
  /**
   * P0/P1：当前 active session 是否有 run 在跑（per-session，不是全局 busy）。
   *   InputBox / ModelSwitcher 用它 —— 多会话并行时 A 在跑不影响 B 的输入。
   */
  activeSessionBusy?: boolean;
  /** P1：当前 active session 排队中的消息（主进程真相源的投影） */
  pendingInputs?: readonly PendingInput[];
  /** P1：取消一条排队中的消息 */
  onCancelPendingInput?: (pendingId: string) => void;
  /**
   * P2-9：当前 active session 的 todo 清单（`todo.updated` 事件投影）。
   *   空 / 缺省 = 不渲染输入框上方的任务条。
   */
  todos?: readonly TodoListItem[];
  // §11.2 / §19 M5-15 — YOLO 状态
  //   visible=true 时 YoloPanel 自动渲染；TTL 由 YoloPanelContainer 每 1s 刷新
  yolo: {
    visible: boolean;
    workspaceRoot: string | null;
    // ISO 字符串；null = 永不过期
    expiresAt: string | null;
    // 用户已勾选的风险清单
    understoodRisks: readonly YoloRiskItem[];
  };
  // §10.4 规则 3 / §47：probeUncommittedSnapshot() 结果
  //   非空 + hasUncommitted=true 时 banner 自动显示
  uncommittedSnapshot?: {
    hasUncommitted: boolean;
    checkpointId?: string;
    reason?: string;
  } | null;
  dashboard: {
    /**
     * §C-rightpane-session-agg（向后兼容）：**deprecated**，命名误导（其实是 token 不是 cost）。
     *   新实现走 SessionDashboardStore → sessionDashboardRecord.promptTokens 等。
     *   这里保留是为了不让 100+ 测试在本次 PR 集中变更；下个 PR 统一清理。
     */
    contextUsageRatio: number;
    cachedRatio: number;
    promptCost: number;
    completionCost: number;
    cachedCost: number;
    totalCost: number;
    /**
     * §C-rightpane-session-agg：右栏「本会话」视图真值（来自 SessionDashboardStore）。
     *   - contextUsedTokens / contextWindowTokens：上下文占用数值显示（已用 / 上限）
     *   - promptTokens / completionTokens / cachedTokens：token 累计真值
     *   - cacheHitRatio：本会话缓存命中率（null = 无数据）
     *   - status：loading 阶段显示占位符；ready 后用真值；error 仍显示旧值但加红点
     * §C-rightpane-session-agg：本会话视图真值（来自 SessionDashboardStore）。可选：
     *   - 旧 caller / 测试 fixture 不传：Dashboard 组件以「idle 默认值」渲染
     *   - AppPropsBootstrap 注入了完整 sessionDashboard 对象
     */
    sessionDashboard?: {
      contextUsedTokens: number;
      contextWindowTokens: number;
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      cacheHitRatio: number | null;
      /**
       * §Cache-diag / P1：逐次 LLM 请求的缓存命中明细（每轮命中率 + 冷启动标记）。
       *   - 未拉取时为空数组（UI 显示「暂无数据」）
       */
      cacheHitRequests?: Array<{
        seq: number;
        at: string;
        runId: string | null;
        promptTokens: number;
        cachedTokens: number;
        cacheableTokens: number;
        coverageRatio: number | null;
        prevPromptTokens: number | null;
        isChainBreak: boolean;
        isColdStart: boolean;
      }>;
      /**
       * §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度（单次真值）。
       *   - 与 contextUsedTokens 关系：contextUsedTokens = lastPromptTokens ?? 0
       *   - null 表示 recordCount=0（该 sid 从未跑过 run）
       *   - 实时对话中：run.completed event 把 ev.usage.promptTokens 单值覆盖到此处
       */
      lastPromptTokens?: number | null;
      status: 'idle' | 'loading' | 'ready' | 'error';
      lastUpdatedAt: string | null;
      /** status==='error' 时携带的错误码（E_NOT_READY / E_BAD_REQUEST / 其它） */
      errorCode?: string | null;
    };
  };
  /**
   * §19 M5-08 / ADR-0042 Step 1：消息按 sessionId 分组。
   *   优先用 `messagesBySession`，未传则回退到单数组 `messages`（单 session 兼容）。
   *   切 tab（activeSessionId 切换）不重新订阅、不丢流；caller（store）持续收全 session 流。
   */
  messagesBySession?: Record<
    string,
    Array<{
      id: string;
      /** §P2-D：扩到 assistant —— 历史会话按需加载时（无 run 流可重建），把
       *   `message.completed` 的 assistant 文本也直接塞进 messages 数组。
       *   §human-input §cross-restart-recovery：扩到 'user_choice' —— ask_user
       *   用户选项的不可交互回显（meta 含 questions + answers）。 */
      role: 'system' | 'user' | 'assistant' | 'user_choice';
      text: string;
      timestamp: string;
      streaming?: boolean;
      /** P2 steer：该 user 消息是某 run 运行期间的插话（渲染排到该 run 之前） */
      steerRunId?: string;
      /**
       * §human-input §cross-restart-recovery：role='user_choice' 时填结构化问答
       *   数据。UserChoiceBubble 渲染时读 userChoice.questions / answers。
       */
      meta?: {
        userChoice?: {
          questions: Array<{
            question: string;
            header: string;
            multiSelect: boolean;
            options: Array<{ label: string; description: string }>;
          }>;
          answers: Array<{
            questionIndex: number;
            header: string;
            question: string;
            selectedLabels: string[];
          }>;
          runId: string;
        };
      };
    }>
  >;
  /**
   * v1.83 §B：每个 session 的 run 聚合（assistant 主气泡 + 折叠思考 + 折叠工具）。
   *   渲染时与 user messages 按时间交叉。
   */
  runsBySession?: Record<
    string,
    Array<{
      runId: string;
      /**
       * §Bug5 §timeout-cleanup：status 包含 'timeout'（5min ask_user 没答时
       *   orchestrator.handleAskUserTimeout 触发）—— 用 RunStatus 联合避免
       *   contracts 加新枚举值时这里漏改。
       */
      status: 'running' | 'aborted' | RunStatus;
      streaming: boolean;
      text: string;
      reasoning: string;
      /** §Reasoning-UI：按 LLM 轮次聚合的思考 / 工具（见 RunTurnView） */
      turns: RunTurnView[];
      startedAt: string;
      finishedAt?: string;
      errorMessage?: string;
      /** §Run-process：思考总字数（历史会话 summary 模式下来自主进程摘要） */
      reasoningChars?: number;
      /** §Run-process：运行过程明细是否已懒加载 */
      processLoaded?: boolean;
      /** §Run-process：运行过程明细懒加载进行中 */
      processLoading?: boolean;
      /** §Run-process：本 run 来自历史事件流（折叠块一律默认折叠） */
      fromHistory?: boolean;
      toolCalls: Array<{
        toolCallId: string;
        name: string;
        argsSummary: string;
        status: 'running' | 'succeeded' | 'failed' | 'denied' | 'aborted' | 'pending';
        isError: boolean;
        resultPreview?: string;
        resultFull?: string;
        /** ADR-0088：结构化视图（存在时优先于纯文本） */
        view?: ViewEnvelope;
        durationMs?: number;
        startedAt: string;
      }>;
    }>
  >;
  messages: Array<{
    id: string;
    /** §P2-D：扩到 assistant —— 历史 session 按需加载时把 assistant 文本也带回来。
     *  §human-input §cross-restart-recovery：扩到 'user_choice' —— ask_user 用户
     *  选项的不可交互回显（meta 含 questions + answers）。 */
    role: 'system' | 'user' | 'assistant' | 'user_choice';
    text: string;
    timestamp: string;
    streaming?: boolean;
    /** P2 steer：该 user 消息是某 run 运行期间的插话（渲染排到该 run 之前） */
    steerRunId?: string;
    /** §M4-18-a：user 消息附带的图片 / 文本 / 文件附件（正文不在这里） */
    attachments?: Array<{
      kind: 'image' | 'text' | 'file';
      name: string;
      mimeType: string;
      dataUrl?: string;
      size?: number;
      status?: 'ready' | 'needs_decision' | 'unsupported' | 'failed';
      reason?: string;
    }>;
    meta?: {
      userChoice?: {
        questions: Array<{
          question: string;
          header: string;
          multiSelect: boolean;
          options: Array<{ label: string; description: string }>;
        }>;
        answers: Array<{
          questionIndex: number;
          header: string;
          question: string;
          selectedLabels: string[];
        }>;
        runId: string;
      };
    };
  }>;
  tools: Array<{
    name: string;
    argsSummary: string;
    status:
      | 'pending'
      | 'awaiting_permission'
      | 'running'
      | 'succeeded'
      | 'failed'
      | 'denied'
      | 'aborted'
      | 'externalized';
    durationMs?: number;
    resultPreview?: string;
    isError: boolean;
  }>;
  pendingPermission?: {
    sessionId: string;
    requestId: string;
    tool: string;
    tier: 'read' | 'write' | 'execute' | 'network' | 'destructive';
    argsSummary: string;
    diffPreview?: string;
    command?: string;
    /** 敏感操作判定结果（越界 / 外部脚本 / 提权 / 破坏性 …） */
    findings?: readonly SensitiveFinding[];
    /** true = critical 敏感项，只允许「仅本次允许」 */
    requiresReview?: boolean;
    /**
     * 提醒强度（步骤 4）。'modal' = 弹模态框要求人工决策（缺省）；
     *   'notice' = 弱提醒，可在工具卡片上打标而不阻塞流程。
     */
    promptLevel?: 'modal' | 'notice';
    /** 灰色区分类器裁决（balanced 模式） */
    classifier?: { risk: 'low' | 'medium' | 'high'; reversible: boolean; reasonCode: string };
    /** 该操作是否可回滚（工作区内 + 写前快照） */
    reversible?: boolean;
    /** 本次判定生效的审批模式 */
    mode?: 'strict' | 'balanced' | 'open';
    /** 操作类别键（同一类操作共享） */
    classKey?: string;
  } | null;
  /**
   * 项目（工作区）绑定视图。缺省 = caller 未接 workspace IPC，不渲染切换器。
   */
  workspace?: {
    activeRoot: string | null;
    projects: readonly WorkspaceProjectItem[];
    busy: boolean;
    error: string | null;
    /**
     * 'session' = 有活动会话，选择目录 = 绑定到该会话；
     * 'draft' = 尚未建会话，选择目录 = 下一个新会话的默认目录。
     */
    context?: 'session' | 'draft';
    /**
     * 'open' = draft，可切；'locked' = 有会话激活，顶栏只让看不让切。
     *   AppProps.workspace.gate 与 AppPropsBootstrap 用 store 同步。
     */
    gate: 'open' | 'locked';
  };
  /** 打开系统目录选择器并绑定为当前项目 */
  onPickWorkspace?(): void;
  /** 在工作根打开系统终端（cmd.exe / Terminal.app） */
  onOpenTerminal?(root: string): void;
  /** 在资源管理器打开工作根 */
  onRevealWorkspace?(root: string): void;
  /** 快捷入口失败提示（caller 负责超时清除） */
  workspaceLaunchError?: string | null;
  /** 切换到已登记项目 */
  onOpenWorkspace?(root: string): void;
  /** 从列表移除项目（不删除磁盘目录） */
  onRemoveWorkspace?(root: string): void;
  /**
   * 锁态点击触发器时的轻提示回调（AppPropsBootstrap 内通常只 warn；
   *   接入 toast / tip 系统时再覆盖）。
   */
  onWorkspaceLockedHint?(): void;
  onSend(text: string, mode?: SendMode, attachments?: readonly InputAttachment[]): void;
  onInterrupt(): void;
  onDecidePermission(
    decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global',
  ): void;
  // §human-input：ask_user 工具挂起时由 question.asked 事件驱动此字段。
  //   renderer 弹 AskUserDialog；提交后 onAnswerQuestion 调 IPC 'shanhai.question.answer'。
  //   §Bug3：sessionId 字段是挂起发生时的 sid（不是 activeSessionId）—— 跨 session
  //   切 tab 后提交答案也带原 sid，让 IPC / kernel 拿到正确上下文。
  pendingQuestion?: {
    sessionId: string;
    requestId: string;
    runId: string;
    questions: readonly UserQuestion[];
  } | null;
  // §human-input §Bug2：所有挂起请求的 per-session 缓存 —— 给侧栏 SessionList
  //   用于「哪些 session 有未答 ask」徽标 + 派生 selectedSessionIds-by-pending。
  pendingQuestionsBySession?: Record<
    string,
    {
      sessionId: string;
      requestId: string;
      runId: string;
      questions: readonly UserQuestion[];
    }
  >;
  onAnswerQuestion?(input: {
    sessionId: string;
    requestId: string;
    answers: Record<string, string>;
    custom?: Record<string, string>;
  }): void;
  // §Bug4：取消按 requestId —— 不再 abort run，仅清 ask_user 挂起。
  onCancelQuestion?(input: { sessionId: string; requestId: string; runId: string }): void;
  onSelectSession(id: string): void;
  onCreateSession(): void;
  /** v1.84+ 在指定项目目录下新建会话（侧栏 hover「+」按钮触发） */
  onCreateInProject?(workspaceRoot: string): void;
  /**
   * §branch — 会话分支：把「截至某个 run 结论」的上下文完整复刻到新会话，
   *   并自动切换过去。不传 → 不渲染分支按钮。
   */
  onBranch?(input: { sourceSessionId: string; runId: string }): void;
  /**
   * §Run-process — 懒加载某个 run 的「运行过程」明细（思考全文 + 工具结果）。
   *   历史会话以 summary 模式加载 → 折叠块里只有摘要计数；
   *   用户点开折叠块时才调本回调拉明细。不传 → 不懒加载。
   */
  onLoadProcess?(input: { sessionId: string; runId: string }): void;
  // §19 M5+ / v1.92+ Models-rescue：模型切换回调（chat 头部 ModelSwitcher.onChanged）。
  //   不传 → ModelSwitcher 不会触发回写，但 useShanhaiActions 仍可独立跑（只是
  //   session.create 时拿不到 modelId，落 echo fallback —— 旧行为兼容）。
  onModelChanged?: (input: { modelId: string | null; model: unknown }) => void;
  /** §P2-D — 单条删除（不传则 SessionList 不显示删除按钮） */
  onDeleteSession?: ((id: string) => void) | undefined;
  /** §P2-D — 清空所有（不传则不显示「清空」按钮） */
  onClearAllSessions?: (() => void) | undefined;
  // （原 v1 任务面板字段已随 §10.6 v1 下线移除；定时任务统一走下方 schedule 域）
  // §10.6 v2：定时任务面板数据 + 回调（caller 负责 invoke IPC；App 仅纯展示）
  //   全部 optional —— 不传 scheduleTasks 的 caller 不渲染该面板（向后兼容）
  scheduleTasks?: ScheduleTaskView[];
  scheduleHistory?: ScheduleRunView[];
  scheduleSelectedId?: string | null;
  scheduleBusy?: boolean;
  scheduleError?: string | null;
  scheduleFormVisible?: boolean;
  scheduleWorkspaceRoot?: string;
  onSelectSchedule?(id: string): void;
  onOpenScheduleForm?(): void;
  onCloseScheduleForm?(): void;
  onCreateSchedule?(draft: ScheduleCreateDraft): void;
  onTriggerSchedule?(id: string): void;
  onPauseSchedule?(id: string): void;
  onResumeSchedule?(id: string): void;
  onDeleteSchedule?(id: string): void;
  // §19 M5-16 / ADR-0045：权限规则管理面板数据 + 回调（caller 负责 invoke IPC）
  //   全部 optional —— 不接 guard store 的 caller 不传也能渲染（向后兼容）
  permissionRules?: readonly PermissionRuleView[];
  permissionRulesScope?: PermissionScope;
  permissionRulesBusy?: boolean;
  permissionRulesError?: string | null;
  onFilterPermissionRules?(next: PermissionScope): void;
  onRemovePermissionRule?(id: string): void;
  /** 重新拉取规则列表（打开「设置 → 权限」时调用，审批沉淀的规则无需重启可见） */
  onRefreshPermissionRules?(): void;
  /** 重新拉取最近审批历史（与规则列表分开：历史包含「允许一次」） */
  onRefreshPermissionHistory?(): void;
  /** 审批模式（strict / balanced / open）；由 caller 通过 IPC 读写 */
  permissionMode?: PermissionMode;
  onSetPermissionMode?(mode: PermissionMode): void;
  /** 规则启停（不删除，便于恢复） */
  onSetPermissionRuleEnabled?(id: string, enabled: boolean): void;
  /** 规则试算（只读；argsText 由 caller 解析 JSON） */
  onPreviewPermissionRules?(input: { toolName: string; argsText: string }): void;
  // §19 M4-09 / ADR-0052：Skills 加载器面板数据 + 回调（caller 负责 invoke IPC）
  //   全部 optional —— 不接 skills store 的 caller 不传也能渲染（向后兼容）
  skillsCatalog?: readonly SkillCatalogView[];
  skillsOriginFilter?: SkillsOriginFilter;
  skillsTotalCount?: number;
  skillsActivatedCount?: number;
  skillsBusy?: boolean;
  skillsError?: string | null;
  onChangeSkillsOriginFilter?(next: SkillsOriginFilter): void;
  onActivateSkill?(name: string): void;
  onDeactivateSkill?(name: string): void;
  /** §19 M4-09 修复：禁用 / 解除禁用 skill */
  onDisableSkill?(name: string): void;
  onEnableSkill?(name: string): void;
  /** DeepSeek Harness 语义：重新扫描技能目录（热更新兜底） */
  onReloadSkills?(): void;
  // §19 M4-04 / ADR-0062：MCP 管理 UI 数据 + 回调（caller 负责 invoke IPC）
  //   全部 optional —— 不接 MCP store 的 caller 不传也能渲染（向后兼容）
  mcpServers?: readonly McpServerListEntryView[];
  mcpBusy?: boolean;
  mcpError?: string | null;
  mcpShowAdd?: boolean;
  mcpAddBusy?: boolean;
  mcpAddError?: string | null;
  mcpExpandedServerId?: string | null;
  mcpToolsByServer?: Readonly<Record<string, readonly McpToolView[]>>;
  mcpToolsBusyByServer?: Readonly<Record<string, boolean>>;
  mcpToolsErrorByServer?: Readonly<Record<string, string | null>>;
  onRefreshMcp?(): void;
  onOpenMcpAdd?(): void;
  onCancelMcpAdd?(): void;
  onAddMcpServer?(input: {
    id: string;
    transport: McpTransport;
    command: string;
    args: string;
    timeoutMs: number;
  }): void;
  onToggleMcpEnabled?(serverId: string): void;
  onReconnectMcp?(serverId: string): void;
  onRemoveMcpServer?(serverId: string): void;
  onToggleMcpExpand?(serverId: string): void;
  onLoadMcpTools?(serverId: string): void;
  // §10.4 规则 3 / §47：用户对未提交 snapshot 的决策
  //   - onKeepUncommitted：保留当前 worktree（信任半成品）→ 调 runtime.clearUncommittedSnapshot()
  //   - onRollbackUncommitted：回滚到 checkpoint（撤销半成品）→ 调 checkpoint_restore(checkpointId) + clearUncommittedSnapshot()
  onKeepUncommitted?(): void;
  onRollbackUncommitted?(): void;
  // §19 M5-15 — YOLO 面板的用户操作
  //   - onDisableYolo：用户点「关闭 YOLO」→ 父组件调 Guard.setYolo(false)
  //   - onConfirmYolo：用户点「确认开启 / 续期」→ 父组件校验勾选 + 路径匹配后调 Guard.setYolo(true, ...)
  //   - onToggleYoloRisk(key, next)：切换某项勾选状态
  onDisableYolo?(): void;
  onConfirmYolo?(): void;
  onToggleYoloRisk?(key: string, next: boolean): void;
  // ─── 一键回退（本轮输入之前的文件 + 对话） ─────────────────────────
  //   checkpoints 只包含 activeSessionId 的回退点（多会话隔离）
  checkpoints?: readonly TurnCheckpointView[];
  checkpointsLoading?: boolean;
  checkpointsError?: string | null;
  onRefreshCheckpoints?(): void;
  /** dry-run 预检：返回受影响文件 / 冲突 / 将丢弃消息数 */
  onPlanCheckpointRollback?(
    checkpointId: string,
  ): Promise<
    { ok: true; plan: CheckpointPlanView } | { ok: false; error: string; conflicts?: string[] }
  >;
  /** 执行回退；成功后 caller 负责刷新回退点列表 */
  onConfirmCheckpointRollback?(
    checkpointId: string,
    force: boolean,
  ): Promise<
    | { ok: true; result: CheckpointRollbackView; promptText: string | null }
    | { ok: false; error: string; conflicts?: string[] }
  >;
  // §19 M5-18 / ADR-0048：仪表盘 v2（4 channel 数据 + 回调；caller 负责 invoke IPC）
  //   全部 optional —— 不接 usage store 的 caller 不传也能渲染（向后兼容）
  dashboardV2?: {
    scope: 'today' | 'month' | 'all';
    byRole: ReadonlyArray<{
      role: string;
      totalCostUsd: number;
      totalPromptTokens: number;
      totalCompletionTokens: number;
      totalCachedTokens: number;
      callCount: number;
    }>;
    byModel: ReadonlyArray<{
      providerId: string;
      modelId: string;
      totalCostUsd: number;
      totalPromptTokens: number;
      totalCompletionTokens: number;
      totalCachedTokens: number;
      callCount: number;
    }>;
    cacheHitSeries: ReadonlyArray<{
      date: string;
      totalPromptTokens: number;
      totalCachedTokens: number;
      hitRatio: number;
    }>;
    budgetStatus: {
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
      asOfIsoTimestamp: string;
    };
    busy: boolean;
    error: string | null;
  };
  onRefreshDashboardV2?(): void;
  onChangeDashboardV2Scope?(scope: 'today' | 'month' | 'all'): void;
  // §19 M5-17 / ADR-0051：Trace 浏览器（caller 负责 invoke IPC shanhai.trace.query / get；
  //   全部 optional —— 不接 trace store 的 caller 不传也能渲染（向后兼容））
  traceRunId?: string;
  traceSpans?: readonly SpanView[];
  traceDetail?: SpanDetailView;
  traceSelectedSpanId?: string | null;
  traceBusy?: boolean;
  traceError?: string | null;
  onTraceRunIdChange?(value: string): void;
  onRefreshTrace?(): void;
  onSelectTraceSpan?(id: string | null): void;
  onCloseTraceDetail?(): void;
  // §19 M3-01 / ADR-0056：channel 状态（embedding / vector / semantic + 降级原因）
  //   缺省 / undefined = caller 没接 IPC，不渲染状态条（向后兼容）。
  channelStatus?: ChannelStatus | null;
  // §19 M3-02 v2 / ADR-0060：API embedding 用户同意状态（caller 负责 invoke
  //   shanhai.embedding.consent.{check,grant,revoke}；全部 optional —— 不接 consent
  //   store 的 caller 不传也不挂 dialog，向后兼容）
  embeddingConsent?: {
    granted: boolean;
    record: EmbeddingConsentRecord | null;
    busy: boolean;
    error: string | null;
    /** caller 显式标记 dialog 关闭（用户点 decline / 同意成功后） */
    dismissed: boolean;
    /** 用户取消后是否要主动关 API embedding（false = 仅 dismiss，下次启动仍弹） */
    revokeOnDecline?: boolean;
  } | null;
  onAgreeEmbeddingConsent?(): void;
  onDeclineEmbeddingConsent?(): void;
  onLearnMoreEmbeddingConsent?(): void;
}

/**
 * §19 M5-15 — YOLO 面板容器（stateful，setInterval 1s 刷新 TTL）
 *   抽离 hooks 到独立组件，让外层 App 保持纯函数式（§0.1 硬规则 9）。
 *   `Date.now()` 由 react-dom/server 渲染时调用；测试可用 `vi.useFakeTimers()` + `vi.setSystemTime`
 *   控制时基；Node 环境无 jsdom → 不验证「setInterval 实际触发次数」，仅验证初始 + 跨时刻渲染输出。
 */
function YoloPanelContainer(props: {
  visible: boolean;
  workspaceRoot: string;
  expiresAt: string | null;
  understoodRisks: readonly YoloRiskItem[];
  onToggleRisk?(key: string, next: boolean): void;
  onDisable?(): void;
  onConfirm?(): void;
}): ReactNode {
  // 初始时间由 Date.now() 取；useState 的 initializer 形式避免每次 render 都重新计算
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    // §11.2 规则 5：永不过期 → 不需要刷新
    if (!props.visible || props.expiresAt === null) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [props.visible, props.expiresAt]);
  if (!props.visible || props.workspaceRoot === null) return null;
  return (
    <YoloPanel
      visible
      workspaceRoot={props.workspaceRoot}
      expiresAt={props.expiresAt}
      currentTimeMs={nowMs}
      understoodRisks={props.understoodRisks}
      {...(props.onToggleRisk ? { onToggleRisk: props.onToggleRisk } : {})}
      {...(props.onDisable ? { onDisable: props.onDisable } : {})}
      {...(props.onConfirm ? { onConfirm: props.onConfirm } : {})}
    />
  );
}

// §19 M5-08 / ADR-0042 Step 1：按 activeSessionId 切片 messages
//   - messagesBySession 优先（多 session 并行场景）
//   - 否则回退单数组 messages（单 session 兼容）
function selectVisibleMessages(props: AppProps) {
  if (props.messagesBySession) {
    return props.messagesBySession[props.activeSessionId ?? ''] ?? [];
  }
  return props.messages;
}

// §P1 / ADR-0082：panel hook 全部抽到 hooks/panels/，main.tsx 只导入。
//   （任务书 Mission 无 panel hook；v1 useTaskPanelProps 已随 §10.6 v1 下线移除）
//   范式：context nullable + store handle nullable + useSyncExternalStore + selectXxx(ctx ?? props, state)

// §Dashboard-v2-relocate：原 buildDashboardV2Node 已迁到 SettingsDialog 内 UsagePane；
//   右栏不再渲染全局聚合卡片（与 session 无强绑定的数据）。

// §19 M3-02 v2 / ADR-0060：PrivacyConsentDialog 可见性判定
//   挂起条件（caller 已提供 onAgreeEmbeddingConsent 才挂；向后兼容）：
//     1) channelStatus.embeddingKind === 'api'（说明用户切换到 API 后端）
//     2) embeddingConsent.granted === false（未授权）
//     3) !dismissed（用户未显式 dismiss）
//   reason 从 channelStatus.reason 拿（runtime 已暴露「API embedding requires user consent」）
function isPrivacyConsentDialogVisible(props: AppProps): boolean {
  if (typeof props.onAgreeEmbeddingConsent !== 'function') return false;
  if (!props.embeddingConsent) return false;
  if (props.embeddingConsent.granted) return false;
  if (props.embeddingConsent.dismissed) return false;
  return props.channelStatus?.embeddingKind === 'api';
}

// §19 M3-02 v2 / ADR-0060：抽 PrivacyConsentDialog 装配节点以让 App 主函数 complexity ≤ 15
function buildConsentDialogNode(props: AppProps): ReactNode {
  if (!isPrivacyConsentDialogVisible(props)) return null;
  const consentRecord = props.embeddingConsent?.record ?? null;
  const consentReason = props.channelStatus?.reason ?? null;
  return (
    <PrivacyConsentDialog
      visible
      reason={consentReason}
      endpoint={consentRecord?.endpoint ?? null}
      purpose={consentRecord?.purpose ?? null}
      busy={props.embeddingConsent?.busy === true}
      {...(props.onAgreeEmbeddingConsent ? { onAgree: props.onAgreeEmbeddingConsent } : {})}
      {...(props.onDeclineEmbeddingConsent ? { onDecline: props.onDeclineEmbeddingConsent } : {})}
      {...(props.onLearnMoreEmbeddingConsent
        ? { onLearnMore: props.onLearnMoreEmbeddingConsent }
        : {})}
    />
  );
}

// §19 M5-19 v2 / v1.82 续卡：左 sidebar 用 tab 切换（避免一屏堆十几个 panel）
//   v1.83+ 阶段 C：左栏合并为"活跃 + 历史"两段，任务走顶栏抽屉，
//   MCP/权限/Skills 合并为设置弹窗 —— 5 tab 移除。
//   「山海烛龙」主题：玄黑夜息 + 朱砂赤瞳 + 思源宋体 + 3 栏布局

// ─── ZhTopbarSessionBadge — 顶栏右侧会话 ID（点击即复制） ────────────────────
//
//   - 有会话：渲染完整 sessionId（等宽字体 + title 提示），点击复制到剪贴板，
//     成功后短暂显示「已复制」并回落。
//   - 无会话：显示「等候会话」，不可点。
//   - 复用 lib/resource-client.ts 的 copyText（Clipboard API → textarea 兜底）。
function ZhTopbarSessionBadge({ activeSessionId }: { activeSessionId: string | null }): ReactNode {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(async (): Promise<void> => {
    if (!activeSessionId) return;
    const ok = await copyText(activeSessionId);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1200);
  }, [activeSessionId]);

  if (!activeSessionId) {
    return (
      <span className="zh-topbar-session" data-state="idle">
        等候会话
      </span>
    );
  }

  return (
    <button
      type="button"
      className="zh-topbar-session"
      data-state="active"
      data-copied={copied ? 'true' : 'false'}
      data-testid="zh-topbar-session-id"
      title={`点击复制会话 ID：${activeSessionId}`}
      aria-label={`复制会话 ID：${activeSessionId}`}
      onClick={() => void handleCopy()}
    >
      {copied ? '已复制' : activeSessionId}
    </button>
  );
}

function ZhTopbar({
  activeSessionId,
  channelStatus,
  leftVisible,
  rightVisible,
  missionDrawerOpen,
  settingsOpen,
  workspace,
  onPickWorkspace,
  onOpenWorkspace,
  onRemoveWorkspace,
  onWorkspaceLockedHint,
  onToggleLeft,
  onToggleRight,
  onOpenMissionDrawer,
  onOpenScheduleDrawer,
  scheduleDrawerOpen,
  onOpenSettings,
}: {
  activeSessionId: string | null;
  channelStatus: ChannelStatus | null;
  leftVisible: boolean;
  rightVisible: boolean;
  missionDrawerOpen: boolean;
  settingsOpen: boolean;
  workspace?: AppProps['workspace'];
  onPickWorkspace?: (() => void) | undefined;
  onOpenWorkspace?: ((root: string) => void) | undefined;
  onRemoveWorkspace?: ((root: string) => void) | undefined;
  onWorkspaceLockedHint?: (() => void) | undefined;
  onToggleLeft(): void;
  onToggleRight(): void;
  onOpenMissionDrawer(): void;
  // 必填（2026-12-06 修复回归后收紧）：这两个曾是可选 prop，v1 下线编辑误删调用点
  //   传参后 tsc 沉默、按钮 onClick=undefined → 点击「定时」无反应。改为必填后
  //   任何装配断链直接编译失败。
  onOpenScheduleDrawer(): void;
  scheduleDrawerOpen: boolean;
  onOpenSettings(): void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 自定义 OS 标题栏接管，双击空白切换最大化
    <header
      className="zh-topbar"
      // v1.83+ 阶段 D — 自定义标题栏：整个 topbar 默认拖拽（除 button/input）。
      //   子元素的 -webkit-app-region: no-drag 在 shell.css 里集中声明。
      onDoubleClick={(e) => {
        // 双击切换最大化（与 Windows 默认行为一致）。
        //   命中按钮 / input 时不触发（CSS -webkit-app-region: no-drag 仍允许 click/dblclick 走原生处理）
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, input, select, textarea, a, [role="button"]')) return;
        const w = window as unknown as { shanhai?: ShanhaiApi };
        void w.shanhai?.invoke('shanhai.window.toggleMaximize', {}, '');
      }}
    >
      <div className="zh-brand">
        <span className="zh-brand-mark" aria-hidden="true">
          烛
        </span>
        <span className="zh-brand-name">
          <span className="zh-brand-name-zh">山海烛龙</span>
          <span className="zh-brand-name-en">shanhai-coding</span>
        </span>
      </div>

      {/* 项目（工作区）切换：绑定目录 / 多项目切换。
          仅当 caller 接了 workspace IPC 才渲染（向后兼容旧装配 / 测试）。 */}
      {workspace && onPickWorkspace && onOpenWorkspace && onRemoveWorkspace ? (
        <ProjectSwitcher
          activeRoot={workspace.activeRoot}
          projects={workspace.projects}
          busy={workspace.busy}
          error={workspace.error}
          gate={workspace.gate}
          {...(workspace.context ? { context: workspace.context } : {})}
          {...(onWorkspaceLockedHint ? { onLockedHint: onWorkspaceLockedHint } : {})}
          onPick={onPickWorkspace}
          onOpen={onOpenWorkspace}
          onRemove={onRemoveWorkspace}
        />
      ) : null}

      {/* 视图模式切换（三档：仅中 / 含左 / 全） */}
      <nav className="zh-view-toggle" aria-label="视图布局">
        <button
          type="button"
          className="zh-view-toggle-btn"
          data-mode="center"
          data-active={!leftVisible && !rightVisible ? 'true' : 'false'}
          onClick={() => {
            onToggleLeft();
            if (rightVisible) onToggleRight();
          }}
          aria-pressed={!leftVisible && !rightVisible}
          title="仅中栏（禅言）"
        >
          <span className="zh-view-glyph" aria-hidden="true">
            中
          </span>
          <span className="zh-view-label">仅言</span>
        </button>
        <button
          type="button"
          className="zh-view-toggle-btn"
          data-mode="left"
          data-active={leftVisible && !rightVisible ? 'true' : 'false'}
          onClick={() => {
            if (!leftVisible) onToggleLeft();
            if (rightVisible) onToggleRight();
          }}
          aria-pressed={leftVisible && !rightVisible}
          title="含左栏（卷宗）"
        >
          <span className="zh-view-glyph" aria-hidden="true">
            卷
          </span>
          <span className="zh-view-label">含卷</span>
        </button>
        <button
          type="button"
          className="zh-view-toggle-btn"
          data-mode="full"
          data-active={leftVisible && rightVisible ? 'true' : 'false'}
          onClick={() => {
            if (!leftVisible) onToggleLeft();
            if (!rightVisible) onToggleRight();
          }}
          aria-pressed={leftVisible && rightVisible}
          title="全栏（卷宗 + 烛台）"
        >
          <span className="zh-view-glyph" aria-hidden="true">
            全
          </span>
          <span className="zh-view-label">全栏</span>
        </button>
      </nav>

      {/* v1.83+ 阶段 C：任务书 / 定时任务 / 设置按钮（顶栏常驻；定时任务 §10.6 v2） */}
      <nav className="zh-topbar-tools" aria-label="工具入口">
        <button
          type="button"
          className="zh-topbar-tool-btn"
          data-tool="mission"
          data-active={missionDrawerOpen ? 'true' : 'false'}
          aria-pressed={missionDrawerOpen}
          onClick={onOpenMissionDrawer}
          data-testid="zh-topbar-tool-mission"
          title="任务书 · 规格驱动开发"
        >
          <span className="zh-tool-glyph" aria-hidden="true">
            书
          </span>
          <span className="zh-tool-label">任务书</span>
        </button>
        {/* §10.6 v2：定时任务抽屉触发（多规则：一次性 / 每天 / 每周 / cron） */}
        <button
          type="button"
          className="zh-topbar-tool-btn"
          data-tool="schedule"
          data-active={scheduleDrawerOpen === true ? 'true' : 'false'}
          aria-pressed={scheduleDrawerOpen === true}
          onClick={onOpenScheduleDrawer}
          data-testid="zh-topbar-tool-schedule"
          title="定时任务 · 每天 / 每周 / cron"
        >
          <span className="zh-tool-glyph" aria-hidden="true">
            时
          </span>
          <span className="zh-tool-label">定时</span>
        </button>
        <button
          type="button"
          className="zh-topbar-tool-btn"
          data-tool="settings"
          data-active={settingsOpen ? 'true' : 'false'}
          aria-pressed={settingsOpen}
          onClick={onOpenSettings}
          data-testid="zh-topbar-tool-settings"
          title="设置 · MCP / 权限 / Skills"
        >
          <span className="zh-tool-glyph" aria-hidden="true">
            司
          </span>
          <span className="zh-tool-label">设置</span>
        </button>
      </nav>

      <div className="zh-topbar-spacer" />
      <div className="zh-topbar-meta">
        <ChannelStatusBar status={channelStatus} />
        {/* §remote-resident：配置已启用但飞书桥未装配时点亮（原因见 title / 设置页） */}
        <RemoteBridgePill />
        <ZhTopbarSessionBadge activeSessionId={activeSessionId} />
      </div>
      {/* v1.83+ 阶段 D — 自定义标题栏窗口控制：min / max(或 restore) / close。
       *   macOS 上 OS 自带的红黄绿三色圆点仍走 titleBarStyle:'hidden' 默认行为
       *   出现在窗口左上角；本组按钮不影响 macOS 行为，仅 Windows / Linux 可见。 */}
      <ZhTitleBarControls />
    </header>
  );
}

// ─── ZhTitleBarControls — 窗口控制（min / max / close） ────────────────────────
//
//   - mount 时调 shanhai.invoke('shanhai.window.isMaximized', ...) 拿一次初始态；
//     之后再 subscribe shanhai.onWindowState（main 进程在 maximize / unmaximize /
//     enter-full-screen / leave-full-screen 事件里推 { isMaximized }）保持同步。
//   - 按钮调 shanhai.invoke('shanhai.window.minimize' | 'toggleMaximize' | 'close', ...)。
//   - 所有按钮在 shell.css 里加 .zh-titlebar-control 样式：no-drag 热区 + hover 状态。
function ZhTitleBarControls(): ReactNode {
  const [isMaximized, setIsMaximized] = useState<boolean>(false);
  const apiRef = useRef<ShanhaiApi | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const w = window as unknown as { shanhai?: ShanhaiApi };
    apiRef.current = w.shanhai ?? null;
    if (!apiRef.current) return undefined;
    // 初始态
    void apiRef.current.invoke('shanhai.window.isMaximized', {}, '').then((env) => {
      const result = (env as { result?: unknown }).result;
      if (typeof result === 'boolean') setIsMaximized(result);
    });
    // 订阅后续状态变化
    if (typeof apiRef.current.onWindowState === 'function') {
      return apiRef.current.onWindowState((payload) => {
        if (payload && typeof payload.isMaximized === 'boolean') {
          setIsMaximized(payload.isMaximized);
        }
      });
    }
    return undefined;
  }, []);

  const send = (
    channel: 'shanhai.window.minimize' | 'shanhai.window.toggleMaximize' | 'shanhai.window.close',
  ): void => {
    void apiRef.current?.invoke(channel, {}, '');
  };

  return (
    <div className="zh-titlebar-controls">
      <button
        type="button"
        className="zh-titlebar-control"
        data-control="min"
        onClick={() => send('shanhai.window.minimize')}
        title="最小化"
        aria-label="最小化"
      >
        <svg viewBox="0 0 16 16" width="16" height="16" focusable="false" aria-hidden="true">
          <line x1="3" y1="8" x2="13" y2="8" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
      <button
        type="button"
        className="zh-titlebar-control"
        data-control="max"
        data-maximized={isMaximized ? 'true' : 'false'}
        onClick={() => send('shanhai.window.toggleMaximize')}
        title={isMaximized ? '向下还原' : '最大化'}
        aria-label={isMaximized ? '向下还原' : '最大化'}
      >
        {isMaximized ? (
          // restore：两个错位方框
          <svg viewBox="0 0 16 16" width="16" height="16" focusable="false" aria-hidden="true">
            <rect
              x="2"
              y="5"
              width="8"
              height="8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
            />
            <rect
              x="6"
              y="2"
              width="8"
              height="8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
            />
          </svg>
        ) : (
          // maximize：单方框
          <svg viewBox="0 0 16 16" width="16" height="16" focusable="false" aria-hidden="true">
            <rect
              x="3"
              y="3"
              width="10"
              height="10"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="zh-titlebar-control"
        data-control="close"
        onClick={() => send('shanhai.window.close')}
        title="关闭"
        aria-label="关闭"
      >
        <svg viewBox="0 0 16 16" width="16" height="16" focusable="false" aria-hidden="true">
          <line x1="4" y1="4" x2="12" y2="12" stroke="currentColor" strokeWidth="1.2" />
          <line x1="12" y1="4" x2="4" y2="12" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
    </div>
  );
}

function ZhLeftSidebar(props: {
  activeSessionId: string | null;
  sessions: AppProps['sessions'];
  onSelectSession(id: string): void;
  onCreateSession(): void;
  onDeleteSession?: ((id: string) => void) | undefined;
  onClearAllSessions?: (() => void) | undefined;
  runningSessionIds?: readonly string[];
  /** §Sidebar-result-badge — 结果未读徽标（透传给 SessionList） */
  sessionResultBadges?: Readonly<Record<string, SessionResultBadge>>;
  /** v1.84+ 项目折叠分组：已注册项目元数据 */
  workspaceProjects?: readonly {
    root: string;
    name: string;
    lastOpenedAt: string;
    active: boolean;
    missing: boolean;
  }[];
  /** v1.84+ 当前激活项目根路径 */
  activeRoot?: string | null;
  /** v1.84+ 在指定项目下新建会话 */
  onCreateInProject?(workspaceRoot: string): void;
}): ReactNode {
  return (
    <aside className="zh-sidebar zh-sidebar--left">
      <div className="zh-sidebar-head">
        <span className="zh-sidebar-title">会话 · Sessions</span>
        {/* 顶栏右侧的「+ 新建」按钮：纯图标（朱砂印角），与顶栏 zh-topbar-tool-btn
            风格同源；compact/narrow density 下由 legacy-compat.css
            :where(data-density=...) 规则整体隐去。 */}
        <button
          type="button"
          className="zh-sidebar-create"
          onClick={props.onCreateSession}
          data-testid="zh-sidebar-create-session"
          aria-label="新建会话"
          title="新建会话"
        >
          <svg
            className="zh-sidebar-create-icon"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            focusable="false"
            aria-hidden="true"
          >
            {/* 「+」朱砂印：圆角线段 + 中心小圆点（呼应 zh-topbar-tool-btn 的字形 glyph） */}
            <line
              x1="8"
              y1="3"
              x2="8"
              y2="13"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
            <line
              x1="3"
              y1="8"
              x2="13"
              y2="8"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
      <div className="zh-sidebar-body">
        <SessionList
          sessions={props.sessions}
          activeSessionId={props.activeSessionId}
          onSelect={props.onSelectSession}
          onCreate={props.onCreateSession}
          {...(props.onDeleteSession ? { onDelete: props.onDeleteSession } : {})}
          {...(props.onClearAllSessions ? { onClearAll: props.onClearAllSessions } : {})}
          {...(props.runningSessionIds ? { runningIds: props.runningSessionIds } : {})}
          {...(props.sessionResultBadges ? { resultBadges: props.sessionResultBadges } : {})}
          {...(props.workspaceProjects ? { workspaceProjects: props.workspaceProjects } : {})}
          {...(props.activeRoot !== undefined ? { activeRoot: props.activeRoot } : {})}
          {...(props.onCreateInProject ? { onCreateInProject: props.onCreateInProject } : {})}
        />
      </div>
    </aside>
  );
}

/**
 * P1：运行中排队的消息条（输入框上方）。
 *   数据来自主进程 pending_input.updated 事件；这里只做展示 + 取消。
 */
function QueuedInputBar(props: {
  items: readonly PendingInput[];
  onCancel?: (pendingId: string) => void;
}): ReactNode {
  const hasRestored = props.items.some((x) => x.restored === true);
  return (
    <div className="zh-queued-bar" role="status" aria-live="polite">
      <div className="zh-queued-head">
        <span className="zh-queued-count">排队中 · {props.items.length} 条</span>
        <span className="zh-queued-hint">
          {hasRestored ? '重启前未发送，已恢复 · 下一次发送后依次发出' : '当前任务结束后自动发送'}
        </span>
      </div>
      <ul className="zh-queued-list">
        {props.items.map((item, i) => (
          <li key={item.id} className="zh-queued-item">
            <span className="zh-queued-index">{i + 1}</span>
            <span className="zh-queued-text" title={item.text}>
              {item.text}
            </span>
            {item.restored ? <span className="zh-queued-badge">已恢复</span> : null}
            {props.onCancel ? (
              <button
                type="button"
                className="zh-queued-cancel"
                onClick={() => props.onCancel?.(item.id)}
                title="取消这条排队消息"
                aria-label={`取消排队消息 ${i + 1}`}
              >
                撤
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ZhCenterColumn(props: {
  visibleMessages: AppProps['messages'];
  tools: AppProps['tools'];
  runsBySession: NonNullable<AppProps['runsBySession']>;
  activeSessionId: string | null;
  tracePanelProps: ReturnType<typeof useTracePanelProps>;
  showTraceBar: boolean;
  isEmpty: boolean;
  onSend: AppProps['onSend'];
  onInterrupt?: AppProps['onInterrupt'];
  busy: boolean;
  /** P1：当前会话排队中的消息 */
  pendingInputs?: readonly PendingInput[];
  onCancelPendingInput?: (pendingId: string) => void;
  /** P2-9：当前会话 todo 清单（输入框上方任务条） */
  todos?: readonly TodoListItem[];
  // §19 M5+ / v1.92+ Models-rescue：mid-run 切模型的救援 replay callback
  //   父组件 buildHistoryForSend 构造 history → 调 session.send
  onRescueSend?: (input: { sessionId: string; text: string; history: unknown[] }) => void;
  // 模型切换后通知（父组件可刷新右栏 contextWindow）
  onModelChanged?: (input: { modelId: string | null; model: unknown }) => void;
  // §19 M5+ / v1.92+ Models-rescue：mid-run 救援需要的最近一条 user 文本
  //   父组件（App）记录到 lastUserText，传给 ModelSwitcher 做 replay。
  lastUserText?: string;
  // §19 M5+ / v1.92+ Models-rescue：catalog version token（每次新增/删除/更新模型
  //   后自增），ModelSwitcher useEffect 依赖此值触发重新拉 catalog。
  catalogVersion?: number;
  // §Effort：输入框里改「思考深度」后通知父组件（catalog 变了）—— 父组件自增
  //   catalogVersion，ModelSwitcher 与「设置 → 模型」面板都重拉 catalog。
  //   两处读写同一个 catalog 条目的 effort 字段 → 始终一致。
  onModelsChanged?: () => void;
  /**
   * 回退成功后自增：强制 remount InputBox，让它重新读取 localStorage 草稿
   * （回退会把被撤销的原始提示词回填到草稿）。
   */
  inputEpoch: number;
  /** 砚台左下插槽（工作目录快捷印）；不传则不渲染 */
  quickLaunchSlot?: ReactNode;
  /** 当前会话工作区根：资源卡片的相对路径基准 */
  workspaceRoot?: string;
  /** §branch — 会话分支回调（runId → 复刻上下文到新会话）；不传则不渲染分支按钮 */
  onBranch?: (runId: string) => void;
  /**
   * §Run-process — 懒加载某个 run 的「运行过程」明细（思考全文 + 工具结果）。
   *   用户点开折叠块时才调；不传则不做懒加载（实时对话）。
   */
  onLoadProcess?: (runId: string) => void;
}): ReactNode {
  // §Scroll-sticky — 对话流贴底跟随。
  //   - resetKey = 会话 id → 切会话强制回到底部（解决「切过去停在中间」）。
  //   - 内容变高（流式文本 / 思考折叠块展开 / 图片加载完）时，仅在用户本来就贴底
  //     时才跟随（用户上滚阅读时绝不抢滚动）。高度变化由 hook 内的 ResizeObserver
  //     感知，不需要在这里算内容签名。
  const messagesRef = useRef<HTMLDivElement | null>(null);
  useStickToBottom(messagesRef, props.activeSessionId);
  return (
    <main className="zh-center">
      {props.showTraceBar ? (
        <div className="zh-trace-bar">
          <TracePanel {...props.tracePanelProps} />
        </div>
      ) : null}

      {props.isEmpty ? (
        <div className="zh-empty-stage" data-empty="center">
          <div className="zh-empty-stage-mark" aria-hidden="true">
            烛
          </div>
          <h2 className="zh-empty-stage-title">山 海 烛 龙 · 待 命</h2>
          <p className="zh-empty-stage-hint">
            主进程启动后即接 IPC；唤出首条指令或选择历史项目即开。
          </p>
          <ul className="zh-empty-stage-tips">
            <li>● 上方「含卷」「全栏」切换视图</li>
            <li>● 左侧「+ 新建」开启会话</li>
            <li>● 下方输入框回车发送指令</li>
          </ul>
        </div>
      ) : (
        <div className="zh-messages-wrap">
          <div className="zh-messages" ref={messagesRef}>
            <InterleavedConversation
              messages={props.visibleMessages}
              runs={props.runsBySession}
              activeSessionId={props.activeSessionId}
              {...(props.onLoadProcess ? { onLoadProcess: props.onLoadProcess } : {})}
              {...(props.workspaceRoot ? { workspaceRoot: props.workspaceRoot } : {})}
              {...(props.onBranch ? { onBranch: props.onBranch } : {})}
            />
          </div>
          <MessageNavigator scrollRef={messagesRef} messages={props.visibleMessages} />
        </div>
      )}
      <div className="zh-input-area">
        {props.todos && props.todos.length > 0 ? <TodoStrip items={props.todos} /> : null}
        {props.pendingInputs && props.pendingInputs.length > 0 ? (
          <QueuedInputBar
            items={props.pendingInputs}
            {...(props.onCancelPendingInput ? { onCancel: props.onCancelPendingInput } : {})}
          />
        ) : null}
        <div className="zh-input-wrap">
          {/* ask_user 最小化胶囊的锚点：Portal 到这里，落在「令 / 径」上方 */}
          <div className="zh-ask-user-anchor" data-ask-user-anchor aria-hidden="true" />
          <InputBox
            // §P2-A：以 activeSessionId 作为草稿命名空间。
            //   - active=null → '__unbound'（新建态草稿）
            //   - active=具体 sid → 该 sid 的草稿
            //   remount 触发 useState lazy initializer 读取草稿；
            //   切换会话/点 + 新建 → key 变 → InputBox 重生，读取新草稿
            key={`${props.activeSessionId ?? '__unbound'}:${props.inputEpoch}`}
            placeholder="向烛龙许愿…（Enter 发送 / Shift+Enter 换行）"
            onSend={props.onSend}
            onInterrupt={props.onInterrupt ?? (() => {})}
            busy={props.busy}
            multiLine
            persistKey={props.activeSessionId ?? '__unbound'}
            {...(props.quickLaunchSlot ? { footerStartSlot: props.quickLaunchSlot } : {})}
            // §19 M5+ / v1.92+ Models-rescue：模型选择器嵌入到「发送按钮左边」。
            //   紧凑 trigger 只显示 active.displayName；点击展开下拉菜单。
            //   catalogVersion 变化 → ModelSwitcher 重新拉 catalog →
            //   「设置 → 模型」新增/删除/更新 后立即可见。
            modelSwitcherSlot={
              <ModelSwitcher
                sessionId={props.activeSessionId}
                running={props.busy}
                runId={
                  (props.runsBySession?.[props.activeSessionId ?? ''] ?? []).slice(-1)[0]?.runId ??
                  null
                }
                {...(props.catalogVersion !== undefined
                  ? { catalogVersion: props.catalogVersion }
                  : {})}
                {...(props.onModelsChanged ? { onModelsChanged: props.onModelsChanged } : {})}
                onRescueReplay={({ sessionId, targetModelId }) => {
                  // mid-run 救援第 3 步：父组件记 lastUserText，重发同一段 user 文本
                  if (props.lastUserText && props.lastUserText.length > 0) {
                    props.onSend(props.lastUserText);
                  }
                  void sessionId;
                  void targetModelId;
                }}
                {...(props.onModelChanged ? { onChanged: props.onModelChanged } : {})}
              />
            }
          />
        </div>
      </div>
    </main>
  );
}

function ZhRightSidebar(props: {
  dashboard: AppProps['dashboard'];
  /** 当前是否有活动会话；无会话（草稿态）不展示回退点，避免空面板干扰 */
  hasSession: boolean;
  /** ADR-0094：终端镜像按 session 隔离（终端 registry 挂在 session 上） */
  activeSessionId: string | null;
  checkpoints: readonly TurnCheckpointView[];
  checkpointsLoading: boolean;
  checkpointsError: string | null;
  busy: boolean;
  onRefreshCheckpoints(): void;
  onRollbackCheckpoint(checkpointId: string): void;
  /** ADR-0092 决策 4：「让 Agent 看这一屏」注入用户消息（App 的 wrappedOnSend） */
  onSend: AppProps['onSend'];
}): ReactNode {
  // 「让 Agent 看这一屏」（2026-11-18）：当前帧转图片附件，走 steer 模式发送。
  //   - 运行中：Ctrl+Enter 同款插话逻辑 —— 图片进多模态 parts，任务的下一次 LLM
  //     调用直接看到画面（不再让模型自己 browser_screenshot —— 门控关闭时它看不到）。
  //   - 空闲：steer 自然退化为普通发送（带图），下一轮正常消耗。
  //   - 无帧（未开启投屏）：纯文本发送。
  const handleAskAgent = useCallback(
    (text: string, frame: { src: string; width: number; height: number } | null) => {
      const attachments: InputAttachment[] =
        frame !== null ? [makeBrowserPreviewFrameAttachment(frame)] : [];
      props.onSend(text, 'steer', attachments);
    },
    [props.onSend],
  );
  // §Dashboard-v2-relocate：右栏只展示 per-session runtime 指标（legacy Dashboard）；
  //   全局聚合（byRole / byModel / cacheHitSeries / 预算熔断）已迁到设置弹窗的 usage tab。
  // §C-rightpane-session-agg：Dashboard 接受全 dashboard props，
  //   sessionDashboard 字段（如果有）覆盖旧的 promptCost/...
  return (
    <aside className="zh-sidebar zh-sidebar--right">
      <div className="zh-sidebar-body">
        <section className="zh-right-section">
          <div className="zh-right-section-title">会话运行时 · Runtime</div>
          <Dashboard {...props.dashboard} />
        </section>
        {/* Wave 3c / ADR-0092：浏览器预览投屏（只读镜像 + 设备预设 + 「让 Agent 看这一屏」）
            2026-11-18：上移到逐轮命中之前 —— 预览是本栏最需实时关注的内容；
            「看这一屏」携带当前帧走 steer 插话（看 handleAskAgent） */}
        <BrowserPreviewPanel sessionId={props.activeSessionId} onAskAgent={handleAskAgent} />
        {/* ADR-0094：终端镜像（xterm.js 实时输出 + 接管/交还 + 「让 Agent 看这一屏」）
            与浏览器面板并列；handleAskAgent 复用 steer 链路，终端快照走文本（frame 恒 null） */}
        <TerminalMirrorPanel sessionId={props.activeSessionId} onAskAgent={handleAskAgent} />
        {/* §Cache-diag：逐轮命中（最近 2 条；从 Dashboard 拆出以调整右栏顺序） */}
        <PerTurnCacheHits requests={props.dashboard.sessionDashboard?.cacheHitRequests} />
        {/* 回退点固定在最下面（2026-11-18）：低频但重要，避免挤占常用区域 */}
        {props.hasSession ? (
          <CheckpointPanel
            checkpoints={props.checkpoints}
            busy={props.busy}
            loading={props.checkpointsLoading}
            error={props.checkpointsError}
            onRefresh={props.onRefreshCheckpoints}
            onRollback={props.onRollbackCheckpoint}
          />
        ) : null}
      </div>
    </aside>
  );
}

export function App(props: AppProps): ReactNode {
  // 阶段 A.6：把当前窗口宽度对应的 density 写到 <html data-density>。
  // useDensity 的副作用由 React effect 触发，调用一次足够。
  useDensity();
  // v1.83+：可手动控制左 / 右 sidebar 显隐（顶部 zh-view-toggle 触发）。
  // 默认两侧都可见（density=wide 且未手动折叠），符合宽屏使用习惯。
  const [leftVisible, setLeftVisible] = useState<boolean>(true);
  const [rightVisible, setRightVisible] = useState<boolean>(true);
  const toggleLeft = () => setLeftVisible((v) => !v);
  const toggleRight = () => setRightVisible((v) => !v);
  // v1.83+ 阶段 C：任务抽屉 + 设置弹窗 的开关（顶栏图标按钮触发）。
  // settingsTab 持久化在 App 层 —— 用户切回时定位到上次所在 tab。
  // §10.6 v2：定时任务抽屉（多规则定时任务；原 v1「任务 cron/queue」抽屉已随 §10.6 v1 下线移除）
  const [scheduleDrawerOpen, setScheduleDrawerOpen] = useState<boolean>(false);
  // 任务书（Mission）抽屉：规格驱动开发（plan / run / batch / approve / report）
  const [missionDrawerOpen, setMissionDrawerOpen] = useState<boolean>(false);
  // §19 M5+ / v1.92+ Models-rescue：mid-run 救援需要"最近一条 user 文本"做 replay。
  //   用户在 InputBox 发送后即记录；切模型确认后由 rescue 回调取用。
  //   注意：caller 拿到的 lastUserText 是最近"已发送"的（不在 draft）；rescue 后用户
  //   需等新 run 开始才能再编辑。
  const [lastUserText, setLastUserText] = useState<string>('');
  // §19 M5+ / v1.92+ Models-rescue：catalog version token（每次新增/删除/更新模型
  //   后自增），让 chat 头部的 ModelSwitcher 重新拉 catalog —— 新模型在
  //   发送按钮左边立即可见，无需刷新页面。
  const [catalogVersion, setCatalogVersion] = useState<number>(0);
  const bumpCatalogVersion = useCallback((): void => {
    setCatalogVersion((v) => v + 1);
  }, []);
  // ─── 一键回退：确认弹窗 + 输入框重挂载 ─────────────────────────────
  const [inputEpoch, setInputEpoch] = useState<number>(0);
  const [rollbackDialog, setRollbackDialog] = useState<{
    checkpointId: string;
    plan: CheckpointPlanView | null;
    loading: boolean;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const { onPlanCheckpointRollback, onConfirmCheckpointRollback, onRefreshCheckpoints } = props;

  const openRollbackDialog = useCallback(
    (checkpointId: string): void => {
      setRollbackDialog({ checkpointId, plan: null, loading: true, busy: false, error: null });
      void (async () => {
        if (!onPlanCheckpointRollback) {
          setRollbackDialog((cur) =>
            cur ? { ...cur, loading: false, error: '回退预检未接线（caller 未注入回调）' } : cur,
          );
          return;
        }
        const r = await onPlanCheckpointRollback(checkpointId);
        setRollbackDialog((cur) => {
          if (!cur || cur.checkpointId !== checkpointId) return cur;
          if (r.ok) return { ...cur, loading: false, plan: r.plan, error: null };
          return { ...cur, loading: false, error: r.error };
        });
      })();
    },
    [onPlanCheckpointRollback],
  );

  const confirmRollback = useCallback(
    (force: boolean): void => {
      if (!rollbackDialog || !onConfirmCheckpointRollback) return;
      const checkpointId = rollbackDialog.checkpointId;
      setRollbackDialog((cur) => (cur ? { ...cur, busy: true, error: null } : cur));
      void (async () => {
        const r = await onConfirmCheckpointRollback(checkpointId, force);
        if (r.ok) {
          setRollbackDialog(null);
          // 草稿已由 useShanhaiActions.rollbackCheckpoint 回填 → 重挂 InputBox 读取
          setInputEpoch((v) => v + 1);
          onRefreshCheckpoints?.();
        } else {
          setRollbackDialog((cur) => (cur ? { ...cur, busy: false, error: r.error } : cur));
        }
      })();
    },
    [rollbackDialog, onConfirmCheckpointRollback, onRefreshCheckpoints],
  );
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('mcp');
  const openSettings = () => setSettingsOpen(true);
  const closeSettings = () => setSettingsOpen(false);

  const visibleMessages = selectVisibleMessages(props);
  const schedulePanelProps = useSchedulePanelProps(props);
  const permissionPanelProps = usePermissionRulesPanelProps(props);
  // §Dashboard-v2-relocate：dashboardPanelProps 不再用于右栏，传给 SettingsDialog 的 usage tab
  const dashboardPanelProps = useDashboardPanelProps(props);
  const tracePanelProps = useTracePanelProps(props);
  const skillsPanelProps = useSkillsCatalogPanelProps(props);
  const mcpSettingsPanelProps = useMcpSettingsPanelProps(props);

  // 打开「设置 → Skills」时强制重扫：
  //   create_skill 或手工改动可能发生在本应用启动之后，面板不能停留在 mount 时的 catalog 快照。
  useEffect(() => {
    if (settingsOpen && settingsTab === 'skills') {
      props.onReloadSkills?.();
    }
  }, [settingsOpen, settingsTab, props.onReloadSkills]);

  // 打开「设置 → 权限」时重拉规则：本会话内审批沉淀的规则不该等到重启才出现。
  useEffect(() => {
    if (settingsOpen && settingsTab === 'permission') {
      props.onRefreshPermissionRules?.();
      props.onRefreshPermissionHistory?.();
    }
  }, [settingsOpen, settingsTab, props.onRefreshPermissionRules, props.onRefreshPermissionHistory]);

  // v1.83+：仅在用户输入了 runId（开始查询 trace）时才显示 trace-bar。
  //   避免空状态白占 80px 高度。
  const traceHasRunId = typeof props.traceRunId === 'string' && props.traceRunId.length > 0;
  // 中栏消息空态：完全没有消息 + 没有工具卡 → 显示「等候会话」提示
  const isCenterEmpty =
    visibleMessages.length === 0 &&
    (props.runsBySession?.[props.activeSessionId ?? '']?.length ?? 0) === 0;

  // 资源卡片的相对路径基准：优先用会话自己的 workspaceRoot，其次当前项目根。
  const activeWorkspaceRoot =
    props.sessions.find((s) => s.id === props.activeSessionId)?.workspaceRoot ??
    props.workspace?.activeRoot ??
    undefined;

  // §19 M5+ / v1.92+ Models-rescue：wrap onSend 记 lastUserText（mid-run 救援 replay 用）
  //   排除救援 replay 自己（信号字符串 '__models_rescue_replay__' 不持久化为 last）——
  //   但实际救援是 setActive 完成后立即调 onSend(lastUserText)，不会传信号串，所以
  //   无需排除。
  const wrappedOnSend = useCallback(
    (text: string, mode?: SendMode, attachments?: readonly InputAttachment[]): void => {
      if (text.length > 0) {
        setLastUserText(text);
      }
      props.onSend(text, mode, attachments);
    },
    [props],
  );

  // §Run-process — 懒加载运行过程明细（点开折叠块时才拉）。
  //   气泡层只传 runId，源会话由当前激活会话补齐（气泡只在当前会话里渲染）。
  //
  //   用 useCallback 固定引用：若写成内联箭头，它会随每次渲染换新引用 →
  //   下游折叠块的懒加载 effect deps 变化 → 每次 store 变化都重新触发 →
  //   dispatch → useSyncExternalStore 通知 → 重渲染 → 无限循环
  //   （React「Maximum update depth exceeded」）。
  const handleLoadProcess = useCallback(
    (runId: string): void => {
      const sessionId = props.activeSessionId ?? '';
      if (sessionId.length === 0) return;
      props.onLoadProcess?.({ sessionId, runId });
    },
    [props.activeSessionId, props.onLoadProcess],
  );

  // 浮层：YOLO / Uncommitted / Permission / Consent（位置脱离 grid 流动）
  const overlayNodes = buildOverlayNodes(props);

  // 砚台左下「快捷印」：工作根与顶栏项目切换器同源（当前会话目录 → draft 目录）。
  //   两个回调都没接（旧装配 / 单测）时不渲染，保持旧布局。
  const quickLaunchSlot =
    props.onOpenTerminal || props.onRevealWorkspace ? (
      <QuickLaunch
        workspaceRoot={props.workspace?.activeRoot ?? null}
        busy={props.workspace?.busy === true}
        {...(props.workspaceLaunchError ? { error: props.workspaceLaunchError } : {})}
        {...(props.onOpenTerminal ? { onOpenTerminal: props.onOpenTerminal } : {})}
        {...(props.onRevealWorkspace ? { onRevealWorkspace: props.onRevealWorkspace } : {})}
      />
    ) : null;

  return (
    <div
      className="zh-app"
      data-theme="zhulong"
      data-left-sidebar={leftVisible ? 'visible' : 'hidden'}
      data-right-sidebar={rightVisible ? 'visible' : 'hidden'}
      data-settings={settingsOpen ? 'open' : 'closed'}
    >
      <ZhTopbar
        activeSessionId={props.activeSessionId}
        channelStatus={props.channelStatus ?? null}
        leftVisible={leftVisible}
        rightVisible={rightVisible}
        missionDrawerOpen={missionDrawerOpen}
        settingsOpen={settingsOpen}
        {...(props.workspace ? { workspace: props.workspace } : {})}
        {...(props.onPickWorkspace ? { onPickWorkspace: props.onPickWorkspace } : {})}
        {...(props.onOpenWorkspace ? { onOpenWorkspace: props.onOpenWorkspace } : {})}
        {...(props.onRemoveWorkspace ? { onRemoveWorkspace: props.onRemoveWorkspace } : {})}
        onToggleLeft={toggleLeft}
        onToggleRight={toggleRight}
        onOpenScheduleDrawer={() => setScheduleDrawerOpen(true)}
        scheduleDrawerOpen={scheduleDrawerOpen}
        onOpenMissionDrawer={() => setMissionDrawerOpen(true)}
        onOpenSettings={openSettings}
      />
      {overlayNodes.yoloNode}
      {overlayNodes.uncommittedNode}

      <div className="zh-main" data-active-session={props.activeSessionId ?? ''}>
        {leftVisible ? <AppLeftSidebar {...props} /> : null}

        <ZhCenterColumn
          visibleMessages={visibleMessages}
          tools={props.tools}
          runsBySession={props.runsBySession ?? {}}
          activeSessionId={props.activeSessionId}
          tracePanelProps={tracePanelProps}
          showTraceBar={traceHasRunId}
          isEmpty={isCenterEmpty}
          onSend={wrappedOnSend}
          onInterrupt={props.onInterrupt}
          busy={props.activeSessionBusy ?? props.busy}
          {...(props.pendingInputs ? { pendingInputs: props.pendingInputs } : {})}
          {...(props.todos ? { todos: props.todos } : {})}
          {...(props.onCancelPendingInput
            ? { onCancelPendingInput: props.onCancelPendingInput }
            : {})}
          lastUserText={lastUserText}
          catalogVersion={catalogVersion}
          onModelsChanged={bumpCatalogVersion}
          inputEpoch={inputEpoch}
          {...(quickLaunchSlot ? { quickLaunchSlot } : {})}
          {...(activeWorkspaceRoot ? { workspaceRoot: activeWorkspaceRoot } : {})}
          // §19 M5+ / v1.92+ Models-rescue：把 AppPropsBootstrap 的 onModelChanged
          //   透传到 ZhCenterColumn → ModelSwitcher.onChanged → setCurrentModelId。
          //   条件展开（exactOptionalPropertyTypes 不允许显式 undefined 赋值）
          {...(props.onModelChanged ? { onModelChanged: props.onModelChanged } : {})}
          // §branch — 分支回调（从某条结论复刻上下文到新会话并切过去）。
          //   AppProps.onBranch 需要 { sourceSessionId, runId }；气泡层只传 runId，
          //   源会话由当前激活会话补齐（气泡只会在当前会话里渲染）。
          {...(props.onBranch
            ? {
                onBranch: (runId: string) => {
                  const sourceSessionId = props.activeSessionId ?? '';
                  if (sourceSessionId.length === 0) return;
                  props.onBranch?.({ sourceSessionId, runId });
                },
              }
            : {})}
          {...(props.onLoadProcess ? { onLoadProcess: handleLoadProcess } : {})}
        />

        {rightVisible ? (
          // §Dashboard-v2-relocate：右栏只保留 per-session runtime（legacy Dashboard）；
          //   全局聚合已迁到 SettingsDialog → usage tab。
          <AppRightSidebar
            dashboard={props.dashboard}
            hasSession={Boolean(props.activeSessionId)}
            activeSessionId={props.activeSessionId}
            checkpoints={props.checkpoints ?? []}
            checkpointsLoading={props.checkpointsLoading ?? false}
            checkpointsError={props.checkpointsError ?? null}
            busy={props.busy}
            onRefreshCheckpoints={() => props.onRefreshCheckpoints?.()}
            onRollbackCheckpoint={openRollbackDialog}
            onSend={wrappedOnSend}
          />
        ) : null}
      </div>

      {/* §10.6 v2：定时任务抽屉（始终 mount，data-open 控显隐；v1 任务抽屉已移除） */}
      <ScheduleDrawer
        open={scheduleDrawerOpen}
        schedulePanelProps={schedulePanelProps}
        onClose={() => setScheduleDrawerOpen(false)}
      />
      <MissionDrawer
        open={missionDrawerOpen}
        workspaceRoot={props.workspace?.activeRoot ?? null}
        onClose={() => setMissionDrawerOpen(false)}
      />
      <SettingsDialog
        open={settingsOpen}
        tab={settingsTab}
        onTabChange={setSettingsTab}
        onClose={closeSettings}
        mcpSettingsPanelProps={mcpSettingsPanelProps}
        permissionPanelProps={permissionPanelProps}
        skillsPanelProps={skillsPanelProps}
        // §Dashboard-v2-relocate：把 dashboardPanelProps 传给设置弹窗的 usage tab
        dashboardPanelProps={dashboardPanelProps}
        // §7.8 / v1.87：记忆设置面板（panel 自取 IPC bridge）
        memorySettingsPanelProps={{ visible: true }}
        // §19 M5+ / v1.92+ Models-rescue：models 面板（panel 自取 IPC bridge）
        //   onModelsChanged 在 add/remove/update 后调，触发 chat 头部 ModelSwitcher 重新拉 catalog。
        //   catalogVersion 一并传入 —— 输入框里改了「思考深度」后，本面板重拉
        //   catalog，两处看到的档位始终一致。
        modelsSettingsPanelProps={{
          visible: true,
          onModelsChanged: bumpCatalogVersion,
          catalogVersion,
        }}
      />

      {overlayNodes.permissionDialogNode}
      {overlayNodes.askUserDialogNode}
      <RollbackDialog
        visible={rollbackDialog !== null}
        plan={rollbackDialog?.plan ?? null}
        loading={rollbackDialog?.loading ?? false}
        error={rollbackDialog?.error ?? null}
        busy={rollbackDialog?.busy ?? false}
        onCancel={() => {
          if (!rollbackDialog?.busy) setRollbackDialog(null);
        }}
        onConfirm={confirmRollback}
      />
      {buildConsentDialogNode(props)}
    </div>
  );
}

// ─── InterleavedConversation — v1.83 §B 后续 PR
//
// 把 user/system messages 与 run 合并，按时间排序渲染：
//   - 一条 user message 之后跟对应 run（start 在其后最近一条）
//   - 没有对应 run 的孤儿 user message（IPC 失败或 dev mock）保持显示
//   - 跨轮/多 user → run 时 run 紧跟触发它的 user message；新一轮 user 来
//     到若尚未完成上一轮 run → 在另一侧 append 新 user message
//
// 时间排序不严格要求严格相邻——用户看到的是「我 → 烛龙 → 我 → 烛龙」的线性
// 流，与微信聊天一致；具体 run↔user 的对应是 run.startedAt > user.timestamp
// 的最近匹配（贪心）。
function InterleavedConversation(props: {
  messages: AppProps['messages'];
  runs: NonNullable<AppProps['runsBySession']>;
  activeSessionId: string | null;
  workspaceRoot?: string;
  /** §branch — 分支回调（runId → 复刻上下文到新会话） */
  onBranch?: (runId: string) => void;
  /** §Run-process — 懒加载运行过程明细 */
  onLoadProcess?: (runId: string) => void;
}): ReactNode {
  if (typeof window !== 'undefined') {
    const sid = props.activeSessionId ?? '';
    const runCount = (props.runs?.[sid] ?? []).length;
    const msgCount = (props.messages ?? []).length;
    const w = window as unknown as Record<string, unknown>;
    const last = w['__zh_last_interleaved_count'] as unknown;
    const cur = `${msgCount}|${runCount}|${sid}`;
    if (last !== cur) {
      w['__zh_last_interleaved_count'] = cur;
    }
  }
  // P2 steer：插话消息的排序键 = 所属 run 的开始时刻，让它落在
  //   「触发该 run 的 user 输入」之后、「该 run 气泡」之前；
  //   否则它会浮在助手回答下面，看起来像一条还没被回答的新提问。
  const rawRuns = props.runs[props.activeSessionId ?? ''] ?? [];
  const runStartMs = new Map<string, number>();
  for (const r of rawRuns) {
    const ms = Date.parse(r.startedAt);
    if (Number.isFinite(ms)) runStartMs.set(r.runId, ms);
  }
  const toMs = (ts: string): number => {
    const ms = Date.parse(ts);
    return Number.isFinite(ms) ? ms : 0;
  };
  const userMsgs = (props.messages ?? []).map((m) => {
    const steerStart = m.steerRunId ? runStartMs.get(m.steerRunId) : undefined;
    return {
      // §Fold-state-memory：key 只用消息 id，**不带数组下标**。
      //   带下标时，只要前面插入一条消息，后面所有消息的 key 都会变 →
      //   组件 remount → 局部状态（如折叠开合）被重置。
      key: `m-${m.id}`,
      ms: steerStart ?? toMs(m.timestamp),
      m,
    };
  });
  const runs = rawRuns.map((r) => ({
    // §Fold-state-memory：key 只用 runId，**不带数组下标**（同上，避免 remount）。
    key: `r-${r.runId}`,
    ms: toMs(r.startedAt),
    r,
  }));
  // zip-style merge：按时间排序交错
  type Item =
    | {
        kind: 'msg';
        key: string;
        ts: number;
        node: ReactNode;
        msg: NonNullable<AppProps['messages']>[number];
      }
    | {
        kind: 'run';
        key: string;
        ts: number;
        node: ReactNode;
        run: NonNullable<AppProps['runsBySession']>[string][number];
      };
  const items: Item[] = [
    ...userMsgs.map<Item>((x) => ({
      kind: 'msg',
      key: x.key,
      ts: x.ms,
      msg: x.m,
      // §human-input §cross-restart-recovery：role='user_choice' 走 UserChoiceBubble
      //   渲染（不可交互回显 questions + 用户选中的 labels），其它 role 走
      //   UserMessageBubble。type-narrowed 分支避免每次渲染都做 string 比较。
      node:
        x.m.role === 'user_choice' ? (
          <UserChoiceBubble
            key={x.key}
            id={x.m.id}
            text={x.m.text}
            timestamp={x.m.timestamp}
            meta={x.m.meta?.userChoice ?? undefined}
          />
        ) : (
          <UserMessageBubble
            key={x.key}
            id={x.m.id}
            senderRole={x.m.role}
            text={x.m.text}
            timestamp={x.m.timestamp}
            steer={x.m.steerRunId !== undefined}
            {...(x.m.attachments ? { attachments: x.m.attachments } : {})}
          />
        ),
    })),
    ...runs.map<Item>((x) => {
      const toolCalls: RunToolCallLite[] = x.r.toolCalls.map((t) => ({
        toolCallId: t.toolCallId,
        name: t.name,
        argsSummary: t.argsSummary,
        status: t.status,
        isError: t.isError,
        ...(t.resultPreview !== undefined ? { resultPreview: t.resultPreview } : {}),
        ...(t.resultFull !== undefined ? { resultFull: t.resultFull } : {}),
        ...(t.view !== undefined ? { view: t.view } : {}),
        ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
        startedAt: t.startedAt,
      }));
      const propsForBubble = {
        runId: x.r.runId,
        status: x.r.status,
        streaming: x.r.streaming,
        text: x.r.text,
        reasoning: x.r.reasoning,
        turns: x.r.turns,
        toolCalls,
        startedAt: x.r.startedAt,
        ...(x.r.finishedAt !== undefined ? { finishedAt: x.r.finishedAt } : {}),
        ...(x.r.errorMessage !== undefined ? { errorMessage: x.r.errorMessage } : {}),
        // §Run-process：思考字数摘要 + 明细懒加载状态
        ...(x.r.reasoningChars !== undefined ? { reasoningChars: x.r.reasoningChars } : {}),
        ...(x.r.processLoaded !== undefined ? { processLoaded: x.r.processLoaded } : {}),
        ...(x.r.processLoading !== undefined ? { processLoading: x.r.processLoading } : {}),
        ...(x.r.fromHistory !== undefined ? { fromHistory: x.r.fromHistory } : {}),
        ...(props.workspaceRoot ? { workspaceRoot: props.workspaceRoot } : {}),
        // §branch — 分支按钮：只在**已结束**的 run 上可用（运行中结论尚未成形，
        //   切点不合法 —— 切在工具链中间会产出非法 LLM 序列）。
        ...(props.onBranch ? { onBranch: props.onBranch } : {}),
        // §Run-process — 展开折叠块时懒加载该 run 的明细
        ...(props.onLoadProcess ? { onLoadProcess: props.onLoadProcess } : {}),
        branchable: x.r.status !== 'running',
      } satisfies {
        runId: string;
        status: NonNullable<AppProps['runsBySession']>[string][number]['status'];
        streaming: boolean;
        text: string;
        reasoning: string;
        turns: RunTurnView[];
        toolCalls: RunToolCallLite[];
        startedAt: string;
        finishedAt?: string;
        errorMessage?: string;
        reasoningChars?: number;
        processLoaded?: boolean;
        processLoading?: boolean;
        workspaceRoot?: string;
        onBranch?: (runId: string) => void;
        onLoadProcess?: (runId: string) => void;
        branchable?: boolean;
      };
      return {
        kind: 'run',
        key: x.key,
        ts: x.ms,
        run: x.r,
        node: <RunBubble key={x.key} {...propsForBubble} />,
      };
    }),
  ];
  items.sort((a, b) => {
    // 同一时刻：user 排在 assistant 之前（保持对话顺序稳定；与
    //   buildHistoryForSend 的 LLM 上下文打包规则一致）。
    //   插话的 ts 取所属 run 的 startedAt，因此会稳定落在该 run 气泡之前。
    if (a.ts === b.ts) {
      const aKind = a.kind;
      const bKind = b.kind;
      if (aKind === bKind) return 0;
      if (aKind === 'msg') return -1;
      if (bKind === 'msg') return 1;
    }
    return a.ts - b.ts;
  });
  return (
    <>
      {items.map((it) => (
        <Fragment key={it.key}>{it.node}</Fragment>
      ))}
    </>
  );
}

// ─── 浮层节点抽离（YOLO + Uncommitted + Permission Dialog + AskUserDialog） ──
function buildOverlayNodes(props: AppProps): {
  yoloNode: ReactNode;
  uncommittedNode: ReactNode;
  permissionDialogNode: ReactNode;
  askUserDialogNode: ReactNode;
} {
  const yoloNode = (
    <YoloPanelContainer
      visible={props.yolo.visible}
      workspaceRoot={props.yolo.workspaceRoot ?? ''}
      expiresAt={props.yolo.expiresAt}
      understoodRisks={props.yolo.understoodRisks}
      {...(props.onToggleYoloRisk ? { onToggleRisk: props.onToggleYoloRisk } : {})}
      {...(props.onDisableYolo ? { onDisable: props.onDisableYolo } : {})}
      {...(props.onConfirmYolo ? { onConfirm: props.onConfirmYolo } : {})}
    />
  );
  const uncommittedNode = (
    <UncommittedSnapshotBanner
      probe={props.uncommittedSnapshot ?? null}
      {...(props.onKeepUncommitted ? { onKeep: props.onKeepUncommitted } : {})}
      {...(props.onRollbackUncommitted ? { onRollback: props.onRollbackUncommitted } : {})}
      busy={props.busy}
    />
  );
  const permissionDialogNode = (
    <PermissionDialog
      // 步骤 4：只有强提醒（modal）才弹模态框。
      //   弱提醒（notice，工作区内无敏感项的常规 write / execute）不打断用户，
      //   由工具卡片打标呈现——避免规则不完备时弹窗淹没。
      visible={!!props.pendingPermission && props.pendingPermission.promptLevel !== 'notice'}
      tool={props.pendingPermission?.tool ?? ''}
      tier={props.pendingPermission?.tier ?? 'read'}
      argsSummary={props.pendingPermission?.argsSummary ?? ''}
      {...(props.pendingPermission?.diffPreview
        ? { diffPreview: props.pendingPermission.diffPreview }
        : {})}
      {...(props.pendingPermission?.command ? { command: props.pendingPermission.command } : {})}
      {...(props.pendingPermission?.findings ? { findings: props.pendingPermission.findings } : {})}
      {...(props.pendingPermission?.requiresReview
        ? { requiresReview: props.pendingPermission.requiresReview }
        : {})}
      {...(props.pendingPermission?.classifier
        ? { classifier: props.pendingPermission.classifier }
        : {})}
      {...(props.pendingPermission?.reversible !== undefined
        ? { reversible: props.pendingPermission.reversible }
        : {})}
      {...(props.pendingPermission?.mode ? { mode: props.pendingPermission.mode } : {})}
      onDecide={props.onDecidePermission}
    />
  );
  // §human-input：ask_user 挂起时弹 AskUserDialog；sessionId/runId/requestId 三个
  //   字段从 props.pendingQuestion 拿，提交 / 取消回调由 caller (useShanhaiActions)
  //   注入。空 / undefined 时 visible=false → 返 null，不污染 DOM。
  //
  //   修前 visible 同时检查 onAnswerQuestion / onCancelQuestion undefined 守卫，导致
  //   AskUserDialog 永远 visible=false（emptyProps 路径不带这两个回调）。
  //   修后改为只检查 pendingQuestion；回调空时给 console.warn 让断点显式可见（避免
  //   「弹卡了但点提交没反应」静默失败）。
  // §Bug3 §multi-session：sessionId 必须从 pendingQuestion.sessionId 取（挂起发生时的
  //   sid），不能用 props.activeSessionId —— 用户切 tab 后 activeSessionId 已变化，
  //   但 ask 卡片跟的是原 session 的 requestId，提交答案必须带回原 sid 才能让 kernel
  //   resumeHuman 拿到正确的 payload。
  const askUserDialogNode = (
    <AskUserDialog
      visible={!!props.pendingQuestion}
      sessionId={(props.pendingQuestion?.sessionId ?? props.activeSessionId ?? '') as never}
      requestId={props.pendingQuestion?.requestId ?? ''}
      runId={(props.pendingQuestion?.runId ?? '') as never}
      questions={props.pendingQuestion?.questions ?? []}
      onSubmit={
        props.onAnswerQuestion ??
        ((input) => {
          // eslint-disable-next-line no-console
          console.warn('[AskUserDialog] onAnswerQuestion callback missing; input=', input);
        })
      }
      onCancel={
        props.onCancelQuestion ??
        ((input) => {
          // eslint-disable-next-line no-console
          console.warn('[AskUserDialog] onCancelQuestion callback missing; input=', input);
        })
      }
    />
  );
  return { yoloNode, uncommittedNode, permissionDialogNode, askUserDialogNode };
}

// ─── 拆出 App 内部分渲染单元以降低主函数 complexity ──────────────

function AppLeftSidebar(props: AppProps): ReactNode {
  return (
    <ZhLeftSidebar
      activeSessionId={props.activeSessionId}
      sessions={props.sessions}
      onSelectSession={props.onSelectSession}
      onCreateSession={props.onCreateSession}
      onDeleteSession={props.onDeleteSession}
      onClearAllSessions={props.onClearAllSessions}
      {...(props.runningSessionIds ? { runningSessionIds: props.runningSessionIds } : {})}
      {...(props.sessionResultBadges ? { sessionResultBadges: props.sessionResultBadges } : {})}
      {...(props.workspace ? { workspaceProjects: props.workspace.projects } : {})}
      {...(props.workspace ? { activeRoot: props.workspace.activeRoot } : {})}
      {...(props.onCreateInProject ? { onCreateInProject: props.onCreateInProject } : {})}
    />
  );
}

function AppRightSidebar(props: {
  dashboard: AppProps['dashboard'];
  hasSession: boolean;
  activeSessionId: string | null;
  checkpoints: readonly TurnCheckpointView[];
  checkpointsLoading: boolean;
  checkpointsError: string | null;
  busy: boolean;
  onRefreshCheckpoints(): void;
  onRollbackCheckpoint(checkpointId: string): void;
  onSend: AppProps['onSend'];
}): ReactNode {
  return (
    <ZhRightSidebar
      dashboard={props.dashboard}
      hasSession={props.hasSession}
      activeSessionId={props.activeSessionId}
      checkpoints={props.checkpoints}
      checkpointsLoading={props.checkpointsLoading}
      checkpointsError={props.checkpointsError}
      busy={props.busy}
      onRefreshCheckpoints={props.onRefreshCheckpoints}
      onRollbackCheckpoint={props.onRollbackCheckpoint}
      onSend={props.onSend}
    />
  );
}
