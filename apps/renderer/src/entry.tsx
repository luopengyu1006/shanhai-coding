// SPEC §3.1 / §14.1：renderer 入口。
// 装配顺序：createRoot → 喂 <App> 全量 props → React 渲染。
//
// 本文件目前为 SPEC 外补全（M1-27 / M5-23 后续卡预定）：
//   * AppProps 中 ~30 个可选回调均接 noop / console.log，便于 UI 可见；
//   * 不接 IPC：仅在 renderer dev 环境能跑通完整页面；
//     真 IPC 桥接（renderer→main `invoke` / main→renderer `subscribe`）留
//     单独一轮——需改 packages/desktop/src/main/main.ts 的 ipcInvoke /
//     ipcSubscribe 绑定并加 webContents.send('shanhai.event', env) 推送。
//
// 路径别名 `@shanhai/contracts` 走 pnpm workspace 软链（apps/renderer/node_modules
// 已 symlink 到 packages/contracts），无 vite alias 必要。

import { createRoot } from 'react-dom/client';
import { App, type AppProps, type YoloRiskItem } from './main.tsx';
import { AppProvider } from './hooks/index.ts';
import { createWindowBridge } from './ipc/bridge.ts';
import { DensityBridge } from './lib/density-bridge.tsx';
import { PreviewHost } from './previews/PreviewHost.tsx';
import { StoreProvider } from './store/use-session-store.tsx';
import { TaskStoreProvider } from './store/use-task-store.tsx';
import { McpStoreProvider } from './store/use-mcp-store.tsx';
import { PermissionStoreProvider } from './store/use-permission-store.tsx';
import { HistoryStoreProvider } from './store/use-history-store.tsx';
import { SkillsStoreProvider } from './store/use-skills-store.tsx';
import { DashboardV2StoreProvider } from './store/use-dashboard-v2-store.tsx';
import { TraceStoreProvider } from './store/use-trace-store.tsx';
import './styles.css';

// SPEC §14.1：seed 三个会话，便于左栏可见。
const SEED_SESSIONS = [
  { id: 'sess-001', title: '初始化 shanhai-coding 仓库', updatedAt: '2026-10-12T10:30:00.000Z' },
  { id: 'sess-002', title: '实现语义索引器持久化', updatedAt: '2026-10-11T22:30:00.000Z' },
  { id: 'sess-003', title: '权限规则管理 UI 端到端', updatedAt: '2026-10-11T22:50:00.000Z' },
];

// SPEC §14.2：种子聊天记录，覆盖 user / assistant / tool 三角色。
const SEED_MESSAGES: AppProps['messages'] = [
  {
    id: 'm-1',
    role: 'system',
    text: '山海编码 · shanhai-coding 已就绪（seed 数据；真 IPC 未接）',
    timestamp: '2026-10-12T10:30:01.000Z',
  },
  {
    id: 'm-2',
    role: 'user',
    text: '帮我分析下当前项目的启动状态',
    timestamp: '2026-10-12T10:30:05.000Z',
  },
  {
    id: 'm-3',
    role: 'assistant',
    text: '当前 shanhai-coding 后端 14 包 pnpm verify 全绿；桌面壳可起；renderer Vite 骨架刚补完。',
    timestamp: '2026-10-12T10:30:08.000Z',
  },
  {
    id: 'm-4',
    role: 'tool',
    text: 'pnpm verify → vitest 146 files / 2111 passed',
    timestamp: '2026-10-12T10:30:10.000Z',
  },
];

// SPEC §9 / §14.2：seed 两个工具卡，便于右侧 Tool 列表可见。
const SEED_TOOLS: AppProps['tools'] = [
  {
    name: 'read_file',
    argsSummary: '{ path: "package.json" }',
    status: 'succeeded',
    durationMs: 32,
    resultPreview: '{ "name": "shanhai-coding", ... }',
    isError: false,
  },
  {
    name: 'shell',
    argsSummary: '{ command: "pnpm verify" }',
    status: 'succeeded',
    durationMs: 41207,
    resultPreview: 'biome 0 / typecheck 0 / vitest 2111 ✓',
    isError: false,
  },
];

