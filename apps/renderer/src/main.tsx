import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react';
import { type ChannelStatus, ChannelStatusBar } from './app/channel-status.tsx';
import { DashboardV2 } from './app/dashboard-v2.tsx';
import {
  type EmbeddingConsentRecord,
  PrivacyConsentDialog,
} from './app/embedding-consent-dialog.tsx';
import {
  ChatMessage,
  Dashboard,
  InputBox,
  PermissionDialog,
  SessionList,
  ToolCard,
  UncommittedSnapshotBanner,
  YoloPanel,
} from './app/layout.tsx';
import {
  type McpServerListEntryView,
  McpSettingsPanel,
  type McpToolView,
  type McpTransport,
} from './app/mcp-settings-panel.tsx';
import {
  PermissionRulesPanel,
  type PermissionRuleView,
  type PermissionScope,
} from './app/permission-rules.tsx';
import {
  type SessionHistoryItemView,
  SessionHistoryPanel,
  type SessionHistorySearchResultView,
} from './app/session-history.tsx';
import {
  type SkillCatalogView,
  SkillsCatalogPanel,
  type SkillsOriginFilter,
} from './app/skills-catalog.tsx';
import {
  type ScheduledTaskView,
  type TaskKind,
  TaskPanel,
  type TaskRunView,
} from './app/task-panel.tsx';
import { type SpanDetailView, type SpanView, TracePanel } from './app/trace.tsx';
import { useAppContext } from './hooks/context.tsx';
import {
  selectHistory,
  selectMcp,
  selectPermissions,
  selectSkills,
  selectTasks,
  selectTrace,
} from './hooks/selectors.ts';
import { useDensity } from './lib/use-density.ts';
import { useHistoryStoreHandle } from './store/use-history-store.tsx';
import { useMcpStoreHandle } from './store/use-mcp-store.tsx';
import { usePermissionStoreHandle } from './store/use-permission-store.tsx';
import { useSkillsStoreHandle } from './store/use-skills-store.tsx';
import { useTaskStoreHandle } from './store/use-task-store.tsx';
import { useTraceStoreHandle } from './store/use-trace-store.tsx';

export interface YoloRiskItem {
  key: string;
  label: string;
  detail?: string;
  checked: boolean;
}

export interface AppProps {
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
  activeSessionId: string | null;
  busy: boolean;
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
    contextUsageRatio: number;
    cachedRatio: number;
    promptCost: number;
    completionCost: number;
    cachedCost: number;
    totalCost: number;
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
      role: 'system' | 'user' | 'assistant' | 'tool';
      text: string;
      timestamp: string;
      streaming?: boolean;
    }>
  >;
  messages: Array<{
    id: string;
    role: 'system' | 'user' | 'assistant' | 'tool';
    text: string;
    timestamp: string;
    streaming?: boolean;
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
    tool: string;
    tier: 'read' | 'write' | 'execute' | 'network' | 'destructive';
    argsSummary: string;
    diffPreview?: string;
    command?: string;
  } | null;
  onSend(text: string): void;
  onInterrupt(): void;
  onDecidePermission(
    decision: 'allow' | 'deny' | 'allow_session' | 'allow_project' | 'allow_global',
  ): void;
  onSelectSession(id: string): void;
  onCreateSession(): void;
  // §19 M5-11 / ADR-0043：任务面板数据 + 回调（caller 负责 invoke IPC；App 仅纯展示）
  //   全部 optional —— 单 session / 不接 task store 的 caller 不传也能渲染
  tasks?: ScheduledTaskView[];
  selectedTaskId?: string | null;
  taskHistory?: TaskRunView[];
  taskBusy?: boolean;
  taskError?: string | null;
  taskWizardVisible?: boolean;
  onSelectTask?(id: string): void;
  onOpenTaskWizard?(): void;
  onCloseTaskWizard?(): void;
  onCreateTask?(input: {
    name: string;
    kind: TaskKind;
    cron: string | null;
    timezone: string;
    payload: {
      workspaceRoot: string;
      profileId: string;
      prompt: string;
      yolo: boolean;
      budget: {
        maxTokensPerRun: number | null;
        maxCostUsdPerRun: number | null;
        maxToolCallsPerRun: number | null;
      };
    };
  }): void;
  onPauseTask?(id: string): void;
  onResumeTask?(id: string): void;
  onCancelTask?(id: string): void;
  onTriggerTask?(id: string): void;
  // §19 M5-16 / ADR-0045：权限规则管理面板数据 + 回调（caller 负责 invoke IPC）
  //   全部 optional —— 不接 guard store 的 caller 不传也能渲染（向后兼容）
  permissionRules?: readonly PermissionRuleView[];
  permissionRulesScope?: PermissionScope;
  permissionRulesBusy?: boolean;
  permissionRulesError?: string | null;
  onFilterPermissionRules?(next: PermissionScope): void;
  onRemovePermissionRule?(id: string): void;
  // §19 M5-09 / ADR-0046：会话历史管理面板数据 + 回调（caller 负责 invoke IPC）
  //   全部 optional —— 不接 history store 的 caller 不传也能渲染（向后兼容）
  historySessions?: readonly SessionHistoryItemView[];
  historySelectedId?: string | null;
  historySearchQuery?: string;
  historyCaseInsensitive?: boolean;
  historySearchResult?: SessionHistorySearchResultView | null;
  historySearching?: boolean;
  historyShowArchived?: boolean;
  historyBusy?: boolean;
  historyError?: string | null;
  onToggleHistoryShowArchived?(): void;
  onRefreshHistory?(): void;
  onSelectHistorySession?(id: string): void;
  onExportHistorySession?(id: string): void;
  onArchiveToggleHistorySession?(id: string, archived: boolean): void;
  onSetHistorySessionTags?(id: string, tags: readonly string[]): void;
  onSearchHistoryQuery?(value: string): void;
  onToggleHistoryCaseInsensitive?(): void;
  onSubmitHistorySearch?(): void;
  onClearHistorySearch?(): void;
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

