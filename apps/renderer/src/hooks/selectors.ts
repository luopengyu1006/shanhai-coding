/**
 * 纯选择器：从 AppProps 派生各域结果。
 *
 * 设计动机：hook 测试在 node 环境跑（无 DOM），不能依赖 React Context。
 * 把每个 hook 的"挑字段"逻辑抽成纯函数，hook 内部只是 ctx + selector 的薄壳。
 * 这样：
 *   1. selector 可独立单测（纯函数，秒级反馈）
 *   2. hook 抛错路径单独测试（不在此处）
 *   3. 阶段 C+：session 域（useSession）走 store 投影；其它域保持 AppProps
 */
import type { AppProps, YoloRiskItem } from '../main.tsx';
import type { DashboardV2State } from '../store/dashboard-v2-store.ts';
import type { HistoryState } from '../store/history-store.ts';
import type { McpState } from '../store/mcp-store.ts';
import type { PermissionState } from '../store/permission-store.ts';
import type { SessionState } from '../store/session-store.ts';
import type { SkillsState } from '../store/skills-store.ts';
import { applyStoreToProps } from '../store/store-to-props.ts';
import type { TaskState } from '../store/task-store.ts';
import type { TraceState } from '../store/trace-store.ts';

/** §0.1 hard rule 9：空操作兜底（防止 reducer / hook callback 抛错） */
const noop = (): void => undefined;

export function selectSession(p: AppProps, store: SessionState | null = null) {
  // §C+：session 域（sessions / activeSessionId / busy / messages / tools / dashboard）
  //   走 store 投影；其它保持 AppProps。
  const merged = applyStoreToProps(p, store);
  return {
    data: {
      sessions: merged.sessions,
      activeSessionId: merged.activeSessionId,
      messages: merged.messages,
      tools: merged.tools,
    },
    busy: merged.busy,
    error: null as null,
    actions: {
      onSend: p.onSend,
      onInterrupt: p.onInterrupt,
      onSelectSession: p.onSelectSession,
      onCreateSession: p.onCreateSession,
    },
  };
}

export function selectPermissions(p: AppProps, permissionStore: PermissionState | null = null) {
  // §C+.4：permission 域（rules / scope / busy / error）走 store 投影；
  //   pendingPermission + actions 保持 AppProps。
  //   pendingPermission 是 session 域的 runtime 事件（permission.requested）；
  //   留 C+ 后续卡按需扩展 session reducer。
  const merged = applyStoreToProps(p, null, null, null, permissionStore);
  return {
    data: {
      pendingPermission: p.pendingPermission,
      rules: merged.permissionRules ?? [],
      scope: merged.permissionRulesScope ?? ('all' as never),
    },
    busy: merged.permissionRulesBusy ?? false,
    error: merged.permissionRulesError ?? null,
    actions: {
      onDecide: p.onDecidePermission,
      onFilter: p.onFilterPermissionRules,
      onRemove: p.onRemovePermissionRule,
    },
  };
}

export function selectTasks(p: AppProps, taskStore: TaskState | null = null) {
  // §C+.2：task 域（tasks / selectedTaskId / taskHistory / taskBusy / taskError /
  //   taskWizardVisible）走 store 投影；actions / 其它保持 AppProps。
  //   session 域由 selectSession 处理；这里不传 sessionStore（null）。
  const merged = applyStoreToProps(p, null, taskStore);
  return {
    data: {
      tasks: merged.tasks ?? [],
      selectedTaskId: merged.selectedTaskId ?? null,
      history: merged.taskHistory ?? [],
      wizardVisible: merged.taskWizardVisible ?? false,
    },
    busy: merged.taskBusy ?? false,
    error: merged.taskError ?? null,
    actions: {
      onSelect: p.onSelectTask,
      onOpenWizard: p.onOpenTaskWizard,
      onCloseWizard: p.onCloseTaskWizard,
      onCreate: p.onCreateTask,
      onPause: p.onPauseTask,
      onResume: p.onResumeTask,
      onCancel: p.onCancelTask,
      onTrigger: p.onTriggerTask,
    },
  };
}