const SEED_TASKS: NonNullable<AppProps['tasks']> = [
  {
    id: 'task-1',
    name: '每日 02:00 全量索引重建',
    kind: 'cron',
    cron: '0 2 * * *',
    timezone: 'Asia/Shanghai',
    enabled: true,
    lastRunAt: '2026-10-12T02:00:11.482Z',
    nextRunAt: '2026-10-13T02:00:00.000Z',
    createdAt: '2026-10-01T00:00:00.000Z',
  },
  {
    id: 'task-2',
    name: '每周一 09:00 周报',
    kind: 'cron',
    cron: '0 9 * * 1',
    timezone: 'Asia/Shanghai',
    enabled: false,
    lastRunAt: '2026-10-07T09:00:08.117Z',
    nextRunAt: null,
    createdAt: '2026-09-15T00:00:00.000Z',
  },
];

const SEED_PERMISSION_RULES: NonNullable<AppProps['permissionRules']> = [
  {
    id: 'rule-1',
    scope: 'project',
    effect: 'allow',
    toolName: 'read_file',
    pathGlobs: ['packages/**'],
    hitCount: 17,
    createdAt: '2026-10-10T11:00:00.000Z',
    note: '项目内白名单读',
  },
  {
    id: 'rule-2',
    scope: 'session',
    effect: 'allow',
    toolName: 'shell',
    pathGlobs: [],
    hitCount: 3,
    createdAt: '2026-10-11T20:30:00.000Z',
    note: '本次会话允许 pnpm 脚本',
  },
];

const SEED_HISTORY: NonNullable<AppProps['historySessions']> = [
  {
    id: 'sess-001',
    title: '初始化 shanhai-coding 仓库',
    projectKey: 'd:/Agent/deerflow-local-code/codeL',
    status: 'idle',
    tags: ['bootstrap', 'm0'],
    parentSessionId: null,
    createdAt: '2026-09-23T08:00:00.000Z',
    updatedAt: '2026-10-12T10:30:00.000Z',
    lastEventSeq: 142,
  },
  {
    id: 'sess-002',
    title: '实现语义索引器持久化',
    projectKey: 'd:/Agent/deerflow-local-code/codeL',
    status: 'idle',
    tags: ['m3-04', 'retrieval'],
    parentSessionId: null,
    createdAt: '2026-10-11T18:00:00.000Z',
    updatedAt: '2026-10-11T22:30:00.000Z',
    lastEventSeq: 87,
  },
  {
    id: 'sess-old',
    title: '2026-09 旧会话存档',
    projectKey: 'd:/Agent/deerflow-local-code/codeL',
    status: 'archived',
    tags: [],
    parentSessionId: null,
    createdAt: '2026-09-15T08:00:00.000Z',
    updatedAt: '2026-09-29T10:00:00.000Z',
    lastEventSeq: 312,
  },
];

const SEED_SKILLS: NonNullable<AppProps['skillsCatalog']> = [
  {
    name: 'commit-message',
    displayName: 'Commit Message',
    description: '按 conventional commit 规范生成提交信息',
    origin: 'builtin',
    triggers: ['/commit', '/cm'],
    whenNotToUse: '非 git 仓库或无需格式化提交信息时',
    activated: true,
    source: 'builtin://commit-message',
  },
  {
    name: 'review-pr',
    displayName: 'PR Review',
    description: '对当前分支与 base 的 diff 做行级 review',
    origin: 'builtin',
    triggers: ['/review', '/review-pr'],
    whenNotToUse: '空 diff 或非 review 任务',
    activated: false,
    source: 'builtin://review-pr',
  },
  {
    name: 'test-gen',
    displayName: 'Test Generator',
    description: '为指定文件生成 vitest 用例骨架',
    origin: 'user',
    triggers: ['/test', '/gen-test'],
    whenNotToUse: '已存在等价测试时',
    activated: false,
    source: 'user://test-gen',
  },
];

const SEED_DASHBOARD_V2: NonNullable<AppProps['dashboardV2']> = {
  scope: 'today',
  byRole: [
    {
      role: 'planner',
      totalCostUsd: 0.42,
      totalPromptTokens: 182000,
      totalCompletionTokens: 32000,
      totalCachedTokens: 110000,
      callCount: 12,
    },
    {
      role: 'executor',
      totalCostUsd: 1.07,
      totalPromptTokens: 420000,
      totalCompletionTokens: 86000,
      totalCachedTokens: 230000,
      callCount: 28,
    },
  ],
  byModel: [
    {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      totalCostUsd: 1.49,
      totalPromptTokens: 602000,
      totalCompletionTokens: 118000,
      totalCachedTokens: 340000,
      callCount: 40,
    },
  ],
  cacheHitSeries: [
    { date: '2026-10-12', totalPromptTokens: 602000, totalCachedTokens: 340000, hitRatio: 0.565 },
  ],
  budgetStatus: {
    allowed: true,
    scope: null,
    usedCostUsd: 1.49,
    capCostUsd: 10,
    remainingUsd: 8.51,
    reason: 'within budget',
    dailyUsedCostUsd: 1.49,
    dailyCapCostUsd: 10,
    monthlyUsedCostUsd: 18.7,
    monthlyCapCostUsd: 200,
    asOfIsoTimestamp: '2026-10-12T10:30:00.000Z',
  },
  busy: false,
  error: null,
};