// §19 M5-11 / ADR-0043：把 task 相关 props 归一到 taskPanel 入参（拆出以让 App complexity ≤ 15）
// §P1：升级为 hook — tasks / selectedTaskId / history / wizardVisible / busy / error 走 task store；
//   actions 仍走 AppProps。store=null 时退化到 props-only 投影（与重构前 buildTaskPanelProps 等价）。
function useTaskPanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = useTaskStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectTasks(ctx ?? props, state);
  return {
    visible: data.wizardVisible || data.tasks.length > 0 || error !== null,
    tasks: data.tasks,
    selectedTaskId: data.selectedTaskId,
    history: data.history,
    busy,
    error,
    wizardVisible: data.wizardVisible,
    onSelectTask: actions.onSelect ?? NOOP_TASK,
    onOpenWizard: actions.onOpenWizard ?? NOOP_TASK,
    onCloseWizard: actions.onCloseWizard ?? NOOP_TASK,
    onCreate: actions.onCreate ?? NOOP_TASK,
    onPause: actions.onPause ?? NOOP_TASK,
    onResume: actions.onResume ?? NOOP_TASK,
    onCancel: actions.onCancel ?? NOOP_TASK,
    onTrigger: actions.onTrigger ?? NOOP_TASK,
  };
}
const NOOP_TASK = (): void => undefined;

// §19 M5-16 / ADR-0045：把 permission rules 相关 props 归一到 panel 入参
//   拆出以让 App complexity ≤ 15；visible 仅在 caller 传了 onRemovePermissionRule 时为 true，
//   这样旧 caller（未接 guard store）不渲染新面板，保持向后兼容
// §P1：升级为 hook — rules / scope / busy / error 走 permission store；actions 仍走 AppProps。
function usePermissionRulesPanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = usePermissionStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectPermissions(ctx ?? props, state);
  return {
    visible: props.onRemovePermissionRule !== undefined,
    rules: data.rules,
    scope: data.scope,
    busy,
    error,
    onFilterChange: actions.onFilter ?? NOOP_PERMISSION,
    onRemove: actions.onRemove ?? NOOP_PERMISSION,
  };
}
const NOOP_PERMISSION = (): void => undefined;

// §19 M5-09 / ADR-0046：history 面板 10 个 action callback 现在由 useSessionHistoryPanelProps
//   内部走 useHistory().actions（selectHistory 的合并产物）；此处不再需要独立 helper。

