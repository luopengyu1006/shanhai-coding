/**
 * §C+ — store 状态 → AppProps 域数据 投影
 *
 *  设计动机：
 *    - 阶段 A.5 的 useXxx hooks 全部走 selectXxx(p: AppProps) 派生；
 *    - 阶段 C 引入了 store，但 hooks API 表面要保持稳定（避免大改 8 个 hook + 12 个 panel 测）。
 *    - 折中：把 store 状态投影成"session / task 域" AppProps 字段，merge 进原 AppProps；
 *      然后 selectSession(merged) / selectTasks(merged) 走旧路径工作。
 *
 *  原则（§0.1 硬规则 9：loud-fail）：
 *    - store 提供的字段永远覆盖 AppProps 中同名字段（store 是 source of truth）
 *    - store 缺位（Provider 未挂）→ 返纯 AppProps（保持 main.test.tsx 兼容）
 *    - 投影不可变（不修改原 props / store）
 *
 *  后续扩展：MCP / permissions / skills / dashboard v2 / trace
 *  域的 store 投影按需补。
 */

import type {
  CacheHitPointView,
  SessionId,
  UsageByModelRowView,
  UsageByRoleRowView,
} from '@shanhai/contracts';
import type { McpToolView } from '../app/mcp-settings-panel.tsx';
import type { AppProps } from '../main.tsx';
import type { DashboardV2State } from './dashboard-v2-store.ts';
import type { McpState } from './mcp-store.ts';
import type { PermissionState } from './permission-store.ts';
import type {
  PendingPermission,
  SessionResultBadge,
  SessionState,
  StoreDashboard,
  StoreMessage,
} from './session-store.ts';
import { orderSessionsForSidebar, selectRunningSessionIds } from './session-store.ts';
import type { SkillsState } from './skills-store.ts';
import type { TaskState } from './task-store.ts';
import type { TraceState } from './trace-store.ts';

/**
 * §C+：把 store 维护的 session / task / mcp / permission / skills / dashboard v2 / trace
 *   域状态叠加到 AppProps 上。
 *   字段覆盖关系（session 域）：
 *     - sessions：从 store.messagesBySession 提取 sessionId → 构造 session meta
 *       （仅含 id；title / updatedAt 暂缺，由 entry.tsx 后续 seed 阶段补）
 *     - activeSessionId：store.activeSessionId ?? props.activeSessionId
 *     - busy：store.busy
 *     - messages / messagesBySession：store 全权
 *     - tools：当前 activeSessionId 的 tools（兼容单 session view）
 *     - dashboard：store 全权
 *   字段覆盖关系（task 域）：
 *     - tasks / selectedTaskId / taskHistory / taskBusy / taskError / taskWizardVisible
 *       全权从 task store；store 缺位时保留 base。
 *   字段覆盖关系（mcp 域）：
 *     - mcpServers / mcpShowAdd / mcpExpandedServerId / mcpToolsByServer /
 *       mcpBusy / mcpError / mcpAddBusy / mcpAddError / mcpToolsBusyByServer /
 *       mcpToolsErrorByServer 全权从 mcp store；store 缺位时保留 base。
 *   字段覆盖关系（permission 域）：
 *     - permissionRules / permissionRulesScope / permissionRulesBusy / permissionRulesError
 *       全权从 permission store；store 缺位时保留 base。
 *   字段覆盖关系（skills 域）：
 *     - skillsCatalog / skillsOriginFilter / skillsTotalCount / skillsActivatedCount /
 *       skillsBusy / skillsError 全权从 skills store；store 缺位时保留 base。
 *   字段覆盖关系（dashboard v2 域）：
 *     - dashboardV2（整体对象：scope / byRole / byModel / cacheHitSeries / budgetStatus /
 *       busy / error）全权从 dashboard v2 store；store 缺位时保留 base。
 *   字段覆盖关系（trace 域）：
 *     - traceRunId / traceSpans / traceSelectedSpanId / traceDetail / traceBusy / traceError
 *       全权从 trace store；store 缺位时保留 base。
 *   其它域（yolo / channel / consent）
 *   保持 AppProps 形态，store 暂不管理。
 */