export function selectSkills(p: AppProps, skillsStore: SkillsState | null = null) {
  // §C+.6：skills 域（catalog / originFilter / counts / busy / error）走 store 投影；
  //   actions 保持 AppProps。
  const merged = applyStoreToProps(p, null, null, null, null, null, skillsStore);
  return {
    data: {
      catalog: merged.skillsCatalog ?? [],
      originFilter: merged.skillsOriginFilter ?? ('all' as never),
      totalCount: merged.skillsTotalCount ?? 0,
      activatedCount: merged.skillsActivatedCount ?? 0,
    },
    busy: merged.skillsBusy ?? false,
    error: merged.skillsError ?? null,
    actions: {
      onChangeOriginFilter: p.onChangeSkillsOriginFilter,
      onActivate: p.onActivateSkill,
      onDeactivate: p.onDeactivateSkill,
    },
  };
}

export function selectMcp(p: AppProps, mcpStore: McpState | null = null) {
  // §C+.3：mcp 域（servers / showAdd / expandedServerId / toolsByServer / busy / error /
  //   addBusy / addError / toolsBusyByServer / toolsErrorByServer）走 mcp store 投影；
  //   actions 保持 AppProps。
  const merged = applyStoreToProps(p, null, null, mcpStore);
  return {
    data: {
      servers: merged.mcpServers ?? [],
      showAdd: merged.mcpShowAdd ?? false,
      expandedServerId: merged.mcpExpandedServerId ?? null,
      toolsByServer: merged.mcpToolsByServer ?? {},
    },
    busy: merged.mcpBusy ?? false,
    addBusy: merged.mcpAddBusy ?? false,
    error: merged.mcpError ?? null,
    addError: merged.mcpAddError ?? null,
    toolsBusyByServer: merged.mcpToolsBusyByServer ?? {},
    toolsErrorByServer: merged.mcpToolsErrorByServer ?? {},
    actions: {
      onRefresh: p.onRefreshMcp,
      onOpenAdd: p.onOpenMcpAdd,
      onCancelAdd: p.onCancelMcpAdd,
      onAddServer: p.onAddMcpServer,
      onToggleEnabled: p.onToggleMcpEnabled,
      onReconnect: p.onReconnectMcp,
      onRemove: p.onRemoveMcpServer,
      onToggleExpand: p.onToggleMcpExpand,
      onLoadTools: p.onLoadMcpTools,
    },
  };
}

export function selectDashboard(p: AppProps, dashboardV2Store: DashboardV2State | null = null) {
  // §C+.7：dashboard v2 域（scope / byRole / byModel / cacheHitSeries / budgetStatus /
  //   busy / error）走 store 投影；legacy dashboard 保持 AppProps。
  //   actions 保持 AppProps。
  const merged = applyStoreToProps(p, null, null, null, null, null, null, dashboardV2Store);
  return {
    data: {
      legacy: p.dashboard,
      v2: merged.dashboardV2,
    },
    busy: merged.dashboardV2?.busy ?? false,
    error: merged.dashboardV2?.error ?? null,
    actions: {
      onRefreshV2: p.onRefreshDashboardV2,
      onChangeScope: p.onChangeDashboardV2Scope,
    },
  };
}

export function selectTrace(p: AppProps, traceStore: TraceState | null = null) {
  // §C+.8：trace 域（runId / spans / selectedSpanId / detail / busy / error）走 trace store 投影；
  //   actions 保持 AppProps。
  const merged = applyStoreToProps(p, null, null, null, null, null, null, null, traceStore);
  return {
    data: {
      runId: merged.traceRunId ?? '',
      spans: merged.traceSpans ?? [],
      detail: merged.traceDetail ?? ({ span: null } as never),
      selectedSpanId: merged.traceSelectedSpanId ?? null,
    },
    busy: merged.traceBusy ?? false,
    error: merged.traceError ?? null,
    actions: {
      onRunIdChange: p.onTraceRunIdChange,
      onRefresh: p.onRefreshTrace,
      onSelectSpan: p.onSelectTraceSpan,
      onCloseDetail: p.onCloseTraceDetail,
    },
  };
}