// §19 M5-18 / ADR-0048：仪表盘 v2 装配 helper
//   visible = props.onRefreshDashboardV2 !== undefined 且 props.dashboardV2 已提供。
//   抽离到 helper 以让 App 主函数 complexity ≤ 15。
function buildDashboardV2Node(props: AppProps): ReactNode {
  if (!props.dashboardV2) return null;
  if (typeof props.onRefreshDashboardV2 !== 'function') return null;
  const d = props.dashboardV2;
  return (
    <DashboardV2
      scope={d.scope}
      byRole={d.byRole}
      byModel={d.byModel}
      cacheHitSeries={d.cacheHitSeries}
      budgetStatus={d.budgetStatus}
      busy={d.busy}
      error={d.error}
      onRefresh={props.onRefreshDashboardV2}
      onChangeScope={props.onChangeDashboardV2Scope ?? (() => undefined)}
    />
  );
}
function useSessionHistoryPanelProps(props: AppProps) {
  // 阶段 C+.5：sessions / busy / error 等 store 派生字段改由 history store 投影，
  // AppProps 中的字段保留为 fallback（向后兼容未挂 HistoryStoreProvider / AppProvider 的 caller）。
  //
  // 注意：与 hooks/useHistory.ts 不同，这里**不**走 requireAppContext —— main.test.tsx 现有 29 个
  // <App {...props}/> 直渲染用例未挂 AppProvider，所以 nullable context + nullable store 都接受；
  // store 缺失时退化到 props-only 投影（与重构前 buildSessionHistoryPanelProps 等价）。
  const ctx = useAppContext();
  const store = useHistoryStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectHistory(ctx ?? props, state);
  return {
    visible: props.onExportHistorySession !== undefined,
    sessions: data.sessions,
    selectedId: data.selectedId,
    busy,
    error,
    searchQuery: data.searchQuery,
    caseInsensitive: data.caseInsensitive,
    searching: data.searching,
    showArchived: data.showArchived,
    searchResult: data.searchResult,
    onToggleShowArchived: actions.onToggleShowArchived,
    onRefresh: actions.onRefresh,
    onSelect: actions.onSelect,
    onExport: actions.onExport,
    onArchiveToggle: actions.onArchiveToggle,
    onSetTags: actions.onSetTags,
    onSearchQuery: actions.onSearchQuery,
    onToggleCaseInsensitive: actions.onToggleCaseInsensitive,
    onSearchSubmit: actions.onSearchSubmit,
    onSearchClear: actions.onSearchClear,
  };
}

// §19 M5-17 / ADR-0051：Trace 面板 props 构造（同 TaskPanel / PermissionRulesPanel / SessionHistoryPanel 范式）
// §P1：升级为 hook — runId / spans / detail / selectedSpanId / busy / error 走 trace store；
//   actions 仍走 AppProps。
function useTracePanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = useTraceStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectTrace(ctx ?? props, state);
  return {
    visible: props.onRefreshTrace !== undefined,
    runId: data.runId,
    spans: data.spans,
    detail: data.detail,
    selectedSpanId: data.selectedSpanId,
    busy,
    error,
    onRunIdChange: (value: string) => actions.onRunIdChange?.(value),
    onRefresh: () => actions.onRefresh?.(),
    onSelectSpan: (id: string | null) => actions.onSelectSpan?.(id),
    onCloseDetail: () => actions.onCloseDetail?.(),
  };
}

// §19 M4-09 / ADR-0052：Skills 面板 props 构造
//   visible = onActivateSkill !== undefined（向后兼容旧 caller）
// §P1：升级为 hook — catalog / originFilter / counts / busy / error 走 skills store；actions 仍走 AppProps。
function useSkillsCatalogPanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = useSkillsStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectSkills(ctx ?? props, state);
  return {
    visible: props.onActivateSkill !== undefined,
    originFilter: data.originFilter,
    skills: data.catalog,
    totalCount: data.totalCount,
    activatedCount: data.activatedCount,
    busy,
    error,
    onChangeOriginFilter: (next: SkillsOriginFilter) => actions.onChangeOriginFilter?.(next),
    onActivate: (name: string) => actions.onActivate?.(name),
    onDeactivate: (name: string) => actions.onDeactivate?.(name),
  };
}

// §19 M4-04 / ADR-0062：MCP 管理 UI 面板 props 构造
//   visible = onRefreshMcp !== undefined（向后兼容旧 caller）
// §P1：升级为 hook — servers / showAdd / expandedServerId / toolsByServer / busy / error /
// addBusy / addError / toolsBusyByServer / toolsErrorByServer 走 mcp store；actions 仍走 AppProps。
function useMcpSettingsPanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = useMcpStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, addBusy, error, addError, toolsBusyByServer, toolsErrorByServer, actions } =
    selectMcp(ctx ?? props, state);
  return {
    visible: props.onRefreshMcp !== undefined,
    servers: data.servers,
    busy,
    error,
    showAdd: data.showAdd === true,
    addBusy,
    addError,
    expandedServerId: data.expandedServerId,
    toolsByServer: data.toolsByServer,
    toolsBusyByServer,
    toolsErrorByServer,
    onRefresh: () => actions.onRefresh?.(),
    onOpenAdd: () => actions.onOpenAdd?.(),
    onCancelAdd: () => actions.onCancelAdd?.(),
    onAddServer: (input: {
      id: string;
      transport: McpTransport;
      command: string;
      args: string;
      timeoutMs: number;
    }) => actions.onAddServer?.(input),
    onToggleEnabled: (serverId: string) => actions.onToggleEnabled?.(serverId),
    onReconnect: (serverId: string) => actions.onReconnect?.(serverId),
    onRemove: (serverId: string) => actions.onRemove?.(serverId),
    onToggleExpand: (serverId: string) => actions.onToggleExpand?.(serverId),
    onLoadTools: (serverId: string) => actions.onLoadTools?.(serverId),
  };
}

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
//   「山海烛龙」主题：玄黑夜息 + 朱砂赤瞳 + 思源宋体 + 3 栏布局
type LeftTab = 'session' | 'task' | 'permission' | 'history' | 'mcp';