export function applyStoreToProps(
  props: AppProps,
  sessionStore: SessionState | null,
  taskStore: TaskState | null = null,
  mcpStore: McpState | null = null,
  permissionStore: PermissionState | null = null,
  skillsStore: SkillsState | null = null,
  dashboardV2Store: DashboardV2State | null = null,
  traceStore: TraceState | null = null,
): AppProps {
  let merged: AppProps = props;
  if (sessionStore !== null) merged = mergeSessionStore(merged, sessionStore);
  if (taskStore !== null) merged = mergeTaskStore(merged, taskStore);
  if (mcpStore !== null) merged = mergeMcpStore(merged, mcpStore);
  if (permissionStore !== null) merged = mergePermissionStore(merged, permissionStore);
  if (skillsStore !== null) merged = mergeSkillsStore(merged, skillsStore);
  if (dashboardV2Store !== null) merged = mergeDashboardV2Store(merged, dashboardV2Store);
  if (traceStore !== null) merged = mergeTraceStore(merged, traceStore);
  return merged;
}

/** §C+.1：session 域投影 — sessions / activeSessionId / busy / messages / runs / dashboard */
function mergeSessionStore(merged: AppProps, sessionStore: SessionState): AppProps {
  const activeSid = sessionStore.activeSessionId;
  return {
    ...merged,
    sessions: orderSessionsForSidebar(deriveSessionsFromStore(sessionStore, merged.sessions)),
    activeSessionId: sessionStore.activeSessionId ?? merged.activeSessionId,
    busy: sessionStore.busy,
    // P0：per-session 运行态（多会话并行时不再互相禁用输入框）
    //   ask_user 挂起时 run 已收尾但本轮对话未结束 —— 视作 busy（新输入走排队）
    activeSessionBusy: activeSid
      ? (sessionStore.runsBySession[activeSid] ?? []).some((r) => r.status === 'running') ||
        Boolean(sessionStore.pendingQuestionsBySession?.[activeSid])
      : false,
    // P1：运行中排队消息（主进程事件投影）
    pendingInputs: activeSid ? (sessionStore.pendingInputsBySession?.[activeSid] ?? []) : [],
    // P2-9：todo 清单快照（todo.updated 事件投影；切会话互不覆盖）
    todos: activeSid ? (sessionStore.todosBySession[activeSid] ?? []) : [],
    messagesBySession: projectMessages(sessionStore.messagesBySession),
    messages: sessionStore.activeSessionId
      ? (sessionStore.messagesBySession[sessionStore.activeSessionId] ?? merged.messages)
      : merged.messages,
    runsBySession: projectRuns(sessionStore.runsBySession),
    // tools 现在装在 runsBySession[].toolCalls 里；外层 AppProps.tools 留空避免双渲染
    tools: [],
    dashboard: projectDashboard(sessionStore.dashboard, merged.dashboard),
    // docs/PLAN-multi-session-parallel P5：侧栏并行运行徽标——只派生 sid 集合
    runningSessionIds: selectRunningSessionIds(sessionStore),
    // §Sidebar-result-badge：结果未读徽标（sessionId → 种类）
    sessionResultBadges: sessionStore.unreadResults as Readonly<Record<string, SessionResultBadge>>,
    // 人工审核：store 的 projected pendingPermission 覆盖 AppProps 基线
    pendingPermission: projectPendingPermission(
      sessionStore.pendingPermission,
      merged.pendingPermission,
    ),
    // 工作区入口闸门：locked = 顶栏只让看不让切
    workspaceGate: sessionStore.workspaceGate,
  };
}

/**
 * 人工审核挂起项投影：PendingPermission(detail) → AppProps.pendingPermission(扁平字段）。
 *   PermissionDetail 是 Guard 的结构化描述；UI 只需要标题 / 命令 / findings 等展示字段。
 */