const SEED_TRACE: NonNullable<AppProps['traceSpans']> = [
  {
    id: 'span-1',
    parentId: null,
    traceId: 'trace-001',
    name: 'bootstrapRuntime',
    kind: 'internal',
    startedAt: '2026-10-12T10:30:00.000Z',
    durationMs: 2418,
    status: 'ok',
    sessionId: 'sess-001',
    runId: 'run-001',
  },
  {
    id: 'span-2',
    parentId: 'span-1',
    traceId: 'trace-001',
    name: 'orchestrator.run',
    kind: 'internal',
    startedAt: '2026-10-12T10:30:02.500Z',
    durationMs: 5617,
    status: 'ok',
    sessionId: 'sess-001',
    runId: 'run-001',
  },
];

const SEED_YOLO_RISKS: readonly YoloRiskItem[] = [
  { key: 'rm-rf', label: '执行 rm -rf / 路径外删除', checked: false },
  { key: 'network', label: '向非白名单外网发起请求', checked: false },
  { key: 'env-write', label: '写入 ~/.bashrc / 环境变量', checked: false },
];

const SEED_PROPS: AppProps = {
  sessions: SEED_SESSIONS,
  activeSessionId: 'sess-001',
  busy: false,
  yolo: {
    visible: false,
    workspaceRoot: null,
    expiresAt: null,
    understoodRisks: SEED_YOLO_RISKS,
  },
  uncommittedSnapshot: null,
  dashboard: {
    contextUsageRatio: 0.42,
    cachedRatio: 0.56,
    promptCost: 0.83,
    completionCost: 0.66,
    cachedCost: 0.0,
    totalCost: 1.49,
  },
  messages: SEED_MESSAGES,
  tools: SEED_TOOLS,
  pendingPermission: null,
  tasks: SEED_TASKS,
  selectedTaskId: null,
  taskHistory: [],
  taskBusy: false,
  taskError: null,
  taskWizardVisible: false,
  permissionRules: SEED_PERMISSION_RULES,
  permissionRulesScope: 'all',
  permissionRulesBusy: false,
  permissionRulesError: null,
  historySessions: SEED_HISTORY,
  historySelectedId: null,
  historySearchQuery: '',
  historyCaseInsensitive: false,
  historySearchResult: null,
  historySearching: false,
  historyShowArchived: false,
  historyBusy: false,
  historyError: null,
  skillsCatalog: SEED_SKILLS,
  skillsOriginFilter: 'all',
  skillsTotalCount: SEED_SKILLS.length,
  skillsActivatedCount: SEED_SKILLS.filter((s) => s.activated).length,
  skillsBusy: false,
  skillsError: null,
  dashboardV2: SEED_DASHBOARD_V2,
  traceRunId: 'sess-001',
  traceSpans: SEED_TRACE,
  traceDetail: { span: null },
  traceSelectedSpanId: null,
  traceBusy: false,
  traceError: null,

  // 回调全部 noop：真 IPC 桥未接通，下一轮再接 main→renderer 推送。
  onSend: (text) => console.warn('[shanhai:seed] onSend 收到（未接通 IPC）:', text),
  onInterrupt: () => console.warn('[shanhai:seed] onInterrupt 收到（未接通 IPC）'),
  onDecidePermission: (decision) => console.warn('[shanhai:seed] onDecidePermission:', decision),
  onSelectSession: (id) => console.warn('[shanhai:seed] onSelectSession:', id),
  onCreateSession: () => console.warn('[shanhai:seed] onCreateSession'),
  onSelectTask: (id) => console.warn('[shanhai:seed] onSelectTask:', id),
  onOpenTaskWizard: () => console.warn('[shanhai:seed] onOpenTaskWizard'),
  onCloseTaskWizard: () => console.warn('[shanhai:seed] onCloseTaskWizard'),
  onCreateTask: (input) => console.warn('[shanhai:seed] onCreateTask:', input),
  onPauseTask: (id) => console.warn('[shanhai:seed] onPauseTask:', id),
  onResumeTask: (id) => console.warn('[shanhai:seed] onResumeTask:', id),
  onCancelTask: (id) => console.warn('[shanhai:seed] onCancelTask:', id),
  onTriggerTask: (id) => console.warn('[shanhai:seed] onTriggerTask:', id),
  onFilterPermissionRules: (next) => console.warn('[shanhai:seed] onFilterPermissionRules:', next),
  onRemovePermissionRule: (id) => console.warn('[shanhai:seed] onRemovePermissionRule:', id),
  onToggleHistoryShowArchived: () => console.warn('[shanhai:seed] onToggleHistoryShowArchived'),
  onRefreshHistory: () => console.warn('[shanhai:seed] onRefreshHistory'),
  onSelectHistorySession: (id) => console.warn('[shanhai:seed] onSelectHistorySession:', id),
  onExportHistorySession: (id) => console.warn('[shanhai:seed] onExportHistorySession:', id),
  onArchiveToggleHistorySession: (id, archived) =>
    console.warn('[shanhai:seed] onArchiveToggleHistorySession:', id, archived),
  onSetHistorySessionTags: (id, tags) =>
    console.warn('[shanhai:seed] onSetHistorySessionTags:', id, tags),
  onSearchHistoryQuery: (value) => console.warn('[shanhai:seed] onSearchHistoryQuery:', value),
  onToggleHistoryCaseInsensitive: () =>
    console.warn('[shanhai:seed] onToggleHistoryCaseInsensitive'),
  onSubmitHistorySearch: () => console.warn('[shanhai:seed] onSubmitHistorySearch'),
  onClearHistorySearch: () => console.warn('[shanhai:seed] onClearHistorySearch'),
  onChangeSkillsOriginFilter: (next) =>
    console.warn('[shanhai:seed] onChangeSkillsOriginFilter:', next),
  onActivateSkill: (name) => console.warn('[shanhai:seed] onActivateSkill:', name),
  onDeactivateSkill: (name) => console.warn('[shanhai:seed] onDeactivateSkill:', name),
  onRefreshDashboardV2: () => console.warn('[shanhai:seed] onRefreshDashboardV2'),
  onChangeDashboardV2Scope: (scope) =>
    console.warn('[shanhai:seed] onChangeDashboardV2Scope:', scope),
  onTraceRunIdChange: (value) => console.warn('[shanhai:seed] onTraceRunIdChange:', value),
  onRefreshTrace: () => console.warn('[shanhai:seed] onRefreshTrace'),
  onSelectTraceSpan: (id) => console.warn('[shanhai:seed] onSelectTraceSpan:', id),
  onCloseTraceDetail: () => console.warn('[shanhai:seed] onCloseTraceDetail'),
  onKeepUncommitted: () => console.warn('[shanhai:seed] onKeepUncommitted'),
  onRollbackUncommitted: () => console.warn('[shanhai:seed] onRollbackUncommitted'),
  onDisableYolo: () => console.warn('[shanhai:seed] onDisableYolo'),
  onConfirmYolo: () => console.warn('[shanhai:seed] onConfirmYolo'),
  onToggleYoloRisk: (key, next) => console.warn('[shanhai:seed] onToggleYoloRisk:', key, next),
};