export function selectYoloSnapshotConsentChannel(p: AppProps) {
  return {
    yolo: p.yolo,
    snapshot: p.uncommittedSnapshot ?? null,
    consent: p.embeddingConsent ?? null,
    channelStatus: p.channelStatus ?? null,
    busy: p.busy,
    actions: {
      onToggleYoloRisk: p.onToggleYoloRisk,
      onDisableYolo: p.onDisableYolo,
      onConfirmYolo: p.onConfirmYolo,
      onKeepUncommitted: p.onKeepUncommitted,
      onRollbackUncommitted: p.onRollbackUncommitted,
      onAgreeConsent: p.onAgreeEmbeddingConsent,
      onDeclineConsent: p.onDeclineEmbeddingConsent,
      onLearnMoreConsent: p.onLearnMoreEmbeddingConsent,
    },
  };
}

/**
 * §C+.5：history 域选择器
 *   sessions / selectedId / searchQuery / caseInsensitive / searchResult /
 *   searching / showArchived / busy / error 走 store 投影；actions 保持 AppProps。
 */
export function selectHistory(p: AppProps, historyStore: HistoryState | null = null) {
  const merged = applyStoreToProps(p, null, null, null, null, historyStore);
  return {
    data: selectHistoryData(merged),
    busy: merged.historyBusy ?? false,
    error: merged.historyError ?? null,
    actions: selectHistoryActions(p),
  };
}

/** §C+.5：拆出 data 投影子函数以让 selectHistory complexity ≤ 15 */
function selectHistoryData(merged: AppProps) {
  return {
    sessions: merged.historySessions ?? [],
    selectedId: merged.historySelectedId ?? null,
    searchQuery: merged.historySearchQuery ?? '',
    caseInsensitive: merged.historyCaseInsensitive === true,
    searching: merged.historySearching === true,
    showArchived: merged.historyShowArchived === true,
    searchResult: merged.historySearchResult ?? null,
  };
}

/** §C+.5：拆出 actions 子函数（10 个 callback 集中映射） */
function selectHistoryActions(p: AppProps) {
  return {
    onToggleShowArchived: p.onToggleHistoryShowArchived ?? noop,
    onRefresh: p.onRefreshHistory ?? noop,
    onSelect: p.onSelectHistorySession ?? noop,
    onExport: p.onExportHistorySession ?? noop,
    onArchiveToggle: p.onArchiveToggleHistorySession ?? noop,
    onSetTags: p.onSetHistorySessionTags ?? noop,
    onSearchQuery: p.onSearchHistoryQuery ?? noop,
    onToggleCaseInsensitive: p.onToggleHistoryCaseInsensitive ?? noop,
    onSearchSubmit: p.onSubmitHistorySearch ?? noop,
    onSearchClear: p.onClearHistorySearch ?? noop,
  };
}

export type YoloSnapshotConsentChannelResult = ReturnType<typeof selectYoloSnapshotConsentChannel>;
export type YoloRiskItemAlias = YoloRiskItem;

// 别名：useXxx.ts 中 export type { UseXxxResult } 需要
export type UseSessionResult = ReturnType<typeof selectSession>;
export type UsePermissionsResult = ReturnType<typeof selectPermissions>;
export type UseTasksResult = ReturnType<typeof selectTasks>;
export type UseSkillsResult = ReturnType<typeof selectSkills>;
export type UseMcpResult = ReturnType<typeof selectMcp>;
export type UseDashboardResult = ReturnType<typeof selectDashboard>;
export type UseTraceResult = ReturnType<typeof selectTrace>;
export type UseHistoryResult = ReturnType<typeof selectHistory>;