export function projectPendingPermission(
  pending: PendingPermission | null,
  fallback: AppProps['pendingPermission'] = null,
): NonNullable<AppProps['pendingPermission']> | null {
  if (!pending) return fallback ?? null;
  const d = pending.detail;
  return {
    sessionId: pending.sessionId,
    requestId: pending.requestId,
    tool: d.toolName,
    tier: d.tier,
    argsSummary: d.argsSummary ?? '',
    ...(d.command ? { command: d.command } : {}),
    ...(d.findings ? { findings: d.findings } : {}),
    ...(d.requiresReview === true ? { requiresReview: true } : {}),
    // 步骤 4：提醒强度透传给 UI。modal 才弹模态框；notice 仅在工具卡片打标。
    ...(d.promptLevel !== undefined ? { promptLevel: d.promptLevel } : {}),
    ...(d.classifier !== undefined ? { classifier: d.classifier } : {}),
    ...(d.reversible !== undefined ? { reversible: d.reversible } : {}),
    ...(d.mode !== undefined ? { mode: d.mode } : {}),
    ...(d.classKey !== undefined ? { classKey: d.classKey } : {}),
  };
}

/** §C+.2：task 域投影 — tasks / selectedTaskId / taskHistory / busy / error / wizardVisible */
function mergeTaskStore(merged: AppProps, taskStore: TaskState): AppProps {
  // AppProps.tasks 形态为 mutable[]，store 维护的是 readonly[]；
  //   投影时复制成 mutable（不修改 store 内部引用）
  const tasks = taskStore.tasks.length > 0 ? [...taskStore.tasks] : merged.tasks;
  const taskHistory =
    taskStore.taskHistory.length > 0 ? [...taskStore.taskHistory] : (merged.taskHistory ?? []);
  const selectedTaskId = taskStore.selectedTaskId ?? merged.selectedTaskId ?? null;
  return {
    ...merged,
    ...(tasks !== undefined ? { tasks } : {}),
    ...(selectedTaskId !== undefined ? { selectedTaskId } : {}),
    ...(taskHistory !== undefined ? { taskHistory } : {}),
    taskBusy: taskStore.busy,
    taskError: taskStore.error,
    taskWizardVisible: taskStore.wizardVisible,
  };
}

/** §C+.3：mcp 域投影 — servers / showAdd / expandedServerId / toolsByServer / busy / error / addBusy / addError */
function mergeMcpStore(merged: AppProps, mcpStore: McpState): AppProps {
  const mcpServers = mcpStore.servers.length > 0 ? [...mcpStore.servers] : merged.mcpServers;
  return {
    ...merged,
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    mcpShowAdd: mcpStore.showAdd,
    mcpExpandedServerId: mcpStore.expandedServerId,
    mcpToolsByServer: projectMcpToolsByServer(mcpStore.toolsByServer),
    mcpBusy: mcpStore.busy,
    mcpError: mcpStore.error,
    mcpAddBusy: mcpStore.addBusy,
    mcpAddError: mcpStore.addError,
    mcpToolsBusyByServer: { ...mcpStore.toolsBusyByServer },
    mcpToolsErrorByServer: { ...mcpStore.toolsErrorByServer },
  };
}

/** §C+.4：permission 域投影 — rules / scope / busy / error */
function mergePermissionStore(merged: AppProps, permissionStore: PermissionState): AppProps {
  const permissionRules =
    permissionStore.rules.length > 0 ? [...permissionStore.rules] : merged.permissionRules;
  return {
    ...merged,
    ...(permissionRules !== undefined ? { permissionRules } : {}),
    permissionRulesScope: permissionStore.scope,
    permissionRulesBusy: permissionStore.busy,
    permissionRulesError: permissionStore.error,
  };
}

/** §C+.6：skills 域投影 — catalog / totalCount / activatedCount / originFilter / busy / error */
function mergeSkillsStore(merged: AppProps, skillsStore: SkillsState): AppProps {
  const skillsCatalog =
    skillsStore.skills.length > 0 ? [...skillsStore.skills] : merged.skillsCatalog;
  // totalCount / activatedCount 派生自 skills 列表
  const totalCount =
    skillsStore.skills.length > 0 ? skillsStore.skills.length : (merged.skillsTotalCount ?? 0);
  const activatedCount =
    skillsStore.skills.length > 0
      ? skillsStore.skills.filter((s) => s.activated).length
      : (merged.skillsActivatedCount ?? 0);
  return {
    ...merged,
    ...(skillsCatalog !== undefined ? { skillsCatalog } : {}),
    ...(totalCount !== undefined ? { skillsTotalCount: totalCount } : {}),
    ...(activatedCount !== undefined ? { skillsActivatedCount: activatedCount } : {}),
    skillsOriginFilter: skillsStore.originFilter,
    skillsBusy: skillsStore.busy,
    skillsError: skillsStore.error,
  };
}