const container = document.getElementById('root');
if (!container) {
  throw new Error('shanhai renderer: #root not found in index.html');
}

// 阶段 A.10：dev 模式下 ?preview=<Name> 路由到 PreviewHost
const isPreview = import.meta.env.DEV && new URLSearchParams(window.location.search).has('preview');

// §C.3：取 window.shanhai bridge（preload 注入）。dev / 没接 preload 时返 null；
//   StoreProvider 在 api=null 时仍构造 store 但不发订阅（保持 main.test.tsx 兼容）。
const api = createWindowBridge();

const root = isPreview ? (
  <PreviewHost />
) : (
  <AppProvider seed={SEED_PROPS}>
      <StoreProvider api={api}>
        <TaskStoreProvider>
          <McpStoreProvider>
            <PermissionStoreProvider>
              <HistoryStoreProvider>
                <SkillsStoreProvider>
                  <DashboardV2StoreProvider>
                    <TraceStoreProvider>
                      <DensityBridge>
                        <App {...SEED_PROPS} />
                      </DensityBridge>
                    </TraceStoreProvider>
                  </DashboardV2StoreProvider>
                </SkillsStoreProvider>
              </HistoryStoreProvider>
            </PermissionStoreProvider>
          </McpStoreProvider>
        </TaskStoreProvider>
      </StoreProvider>
    </AppProvider>
);

createRoot(container).render(root);
