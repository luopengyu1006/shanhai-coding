// SPEC §3.1 / §14.1：renderer 入口。
// 装配顺序：createRoot → Store 树（拿到 api）→ DensityBridge → AppPropsBootstrap → <App> 渲染。
//
// v1.83+ 改动：
//   * EMPTY_PROPS 提供基线结构（sessions / 任务 / skills / 等都为空数组）
//   * 真正的 IPC 桥接由 <AppPropsBootstrap> 完成：
//     - 在 StoreProvider 内拿 api，构造 onSend/onCreateSession/onInterrupt 真实回调
//     - 监听 SessionStore，投影 messages / tools / busy / dashboard 到 AppProps
//   * 不再依赖 SEED_* 假数据；空态走「山海烛龙 · 待命」大舞台

import { createRoot } from 'react-dom/client';
import { AppPropsBootstrap } from './AppPropsBootstrap.tsx';
import { AppProvider } from './hooks/index.ts';
import { createWindowBridge } from './ipc/bridge.ts';
import { DensityBridge } from './lib/density-bridge.tsx';
import type { AppProps } from './main.tsx';
import { PreviewHost } from './previews/PreviewHost.tsx';
import { DashboardV2StoreProvider } from './store/use-dashboard-v2-store.tsx';
import { McpStoreProvider } from './store/use-mcp-store.tsx';
import { PermissionStoreProvider } from './store/use-permission-store.tsx';
import { StoreProvider } from './store/use-session-store.tsx';
import { SkillsStoreProvider } from './store/use-skills-store.tsx';
import { TaskStoreProvider } from './store/use-task-store.tsx';
import { TraceStoreProvider } from './store/use-trace-store.tsx';
import { SessionDashboardStoreProvider } from './store/use-session-dashboard-store.tsx';
import './styles.css';

/**
 * v1.83+ 基线 props：所有数据走 store 投影；EMPTY_PROPS 只保留静态结构与 noop 兜底。
 *
 * 这里不再写 SEED_* —— 主进程 IPC 未接通时所有面板自然进入「空态」。
 * 主进程 IPC 接通后，<AppPropsBootstrap> 会把 store 里的真实消息 / busy 投影进 AppProps。
 */
const EMPTY_PROPS: AppProps = {
  sessions: [],
  activeSessionId: null,
  busy: false,
  yolo: {
    visible: false,
    workspaceRoot: null,
    expiresAt: null,
    understoodRisks: [],
  },
  uncommittedSnapshot: null,
  dashboard: {
    contextUsageRatio: 0,
    cachedRatio: 0,
    promptCost: 0,
    completionCost: 0,
    cachedCost: 0,
    totalCost: 0,
    // §C-rightpane-session-agg：右栏「本会话」视图默认空态（store 未挂时）
    sessionDashboard: {
      contextUsedTokens: 0,
      contextWindowTokens: 120_000,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      cacheHitRatio: null,
      // §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度（没数据 → null）
      lastPromptTokens: null,
      status: 'idle',
      lastUpdatedAt: null,
    },
  },
  messages: [],
  tools: [],
  pendingPermission: null,

  // 兜底 noop：被 AppPropsBootstrap 内真实 IPC 回调替换。
  onSend: () => undefined,
  onInterrupt: () => undefined,
  onDecidePermission: () => undefined,
  onSelectSession: () => undefined,
  onCreateSession: () => undefined,
  onSelectTask: () => undefined,
  onOpenTaskWizard: () => undefined,
  onCloseTaskWizard: () => undefined,
  onCreateTask: () => undefined,
  onPauseTask: () => undefined,
  onResumeTask: () => undefined,
  onCancelTask: () => undefined,
  onTriggerTask: () => undefined,
  onFilterPermissionRules: () => undefined,
  onRemovePermissionRule: () => undefined,
  onChangeSkillsOriginFilter: () => undefined,
  onActivateSkill: () => undefined,
  onDeactivateSkill: () => undefined,
  onRefreshDashboardV2: () => undefined,
  onChangeDashboardV2Scope: () => undefined,
  onTraceRunIdChange: () => undefined,
  onRefreshTrace: () => undefined,
  onSelectTraceSpan: () => undefined,
  onCloseTraceDetail: () => undefined,
  onKeepUncommitted: () => undefined,
  onRollbackUncommitted: () => undefined,
  onDisableYolo: () => undefined,
  onConfirmYolo: () => undefined,
  onToggleYoloRisk: () => undefined,
};

const container = document.getElementById('root');
if (!container) {
  throw new Error('shanhai renderer: #root not found in index.html');
}

const isPreview = import.meta.env.DEV && new URLSearchParams(window.location.search).has('preview');
const api = createWindowBridge();

const root = isPreview ? (
  <PreviewHost />
) : (
  <AppProvider seed={EMPTY_PROPS}>
    <StoreProvider api={api}>
      <TaskStoreProvider>
        <McpStoreProvider>
          <PermissionStoreProvider>
            <SkillsStoreProvider>
              <DashboardV2StoreProvider>
                <SessionDashboardStoreProvider>
                  <TraceStoreProvider>
                    <DensityBridge>
                      <AppPropsBootstrap api={api} emptyProps={EMPTY_PROPS} />
                    </DensityBridge>
                  </TraceStoreProvider>
                </SessionDashboardStoreProvider>
              </DashboardV2StoreProvider>
            </SkillsStoreProvider>
          </PermissionStoreProvider>
        </McpStoreProvider>
      </TaskStoreProvider>
    </StoreProvider>
  </AppProvider>
);

createRoot(container).render(root);

// v1.83+ 诊断：entry.tsx 加载 → console.log 一行（被 electron-main.cjs 转发到主进程 stdout）
// eslint-disable-next-line no-console
console.log(`[shanhai:entry] mounted api=${api ? 'ok' : 'null'} seed-empty=${EMPTY_PROPS.messages.length}`);

// v1.83+ 诊断：捕获未处理的异常 / Promise rejection，方便排查链路
if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => {
    // eslint-disable-next-line no-console
    console.error('[shanhai:window-error]', e.message, e.error?.stack ?? '');
  });
  window.addEventListener('unhandledrejection', (e) => {
    // eslint-disable-next-line no-console
    console.error('[shanhai:unhandled-rejection]', String(e.reason), e.reason?.stack ?? '');
  });
}