/** §C+.7：dashboard v2 域投影 — scope / byRole / byModel / cacheHitSeries / budgetStatus / busy / error */
function mergeDashboardV2Store(merged: AppProps, dashboardV2Store: DashboardV2State): AppProps {
  // AppProps.dashboardV2 是 inline 定义的（不直接复用 contracts 类型），投影时把 store
  //   字段映射到 inline 形态；store 缺位时保留 base。
  const hasData = dashboardV2Store.byRole.length > 0 || dashboardV2Store.budgetStatus !== null;
  if (!hasData) return merged;
  const v2 = {
    scope: dashboardV2Store.scope,
    byRole: [...dashboardV2Store.byRole] as readonly UsageByRoleRowView[] as never,
    byModel: [...dashboardV2Store.byModel] as readonly UsageByModelRowView[] as never,
    cacheHitSeries: [...dashboardV2Store.cacheHitSeries] as readonly CacheHitPointView[] as never,
    budgetStatus: dashboardV2Store.budgetStatus
      ? ({ ...dashboardV2Store.budgetStatus } as never)
      : ({} as never),
    busy: dashboardV2Store.busy,
    error: dashboardV2Store.error,
  };
  return { ...merged, dashboardV2: v2 as never };
}

/** §C+.8：trace 域投影 — runId / spans / selectedSpanId / detail / busy / error */
function mergeTraceStore(merged: AppProps, traceStore: TraceState): AppProps {
  // spans 复制成 mutable（AppProps.traceSpans 是 readonly[]）
  const traceSpans = traceStore.spans.length > 0 ? [...traceStore.spans] : merged.traceSpans;
  const traceSelectedSpanId = traceStore.selectedSpanId ?? merged.traceSelectedSpanId ?? null;
  return {
    ...merged,
    ...(traceSpans !== undefined ? { traceSpans } : {}),
    ...(traceSelectedSpanId !== undefined ? { traceSelectedSpanId } : {}),
    traceRunId: traceStore.runId,
    traceDetail: traceStore.detail,
    traceBusy: traceStore.busy,
    traceError: traceStore.error,
  };
}

/** McpState.toolsByServer（readonly record）→ AppProps.mcpToolsByServer（mutable record） */
function projectMcpToolsByServer(
  byServer: Readonly<Record<string, readonly McpToolView[]>>,
): NonNullable<AppProps['mcpToolsByServer']> {
  const out: Record<string, McpToolView[]> = {};
  for (const [k, list] of Object.entries(byServer)) {
    out[k] = [...list];
  }
  return out as NonNullable<AppProps['mcpToolsByServer']>;
}

/** 从 store 提取 sessionId 列表（保持 AppProps.sessions 的形态） */
function deriveSessionsFromStore(
  store: SessionState,
  fallback: AppProps['sessions'],
): AppProps['sessions'] {
  // §Sidebar-order-v2：**以 store.sessions 为唯一事实源**。
  //   之前这里取的是 Object.keys(store.messagesBySession) —— 即「哪些会话加载过
  //   消息」的插入序，与侧栏实际渲染用的 store.sessions 是两套来源，两条投影路径
  //   会给出不同的会话集合与顺序。
  if (store.sessions.length === 0) return fallback;
  // 已知 sessionId：保留 fallback 中的 title / updatedAt；fallback 中缺则用占位
  const lookup = new Map(fallback.map((s) => [s.id, s]));
  return store.sessions.map((s) => {
    const existing = lookup.get(s.id);
    return existing ?? { id: s.id, title: s.title, updatedAt: s.updatedAt };
  });
}