function ZhTopbar({
  activeSessionId,
  channelStatus,
}: {
  activeSessionId: string | null;
  channelStatus: ChannelStatus | null;
}): ReactNode {
  return (
    <header className="zh-topbar">
      <div className="zh-brand">
        <span className="zh-brand-mark">山海烛龙</span>
        <span className="zh-brand-en">shanhai-coding</span>
      </div>
      <div className="zh-topbar-spacer" />
      <div className="zh-topbar-meta">
        <ChannelStatusBar status={channelStatus} />
        <span>{activeSessionId ?? 'no session'}</span>
      </div>
    </header>
  );
}

function ZhLeftSidebar(props: {
  activeSessionId: string | null;
  sessionListProps: ReactNode;
  taskPanelProps: ReturnType<typeof useTaskPanelProps>;
  permissionPanelProps: ReturnType<typeof usePermissionRulesPanelProps>;
  historyPanelProps: ReturnType<typeof useSessionHistoryPanelProps>;
  mcpSettingsPanelProps: ReturnType<typeof useMcpSettingsPanelProps>;
}): ReactNode {
  const [leftTab, setLeftTab] = useState<LeftTab>('session');
  const tab = leftTab;
  const tabs: Array<{ key: LeftTab; label: string }> = [
    { key: 'session', label: '会话' },
    { key: 'task', label: '任务' },
    { key: 'permission', label: '权限' },
    { key: 'history', label: '历史' },
    { key: 'mcp', label: 'MCP' },
  ];
  // [§19 M5-19 v2] 所有 panel 都挂载在 DOM,非 active tab 用 display:none
  //   隐藏。保留 panel 状态/IPC 订阅(SPEC §9.5 规则 4 + 测试期望)。
  const isActive = (k: LeftTab) => tab === k;
  return (
    <aside className="zh-sidebar zh-sidebar--left">
      <div className="zh-sidebar-head">
        <span className="zh-sidebar-title">会话 · Sessions</span>
        <button
          type="button"
          className="zh-primary"
          style={{ fontSize: 11, padding: '4px 8px' }}
          onClick={() =>
            props.sessionListProps &&
            (props.sessionListProps as { props: { onCreate?: () => void } }).props.onCreate?.()
          }
        >
          + 新建
        </button>
      </div>
      <div className="zh-sidebar-body">
        <div style={{ display: isActive('session') ? 'block' : 'none' }}>
          {props.sessionListProps}
        </div>
        <div style={{ display: isActive('task') ? 'block' : 'none' }}>
          <TaskPanel {...props.taskPanelProps} />
        </div>
        <div style={{ display: isActive('permission') ? 'block' : 'none' }}>
          <PermissionRulesPanel {...props.permissionPanelProps} />
        </div>
        <div style={{ display: isActive('history') ? 'block' : 'none' }}>
          <SessionHistoryPanel {...props.historyPanelProps} />
        </div>
        <div style={{ display: isActive('mcp') ? 'block' : 'none' }}>
          <McpSettingsPanel {...props.mcpSettingsPanelProps} />
        </div>
      </div>
      <div className="zh-tabs" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            className="zh-tab"
            data-active={tab === t.key}
            onClick={() => setLeftTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
    </aside>
  );
}

function ZhCenterColumn(props: {
  visibleMessages: AppProps['messages'];
  tools: AppProps['tools'];
  tracePanelProps: ReturnType<typeof useTracePanelProps>;
  onSend: AppProps['onSend'];
  onInterrupt?: AppProps['onInterrupt'];
  busy: boolean;
}): ReactNode {
  return (
    <main className="zh-center">
      <div className="zh-trace-bar">
        <TracePanel {...props.tracePanelProps} />
      </div>
      <div className="zh-messages">
        {props.visibleMessages.map((m) => (
          <ChatMessage
            key={m.id}
            id={m.id}
            senderRole={m.role}
            text={m.text}
            timestamp={m.timestamp}
            {...(m.streaming ? { streaming: true } : {})}
          />
        ))}
      </div>
      {props.tools.length > 0 ? (
        <div className="zh-tools">
          {props.tools.map((t, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: ToolCard 无唯一 id，name+index 组合保证唯一
            <ToolCard key={`${t.name}-${i}`} {...t} />
          ))}
        </div>
      ) : null}
      <div className="zh-input-area">
        <div className="zh-input-wrap">
          <InputBox
            placeholder="向烛龙许愿…（Enter 发送 / Shift+Enter 换行）"
            onSend={props.onSend}
            onInterrupt={props.onInterrupt ?? (() => {})}
            busy={props.busy}
            multiLine
          />
        </div>
      </div>
    </main>
  );
}

function ZhRightSidebar(props: {
  skillsPanelProps: ReturnType<typeof useSkillsCatalogPanelProps>;
  dashboardV2Node: ReactNode;
  dashboard: AppProps['dashboard'];
}): ReactNode {
  return (
    <aside className="zh-sidebar zh-sidebar--right">
      <div className="zh-sidebar-body">
        <section className="zh-right-section">
          <div className="zh-right-section-title">
            <span>技能 · Skills</span>
            <span style={{ color: 'var(--zh-jade)' }}>●</span>
          </div>
          <SkillsCatalogPanel {...props.skillsPanelProps} />
        </section>
        <section className="zh-right-section">
          <div className="zh-right-section-title">费用 · Tokens</div>
          {props.dashboardV2Node}
          <Dashboard {...props.dashboard} />
        </section>
      </div>
    </aside>
  );
}

export function App(props: AppProps): ReactNode {
  // 阶段 A.6：把当前窗口宽度对应的 density 写到 <html data-density>。
  // useDensity 的副作用由 React effect 触发，调用一次足够。
  useDensity();
  const visibleMessages = selectVisibleMessages(props);
  const taskPanelProps = useTaskPanelProps(props);
  const permissionPanelProps = usePermissionRulesPanelProps(props);
  const historyPanelProps = useSessionHistoryPanelProps(props);
  const dashboardV2Node = buildDashboardV2Node(props);
  const tracePanelProps = useTracePanelProps(props);
  const skillsPanelProps = useSkillsCatalogPanelProps(props);
  const mcpSettingsPanelProps = useMcpSettingsPanelProps(props);

  // 浮层：YOLO / Uncommitted / Permission / Consent（位置脱离 grid 流动）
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
      visible={!!props.pendingPermission}
      tool={props.pendingPermission?.tool ?? ''}
      tier={props.pendingPermission?.tier ?? 'read'}
      argsSummary={props.pendingPermission?.argsSummary ?? ''}
      {...(props.pendingPermission?.diffPreview
        ? { diffPreview: props.pendingPermission.diffPreview }
        : {})}
      {...(props.pendingPermission?.command ? { command: props.pendingPermission.command } : {})}
      onDecide={props.onDecidePermission}
    />
  );

  return (
    <div className="zh-app" data-theme="zhulong">
      <ZhTopbar
        activeSessionId={props.activeSessionId}
        channelStatus={props.channelStatus ?? null}
      />
      {yoloNode}
      {uncommittedNode}

      <div className="zh-main" data-active-session={props.activeSessionId ?? ''}>
        <ZhLeftSidebar
          activeSessionId={props.activeSessionId}
          sessionListProps={
            <SessionList
              sessions={props.sessions}
              activeSessionId={props.activeSessionId}
              onSelect={props.onSelectSession}
              onCreate={props.onCreateSession}
            />
          }
          taskPanelProps={taskPanelProps}
          permissionPanelProps={permissionPanelProps}
          historyPanelProps={historyPanelProps}
          mcpSettingsPanelProps={mcpSettingsPanelProps}
        />

        <ZhCenterColumn
          visibleMessages={visibleMessages}
          tools={props.tools}
          tracePanelProps={tracePanelProps}
          onSend={props.onSend}
          onInterrupt={props.onInterrupt}
          busy={props.busy}
        />

        <ZhRightSidebar
          skillsPanelProps={skillsPanelProps}
          dashboardV2Node={dashboardV2Node}
          dashboard={props.dashboard}
        />
      </div>

      {permissionDialogNode}
      {buildConsentDialogNode(props)}
    </div>
  );
}