/** StoreMessage[] → AppProps.messages 形态（v1.83 §B：仅保留 user/system，不带 streaming） */
function projectMessages(
  bySession: Record<SessionId, StoreMessage[]>,
): NonNullable<AppProps['messagesBySession']> {
  const out: Record<string, NonNullable<AppProps['messagesBySession']>[string]> = {};
  for (const [sid, list] of Object.entries(bySession)) {
    out[sid] = list.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      timestamp: m.timestamp,
      // P2 steer：保留插话归属，渲染时据此排到对应 run 气泡之前
      ...(m.steerRunId !== undefined ? { steerRunId: m.steerRunId } : {}),
      // §M4-18-a：图片 / 文本附件（气泡回显）
      ...(m.attachments !== undefined ? { attachments: m.attachments } : {}),
    }));
  }
  return out;
}

/** RunRecord[] → AppProps.runsBySession 形态（结构等价） */
function projectRuns(
  bySession: Record<SessionId, import('./session-store.ts').RunRecord[]>,
): NonNullable<AppProps['runsBySession']> {
  const out: Record<string, NonNullable<AppProps['runsBySession']>[string]> = {};
  for (const [sid, list] of Object.entries(bySession)) {
    out[sid] = list.map((r) => ({
      runId: r.runId,
      status: r.status,
      streaming: r.streaming,
      text: r.text,
      reasoning: r.reasoning,
      // ?? []：兼容 HMR / 旧 store 里没有 turns 字段的 run（避免整段气泡渲染崩溃）
      turns: (r.turns ?? []).map((t) => ({
        index: t.index,
        reasoning: t.reasoning,
        toolCallIds: t.toolCallIds,
      })),
      startedAt: r.startedAt,
      ...(r.finishedAt !== undefined ? { finishedAt: r.finishedAt } : {}),
      ...(r.errorMessage !== undefined ? { errorMessage: r.errorMessage } : {}),
      // §Run-process：思考字数摘要 + 明细是否已懒加载 + 是否来自历史
      ...(r.reasoningChars !== undefined ? { reasoningChars: r.reasoningChars } : {}),
      ...(r.processLoaded !== undefined ? { processLoaded: r.processLoaded } : {}),
      ...(r.processLoading !== undefined ? { processLoading: r.processLoading } : {}),
      ...(r.fromHistory !== undefined ? { fromHistory: r.fromHistory } : {}),
      toolCalls: r.toolCalls.map((t) => ({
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
      })),
    }));
  }
  return out;
}

/** StoreDashboard → AppProps.dashboard（直接字段映射） */
function projectDashboard(
  store: StoreDashboard,
  fallback: AppProps['dashboard'],
): AppProps['dashboard'] {
  // §Dashboard-cost-fix：6 个字段全部从 store 投影 —— 之前 4 个 cost 字段保留 fallback 是错的
  //   （reducer 永远不更新它们 → fallback=0 → 永远是 $0）。
  //   启动前一帧 store 仍为 0 → 用 fallback 兜底；store 进入正常累加后 store 优先。
  //   约定：store 字段非 0 → 优先；store 字段为 0 → 回退 fallback（兼容 store 启动前态）。
  // §C-rightpane-session-agg：sessionDashboard 字段保留 fallback（caller 已注入），
  //   旧 store（sessionStore 内嵌的 dashboard 字段）不参与 sessionDashboard 投影
  //   —— sessionDashboard 由 SessionDashboardStore 走专门 IPC 注入，不经此函数。
  return {
    contextUsageRatio:
      store.contextUsageRatio > 0 ? store.contextUsageRatio : fallback.contextUsageRatio,
    cachedRatio: store.cachedRatio > 0 ? store.cachedRatio : fallback.cachedRatio,
    promptCost: store.promptCost > 0 ? store.promptCost : fallback.promptCost,
    completionCost: store.completionCost > 0 ? store.completionCost : fallback.completionCost,
    cachedCost: store.cachedCost > 0 ? store.cachedCost : fallback.cachedCost,
    totalCost: store.totalCost > 0 ? store.totalCost : fallback.totalCost,
    ...(fallback.sessionDashboard ? { sessionDashboard: fallback.sessionDashboard } : {}),
  };
}
