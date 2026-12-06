/**
 * AppPropsBootstrap — 把 IPC actions 灌进 AppProps
 *
 * v1.83 之前：EMPTY_PROPS 里所有回调都是 `() => undefined`，点按没反应。
 * v1.83+：EMPTY_PROPS 提供基线结构，但调用真实 IPC 通道 + 写入 SessionStore。
 *
 * 这个组件：
 *   1) 在 StoreProvider 内部拿 IPC bridge，构造一组真实回调
 *   2) 把基线 EMPTY_PROPS 与真实回调合并
 *   3) 监听 SessionStore 的 messages / tools / activeSessionId / busy，投影回 AppProps
 *   4) 渲染 <App {...merged} />
 *
 * v1.83 §B 后续 PR：mount 时 useEffect 调 api.onEvent(...) 把 shanhai.event 信道
 *   的 envelope 喂给 store.dispatch({ type:'event', sessionId, event })。reducer 按
 *   event.kind 分发：text.delta / message.completed / tool.call.* / budget.update /
 *   run.started 等 → 写 store → React 重渲染。这条线路让 renderer 真正拿到
 *   orchestrator.push 的 AgentEvent，中栏即时显示 LLM token 流。
 *
 * §Dashboard-cost-fix：在 mount 时调 shanhai.usage.{byRole,byModel,cacheHitSeries,
 *   budgetStatus} 4 条 IPC channel，把结果喂进 DashboardV2Store，让右栏仪表盘 v2
 *   真正渲染（之前 EMPTY_PROPS 没给 dashboardV2 / onRefreshDashboardV2，整个仪表盘
 *   v2 卡片都不显示）。
 *
 * 注意：本组件必须在 <StoreProvider> 内部挂载，hook 才能拿到 store。
 */
import type {
  AgentEvent,
  RunId,
  SkillsCatalogResult,
  TurnCheckpointView,
  WorkspaceListResult,
} from '@shanhai/contracts';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { PermissionMode, PermissionScope } from './app/permission-rules.tsx';
import {
  ruleDraftToRule,
  type ScheduleCreateDraft,
  type ScheduleRunView,
  type ScheduleTaskView,
} from './app/schedule-panel.tsx';
import type { SkillsOriginFilter } from './app/skills-catalog.tsx';
import { useShanhaiActions } from './hooks/useShanhaiActions.ts';
import type { ShanhaiApi } from './ipc/bridge.ts';
import { decideRightPaneLive, RIGHT_PANE_DASHBOARD_INTERVAL_MS } from './lib/right-pane-live.ts';
import { App, type AppProps } from './main.tsx';
import { createPermissionActions } from './store/permission-actions.ts';
import { createPermissionModeActions } from './store/permission-mode-actions.ts';
import type { SessionResultBadge } from './store/session-store.ts';
import { orderSessionsForSidebar, selectRunningSessionIds } from './store/session-store.ts';
import { projectPendingPermission } from './store/store-to-props.ts';
import { computeSyntheticBudget, syntheticBudgetRunIdFallback } from './store/synthetic-budget.ts';
import {
  useDashboardV2Dispatch,
  useDashboardV2StoreHandle,
} from './store/use-dashboard-v2-store.tsx';
import { usePermissionDispatch, usePermissionStoreHandle } from './store/use-permission-store.tsx';
import {
  useSessionDashboardDispatch,
  useSessionDashboardStoreHandle,
} from './store/use-session-dashboard-store.tsx';
import { useSessionStoreHandle } from './store/use-session-store.tsx';
import { useSkillsDispatch, useSkillsStoreHandle } from './store/use-skills-store.tsx';

export interface AppPropsBootstrapProps {
  api: ShanhaiApi | null;
  emptyProps: AppProps;
}

/**
 * §10.6 v2：定时任务域注入 AppProps 的字段集合。
 *   固定全部提供（回调在 api 缺位时内部 no-op），避开 Partial<AppProps> 展开时
 *   的 `T | undefined` 与 exactOptionalPropertyTypes 冲突。
 */
type SchedulePropsBundle = {
  scheduleTasks: ScheduleTaskView[];
  scheduleHistory: ScheduleRunView[];
  scheduleSelectedId: string | null;
  scheduleBusy: boolean;
  scheduleError: string | null;
  scheduleFormVisible: boolean;
  scheduleWorkspaceRoot?: string;
  onSelectSchedule(id: string): void;
  onOpenScheduleForm(): void;
  onCloseScheduleForm(): void;
  onCreateSchedule(draft: ScheduleCreateDraft): void;
  onTriggerSchedule(id: string): void;
  onPauseSchedule(id: string): void;
  onResumeSchedule(id: string): void;
  onDeleteSchedule(id: string): void;
};

/**
 * 基线 props（结构 + 空态数据）；运行时会被 store 投影覆盖 messages / busy / 等。
 */
export function AppPropsBootstrap({ api, emptyProps }: AppPropsBootstrapProps): ReactNode {
  const store = useSessionStoreHandle();
  const dashboardV2Store = useDashboardV2StoreHandle();
  const dashboardV2Dispatch = useDashboardV2Dispatch();
  // §C-rightpane-session-agg：右栏「本会话」视图 store + dispatch
  const sessionDashboardStore = useSessionDashboardStoreHandle();
  const sessionDashboardDispatch = useSessionDashboardDispatch();
  // DeepSeek Harness 式 Skills：目录拉取 + 激活 / 反激活（shanhai.skills.* 3 通道）
  const skillsStore = useSkillsStoreHandle();
  const skillsDispatch = useSkillsDispatch();
  // §Option C：permission 域数据写 store，动作在本装配层 invoke IPC。
  const permissionStore = usePermissionStoreHandle();
  const permissionDispatch = usePermissionDispatch();
  // §19 M5+ / v1.92+ Models-rescue：当前 chat 头部 ModelSwitcher 选中的 modelId。
  //   - 由 ZhCenterColumn → ModelSwitcher.onChanged 回调写入
  //   - 透传给 useShanhaiActions → ensureActiveSession 在 session.create 时把 modelId
  //     写入 SQLite sessions.active_model_id → 下一条 send 时 chat adapter 按 sid
  //     解析到该 provider，不再落 echo fallback。
  //   - 设计：useState 锁定引用稳定 → AppPropsBootstrap 每次 render 同一份 getter
  //     → 不会让 useShanhaiActions 内 useCallback 的 deps 抖动导致 InputBox 重建。
  const [currentModelId, setCurrentModelId] = useState<string | null>(null);
  // §Models-rescue：getter 包成 useCallback 包装的版本（依赖 currentModelId），
  //   每次 currentModelId 变化 getter 引用变；useShanhaiActions 内 ensureActiveSession
  //   的 useCallback deps 含 getCurrentModelId → ModelSwitcher 切完模型后下次
  //   onSend 自动拿到新 modelId。
  const getCurrentModelId = useCallback((): string | null => currentModelId, [currentModelId]);
  // 审批模式（strict / balanced / open）：store 是唯一事实源。
  //   action creator 负责「乐观更新 → IPC → 成功回填 / 失败回滚 + modeError」。
  const permissionModeActions = useMemo(
    () =>
      createPermissionModeActions({
        api,
        getMode: () => permissionStore?.getState().mode ?? 'balanced',
        dispatch: permissionDispatch,
        requestId: cryptoRid,
      }),
    [api, permissionStore, permissionDispatch],
  );
  useEffect(() => {
    void permissionModeActions.load();
  }, [permissionModeActions]);
  const onSetPermissionMode = useCallback(
    (mode: PermissionMode): void => {
      void permissionModeActions.set(mode);
    },
    [permissionModeActions],
  );
  // ─── 权限规则 / 审批历史（§19 M5-16 / ADR-0045）─────────────────────
  //   §Option C：数据写 permission store，面板只消费 props；
  //   IPC 动作集中在 store/permission-actions（可直接用 stub api 单测）。
  const permissionActions = useMemo(
    () =>
      createPermissionActions({
        api,
        dispatch: permissionDispatch,
        requestId: cryptoRid,
        getSessionContext: () => {
          const sessionState = store?.getState();
          const activeId = sessionState?.activeSessionId ?? null;
          if (activeId === null) return {};
          const workspaceRoot = sessionState?.sessions.find(
            (s) => s.id === activeId,
          )?.workspaceRoot;
          return {
            sessionId: activeId,
            ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          };
        },
      }),
    [api, permissionDispatch, store],
  );
  // mount 时拉一次；打开「设置 → 权限」时再刷新（审批沉淀的规则无需重启即可见）。
  useEffect(() => {
    void permissionActions.loadRules();
    void permissionActions.loadHistory();
  }, [permissionActions]);
  const onFilterPermissionRules = useCallback(
    (next: PermissionScope): void => {
      permissionDispatch({ type: 'setScope', scope: next });
    },
    [permissionDispatch],
  );
  const onRemovePermissionRule = useCallback(
    (id: string): void => {
      void permissionActions.removeRule(id);
    },
    [permissionActions],
  );
  const onSetPermissionRuleEnabled = useCallback(
    (id: string, enabled: boolean): void => {
      void permissionActions.setEnabled(id, enabled);
    },
    [permissionActions],
  );
  const onPreviewPermissionRules = useCallback(
    (input: { toolName: string; argsText: string }): void => {
      void permissionActions.preview(input);
    },
    [permissionActions],
  );
  // 主进程在 Guard 规则增删后推 permission.changed → 实时刷新规则 + 历史
  useEffect(() => permissionActions.subscribe(), [permissionActions]);
  // §Models-rescue：onModelChanged 回调（ZhCenterColumn → ModelSwitcher.onChanged 写入）
  //   useCallback([]) 锁定引用稳定 —— 父组件 render 时不会传新函数 → ModelSwitcher
  //   不会因 prop 抖动重渲染。
  const onModelChanged = useCallback((input: { modelId: string | null; model: unknown }): void => {
    void input.model;
    setCurrentModelId(input.modelId);
  }, []);
  // ─── 工作区（项目目录）绑定：每条会话一个目录 ─────────────────────────
  //   - 已登记项目列表来自主进程 workspaces.json（最近使用）
  //   - 有 activeSessionId → 绑定 / 改绑该会话（session.setWorkspace）
  //   - 尚未建会话（draft）→ 只记录「新会话默认目录」（workspace.open）
  //   - 多项目并行：改绑只影响当前会话，其它会话保持各自目录
  //
  //   getWorkspaceRoot 用 ref 读取最新值：useShanhaiActions 内部的 useCallback
  //   依赖稳定，避免 InputBox 因 deps 抖动重建。
  //
  // §工作区闸门（gating）：会话一旦激活就锁住顶栏切换器入口。
  //   - 切会话 / 删会话同步走 reducer 翻转 store.workspaceGate
  //   - pick / open 默认按 store.workspaceGate 短路 → 不发 IPC，也不写 store
  //   - 这里读到的 gate 既给顶栏用，也给 onPickWorkspace / onOpenWorkspace 拦截用
  // ※ store 在下方通过 useSyncExternalStore 拿到，这里先放占位。
  //   workspaceGate ref 在 store 拿到后回填；onPickWorkspace / onOpenWorkspace
  //   读 ref 取最新值（caller 通过 .current 同步访问，符合 React 文档建议）。
  const workspaceGateRef = useRef<'open' | 'locked'>('open');
  const gateBlockedWarnRef = useRef<'pick' | 'open' | null>(null);
  const draftRootRef = useRef<string | null>(null);
  const boundRootRef = useRef<string | null>(null);
  const getWorkspaceRoot = useCallback(
    (): string | null => draftRootRef.current ?? boundRootRef.current,
    [],
  );
  const actions = useShanhaiActions(api, { getCurrentModelId, getWorkspaceRoot });
  // ─── 一键回退：本会话回退点时间线 ─────────────────────────────────
  const [checkpoints, setCheckpoints] = useState<readonly TurnCheckpointView[]>([]);
  const [checkpointsLoading, setCheckpointsLoading] = useState(false);
  const [checkpointsError, setCheckpointsError] = useState<string | null>(null);
  // 多会话隔离：记录当前列表属于哪个会话，切换瞬间先清空，避免闪出别的会话的回退点
  const checkpointsSessionRef = useRef<string | null>(null);
  const loadCheckpoints = useCallback(
    async (sid: string | null): Promise<void> => {
      if (!sid) {
        checkpointsSessionRef.current = null;
        setCheckpoints([]);
        setCheckpointsError(null);
        return;
      }
      if (checkpointsSessionRef.current !== sid) {
        checkpointsSessionRef.current = sid;
        setCheckpoints([]);
        setCheckpointsError(null);
      }
      setCheckpointsLoading(true);
      try {
        const list = await actions.refreshCheckpoints(sid);
        if (store?.getState().activeSessionId === sid) {
          setCheckpoints(list);
          setCheckpointsError(null);
        }
      } catch (e) {
        setCheckpointsError((e as Error).message ?? String(e));
      } finally {
        setCheckpointsLoading(false);
      }
    },
    [actions.refreshCheckpoints, store],
  );

  const [draftRoot, setDraftRoot] = useState<string | null>(null);
  const [workspaceState, setWorkspaceState] = useState<WorkspaceListResult>({
    activeRoot: null,
    projects: [],
  });
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  // ─── 砚台左下快捷印：打开终端 / 资源管理器 ─────────────────────────
  //   错误在输入区就地提示 2.6s 后自动消失，不弹模态、不打断输入。
  const [workspaceLaunchError, setWorkspaceLaunchError] = useState<string | null>(null);
  const launchErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showLaunchError = useCallback((message: string): void => {
    setWorkspaceLaunchError(message);
    if (launchErrorTimerRef.current) clearTimeout(launchErrorTimerRef.current);
    launchErrorTimerRef.current = setTimeout(() => {
      launchErrorTimerRef.current = null;
      setWorkspaceLaunchError(null);
    }, 2600);
  }, []);
  useEffect(
    () => () => {
      if (launchErrorTimerRef.current) clearTimeout(launchErrorTimerRef.current);
    },
    [],
  );
  /**
   * root 由 QuickLaunch 传入（展示用值）；主进程仍会按 workspace 登记表复核，
   *   因此这里不做二次校验（避免两处规则漂移）。
   */
  const runWorkspaceLaunch = useCallback(
    (
      channel: 'shanhai.workspace.openTerminal' | 'shanhai.workspace.reveal',
      root: string,
    ): void => {
      if (!api) return;
      void (async () => {
        try {
          const env = await api.invoke(channel, { root }, cryptoRid());
          if (!env.ok) showLaunchError(env.error?.userMessage ?? '打开失败');
        } catch (e) {
          showLaunchError((e as Error).message ?? String(e));
        }
      })();
    },
    [api, showLaunchError],
  );
  const onOpenTerminal = useCallback(
    (root: string): void => runWorkspaceLaunch('shanhai.workspace.openTerminal', root),
    [runWorkspaceLaunch],
  );
  const onRevealWorkspace = useCallback(
    (root: string): void => runWorkspaceLaunch('shanhai.workspace.reveal', root),
    [runWorkspaceLaunch],
  );

  const loadWorkspace = useCallback(async (): Promise<void> => {
    if (!api) return;
    try {
      const env = await api.invoke('shanhai.workspace.list', {}, cryptoRid());
      if (!env.ok || !env.result) return;
      const next = env.result as WorkspaceListResult;
      setWorkspaceState(next);
      setDraftRoot((prev) => prev ?? next.activeRoot);
    } catch {
      // 主进程未接线（dev / 旧装配）→ 保持空态，切换器显示「未绑定项目」
    }
  }, [api]);
  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  /**
   * DeepSeek Harness 式 Skills：
   *   - mount 时拉 catalog（之前面板永远空、按钮 noop）
   *   - 激活 / 反激活走 IPC 并同步 store
   *   store 缺位（单测直渲 App）→ 全部短路，不发 IPC。
   */
  const refreshSkills = useCallback(async (): Promise<void> => {
    if (!api || !skillsStore) return;
    skillsDispatch({ type: 'setBusy', busy: true });
    try {
      const env = await api.invoke('shanhai.skills.catalog', {}, cryptoRid());
      if (!env.ok || !env.result) {
        skillsDispatch({
          type: 'setError',
          error: env.error?.userMessage ?? 'skills.catalog 失败',
        });
        return;
      }
      const result = env.result as SkillsCatalogResult;
      skillsDispatch({ type: 'catalog/set', skills: result.skills });
      skillsDispatch({ type: 'setError', error: null });
    } catch (e) {
      skillsDispatch({ type: 'setError', error: (e as Error).message });
    } finally {
      skillsDispatch({ type: 'setBusy', busy: false });
    }
  }, [api, skillsStore, skillsDispatch]);

  useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);

  const onActivateSkill = useCallback(
    (name: string): void => {
      if (!api || !skillsStore) return;
      void (async () => {
        skillsDispatch({ type: 'setBusy', busy: true });
        try {
          const env = await api.invoke('shanhai.skills.activate', { name }, cryptoRid());
          if (env.ok) {
            skillsDispatch({ type: 'setActivated', name, activated: true });
            skillsDispatch({ type: 'setError', error: null });
          } else {
            skillsDispatch({
              type: 'setError',
              error: env.error?.userMessage ?? `激活 skill 失败: ${name}`,
            });
          }
        } catch (e) {
          skillsDispatch({ type: 'setError', error: (e as Error).message });
        } finally {
          skillsDispatch({ type: 'setBusy', busy: false });
        }
      })();
    },
    [api, skillsStore, skillsDispatch],
  );

  const onDeactivateSkill = useCallback(
    (name: string): void => {
      if (!api || !skillsStore) return;
      void (async () => {
        skillsDispatch({ type: 'setBusy', busy: true });
        try {
          const env = await api.invoke('shanhai.skills.deactivate', { name }, cryptoRid());
          if (env.ok) {
            skillsDispatch({ type: 'setActivated', name, activated: false });
            skillsDispatch({ type: 'setError', error: null });
          } else {
            skillsDispatch({
              type: 'setError',
              error: env.error?.userMessage ?? `取消激活 skill 失败: ${name}`,
            });
          }
        } catch (e) {
          skillsDispatch({ type: 'setError', error: (e as Error).message });
        } finally {
          skillsDispatch({ type: 'setBusy', busy: false });
        }
      })();
    },
    [api, skillsStore, skillsDispatch],
  );

  /**
   * §19 M4-09 修复：禁用 skill —— 禁用后模型完全不可见 / 不可 load / 不可自动激活。
   */
  const onDisableSkill = useCallback(
    (name: string): void => {
      if (!api || !skillsStore) return;
      void (async () => {
        skillsDispatch({ type: 'setBusy', busy: true });
        try {
          const env = await api.invoke('shanhai.skills.disable', { name }, cryptoRid());
          if (env.ok) {
            skillsDispatch({ type: 'setDisabled', name, disabled: true });
            skillsDispatch({ type: 'setError', error: null });
          } else {
            skillsDispatch({
              type: 'setError',
              error: env.error?.userMessage ?? `禁用 skill 失败: ${name}`,
            });
          }
        } catch (e) {
          skillsDispatch({ type: 'setError', error: (e as Error).message });
        } finally {
          skillsDispatch({ type: 'setBusy', busy: false });
        }
      })();
    },
    [api, skillsStore, skillsDispatch],
  );

  /**
   * §19 M4-09 修复：解除禁用（恢复为「未激活」—— 需再点「激活」才能被模型使用）。
   */
  const onEnableSkill = useCallback(
    (name: string): void => {
      if (!api || !skillsStore) return;
      void (async () => {
        skillsDispatch({ type: 'setBusy', busy: true });
        try {
          const env = await api.invoke('shanhai.skills.enable', { name }, cryptoRid());
          if (env.ok) {
            skillsDispatch({ type: 'setDisabled', name, disabled: false });
            skillsDispatch({ type: 'setError', error: null });
          } else {
            skillsDispatch({
              type: 'setError',
              error: env.error?.userMessage ?? `启用 skill 失败: ${name}`,
            });
          }
        } catch (e) {
          skillsDispatch({ type: 'setError', error: (e as Error).message });
        } finally {
          skillsDispatch({ type: 'setBusy', busy: false });
        }
      })();
    },
    [api, skillsStore, skillsDispatch],
  );

  const onChangeSkillsOriginFilter = useCallback(
    (filter: SkillsOriginFilter): void => {
      skillsDispatch({ type: 'setOriginFilter', filter });
    },
    [skillsDispatch],
  );

  const onReloadSkills = useCallback((): void => {
    if (!api || !skillsStore) return;
    void (async () => {
      skillsDispatch({ type: 'setBusy', busy: true });
      try {
        const env = await api.invoke('shanhai.skills.reload', {}, cryptoRid());
        if (!env.ok || !env.result) {
          skillsDispatch({
            type: 'setError',
            error: env.error?.userMessage ?? 'skills.reload 失败',
          });
          return;
        }
        const result = env.result as SkillsCatalogResult;
        skillsDispatch({ type: 'catalog/set', skills: result.skills });
        skillsDispatch({ type: 'setError', error: null });
      } catch (e) {
        skillsDispatch({ type: 'setError', error: (e as Error).message });
      } finally {
        skillsDispatch({ type: 'setBusy', busy: false });
      }
    })();
  }, [api, skillsStore, skillsDispatch]);

  /**
   * 工作区入口闸门：locked 时仅 noop（不发 IPC、不写 store），
   *   顶栏触发器本身已 disabled、不会走到这里；同时控制台 warn 一次，便于排查。
   *   caller 用 'caller' 标记外部传参触发（理论上应用层已禁用）；内部 keep
   *   'locked' 标记作为兜底。
   */
  const workspaceGate = workspaceGateRef.current;
  const ensureGateOpen = useCallback(
    (action: 'pick' | 'open'): boolean => {
      if (workspaceGate === 'open') return true;
      gateBlockedWarnRef.current = action;
      // eslint-disable-next-line no-console
      console.warn(
        `[shanhai:workspace] ${action} 已被会话归属锁定（gate=${workspaceGate}）。新建会话后可切目录。`,
      );
      return false;
    },
    [workspaceGate],
  );

  /**
   * 把目录应用到「当前会话」；没有会话时只更新 draft 默认目录。
   *   locked 时整个函数短路（防御性：顶栏触发器已 disabled，正常不会进）。
   *   失败（目录不存在 / 磁盘根 / 会话运行中）写进 error，面板内直接可见。
   */
  const applyRoot = useCallback(
    async (root: string): Promise<void> => {
      if (!api) return;
      if (ensureGateOpen('open') === false) return;
      const sid = store?.getState().activeSessionId ?? null;
      setWorkspaceBusy(true);
      setWorkspaceError(null);
      try {
        if (!sid) {
          const env = await api.invoke('shanhai.workspace.open', { root }, cryptoRid());
          if (!env.ok || !env.result) {
            setWorkspaceError(workspaceErrorOf(env));
            return;
          }
          setWorkspaceState(env.result as WorkspaceListResult);
          setDraftRoot(root);
          return;
        }
        // locked 闸门 + activeSession 同在 → 防止「draft 后才建会话，结果走
        //   setWorkspace 改绑别人」的竞态：只要看到 activeSessionId 就守住 setWorkspace
        //   路径（applyRoot 顶部已 ensureGateOpen 双保险）
        const env = await api.invoke(
          'shanhai.session.setWorkspace',
          { sessionId: sid, root },
          cryptoRid(),
        );
        if (!env.ok || !env.result) {
          setWorkspaceError(workspaceErrorOf(env));
          return;
        }
        const applied = env.result as { workspaceRoot: string };
        store?.dispatch({
          type: 'updateSessionWorkspace',
          patch: { sessionId: sid, workspaceRoot: applied.workspaceRoot },
        });
        setDraftRoot(applied.workspaceRoot);
        // 新目录已登记进「最近使用项目」，刷新列表
        void loadWorkspace();
      } catch (e) {
        setWorkspaceError((e as Error).message);
      } finally {
        setWorkspaceBusy(false);
      }
    },
    [api, ensureGateOpen, store, loadWorkspace],
  );

  const onPickWorkspace = useCallback((): void => {
    if (!api) return;
    if (ensureGateOpen('pick') === false) return;
    void (async () => {
      setWorkspaceBusy(true);
      setWorkspaceError(null);
      try {
        const env = await api.invoke('shanhai.workspace.pick', {}, cryptoRid());
        if (!env.ok || !env.result) {
          setWorkspaceError(workspaceErrorOf(env));
          return;
        }
        const r = env.result as { cancelled?: boolean; state?: WorkspaceListResult };
        if (r.state) setWorkspaceState(r.state);
        if (r.cancelled === true) return;
        const picked = r.state?.activeRoot ?? null;
        if (picked) await applyRoot(picked);
      } catch (e) {
        setWorkspaceError((e as Error).message);
      } finally {
        setWorkspaceBusy(false);
      }
    })();
  }, [api, applyRoot, ensureGateOpen]);

  const onOpenWorkspace = useCallback(
    (root: string): void => {
      if (!api) return;
      if (ensureGateOpen('open') === false) return;
      void applyRoot(root);
    },
    [api, applyRoot, ensureGateOpen],
  );

  const onRemoveWorkspace = useCallback(
    (root: string): void => {
      if (!api) return;
      void (async () => {
        setWorkspaceBusy(true);
        setWorkspaceError(null);
        try {
          const env = await api.invoke('shanhai.workspace.remove', { root }, cryptoRid());
          if (!env.ok || !env.result) {
            setWorkspaceError(workspaceErrorOf(env));
            return;
          }
          setWorkspaceState(env.result as WorkspaceListResult);
          setDraftRoot((prev) => (prev === root ? null : prev));
        } catch (e) {
          setWorkspaceError((e as Error).message);
        } finally {
          setWorkspaceBusy(false);
        }
      })();
    },
    [api],
  );

  // ─── 人工审核决策 ────────────────────────────────────────────────────
  //   乐观清卡（用户立即看到反馈）；主进程随后推 permission.resolved 兜底。
  //   requestId 从 store 的 projected pendingPermission 取 —— 切 tab 后仍交给原 session。
  const onDecidePermission = useCallback(
    (
      decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global',
    ): void => {
      const pending = store?.getState().pendingPermission;
      if (!pending || !api) return;
      store?.dispatch({ type: 'pendingPermission/clear', sessionId: pending.sessionId });
      void api
        .invoke(
          'shanhai.permission.decide',
          { requestId: pending.requestId, decision, sessionId: pending.sessionId },
          cryptoRid(),
        )
        .then((env) => {
          if (!env.ok) {
            // 超时 / 已处理：卡片已经清了，不打扰用户；仅诊断日志
            // eslint-disable-next-line no-console
            console.warn('[permission] decide failed:', env.error);
          }
        });
    },
    [api, store],
  );

  // §Budget-synth-refactor：把合成逻辑提到 ./store/synthetic-budget.ts（纯函数），这里只剩：
  //   - dedupe ref（fingerprint 命中跳过 dispatch）
  //   - dispatch event 包装
  //
  // §Dedupe 设计：
  //   - Map<sessionId, fingerprint>
  //   - fingerprint 由 computeSyntheticBudget 计算（已含 char-bucket / ratio-bucket）
  //   - 同 fingerprint 直接 return，无 dispatch、无对象分配
  //   - 多触发点（run.completed / message.completed / active 会话变化 / msg 长度变化 /
  //     dashboardV2 data 落地）合流后只会 dispatch 真正变化的 budget
  //
  // §force 选项：
  //   - event 触发（run.completed / message.completed）通常想保证 dispatch
  //   - 但 fingerprint 比较贵的话用 force=false 一致更省心（reducer 有 1s throttle 兜底）
  // §C-rightpane-context-correct：run.completed 后要按 SQLite 真值重新 hydrate
  //   （与左侧会话加载走同一条路径）。loadSessionDashboard 在下方定义，
  //   事件订阅 effect 通过 ref 访问，避免声明顺序依赖。
  const loadSessionDashboardRef = useRef<
    ((sessionId: string, opts?: { force?: boolean }) => Promise<void>) | null
  >(null);

  const synthFingerprintRef = useRef<Map<string, string>>(new Map());
  const emitSyntheticBudgetUpdate = useCallback(
    (sessionId: string, runId: RunId, opts: { force?: boolean } = {}): boolean => {
      if (!store) return false;
      const state = store.getState();
      const sessionMsgs = state.messagesBySession[sessionId as never] ?? [];
      const sessionRuns = state.runsBySession[sessionId as never] ?? [];
      const series = dashboardV2Store?.getState().cacheHitSeries ?? [];
      const prev = synthFingerprintRef.current.get(sessionId) ?? null;
      const result = computeSyntheticBudget(
        {
          sessionId,
          messages: sessionMsgs,
          runs: sessionRuns,
          cacheHitSeries: series,
        },
        prev,
      );
      if (!result.changed && !opts.force) return false;
      synthFingerprintRef.current.set(sessionId, result.fingerprint);
      try {
        store.dispatch({
          type: 'event',
          sessionId: sessionId as never,
          event: { kind: 'budget.update', runId, report: result.report },
        });
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[shanhai:bootstrap] synthetic budget.update dispatch failed:', e);
      }
      return true;
    },
    [store, dashboardV2Store],
  );

  // v1.83+ 诊断：每个 mount 只 log 一次 bridge 状态。
  if (typeof window !== 'undefined') {
    const w = window as unknown as Record<string, unknown>;
    const flag = '__shanhai_bridge_logged__';
    if (!w[flag]) {
      w[flag] = true;
    }
  }

  // v1.83 §B + v1.96+ §human-input §cross-restart-recovery：
  //   历史：此 hook 原本把 IPC 事件 dispatch 进 SessionStore（store.dispatch
  //     {type:'event', ...}）。v1.96+ 起 SessionStore 唯一的 IPC 订阅权威已搬到
  //     StoreProvider（apps/renderer/src/store/use-session-store.tsx）—— 两个订阅
  //     同时 dispatch 会让 user_choice.recorded / run.started 等事件 reducer 跑 2 次，
  //     导致同一事件 push 多份 StoreMessage（如"我选了 pnpm"重复 3 次）。
  //   现在：本 hook 只挂"非 SessionStore"副作用（dashboard refresh / synthetic-budget
  //     / SessionDashboardStore 实时累加），不再 push SessionStore。
  //   - 真 LLM token 流 / user_choice.recorded 等仍由 StoreProvider 唯一一条路径进 SessionStore。
  //   - 每次 mount 只订阅一次（window flag 守）；unmount 清。
  // biome-ignore lint/correctness/useExhaustiveDependencies: flag 守"全局只订阅一次"语义,effect 不应在 deps 变化时重新执行
  useEffect(() => {
    if (!api) return undefined;
    const flag = '__shanhai_event_subscribed__';
    const w = window as unknown as Record<string, unknown>;
    if (w[flag]) return undefined;
    w[flag] = true;
    const off = api.onEvent((env) => {
      if (env?.channel !== 'shanhai.event') return;
      const ev = (env as { event?: AgentEvent }).event;
      if (!ev) return;
      try {
        // §E bugfix：去掉重复的 store.dispatch —— SessionStore 不再由此 hook 推进。
        //   唯一推进路径：StoreProvider (use-session-store.tsx) 的 api.onEvent 订阅。
        //   此 hook 仅跑 SessionStore 之外的副作用。
        // §Dashboard-v2-auto-refresh：事件流触发 schedule；
        //   schedule 闭包里再读 fetchDashboardV2 / scopeRef（在 effect 执行时已就绪）。
        //   - run.completed：usage 表新增一条记录 → 4 路聚合可能都变了
        //   - cost.cap.exceeded：全局费用上限状态变了 → budgetStatus 必须重拉
        //   - budget.update：长 LLM 任务期间每 ~2s 一次（reducer 端 1s 节流）；
        //     加它是为了让 context% / cache ratio 在任务中间可见（run.completed
        //     之前的窗口期有 partial data），由我们的 1.5s debounce 兜底，不会风暴。
        if (
          ev.kind === 'run.completed' ||
          ev.kind === 'cost.cap.exceeded' ||
          ev.kind === 'budget.update'
        ) {
          scheduleDashboardV2Refresh();
        }
        // 回退点：run 结束后 main 侧会异步 finalize（增量 post 树），
        //   延迟 1.2s 再拉一次，避免拿到尚未 finalize 的 pending 行。
        if (ev.kind === 'run.completed') {
          const sid = env.sessionId;
          window.setTimeout(() => {
            if (store?.getState().activeSessionId !== sid) return;
            void actions
              .refreshCheckpoints(sid)
              .then((list) => {
                if (store?.getState().activeSessionId === sid) setCheckpoints(list);
              })
              .catch(() => undefined);
          }, 1200);
        }
        // §Budget-synth：orchestrator 当前不 emit budget.update（BudgetGovernor 已写但未 wire），
        //   右栏上下文 % / 缓存命中 % 永远 0。这里合成 budget.update 让右栏实时刷新：
        //   - context%：从 session messages 估 token / 默认 120k 窗口
        //   - cacheHit%：从 DashboardV2 store 缓存命中率折线的最新一天
        //   触发条件：run.completed（run 完成，消息总数稳定）/ message.completed
        //   （assistant 文本追加完，token 估算更新）。
        //   reducer 端 1s 节流兜底防止 UI 抖动。
        if (ev.kind === 'run.completed' || ev.kind === 'message.completed') {
          const runId = (ev as { runId?: RunId }).runId ?? syntheticBudgetRunIdFallback();
          emitSyntheticBudgetUpdate(env.sessionId, runId);
        }
        // §C-rightpane-session-agg：run.completed → SessionDashboardStore 实时累加
        //   - 从 ev.usage 拿 prompt/completion/cached tokens + costUsd
        //   - 增量 dispatch（不重拉 SQLite，避免 IPC 风暴）
        //   - 与 1.5s debounce 的 fetchDashboardV2 refresh 并存：
        //     增量负责"即时"，debounce refresh 负责"全局面板"
        // §C-rightpane-context-correct：ev.usage.promptTokens 是「本 run 内所有 LLM 轮次
        //   之和」（orchestrator 跨轮累加），不是「最近一次 LLM 调用的 prompt 长度」。
        //   用它覆盖 lastPromptTokens 会与点击左侧会话后读取的值（usage_record 最后一条
        //   的 prompt_tokens）不一致 —— 多轮工具调用时实时值明显偏大。
        //   因此这里不再用事件值覆盖 lastPromptTokens，改为 run 结束后强制重新 hydrate，
        //   与「点击会话加载」共用同一条 SQLite 真值路径（同时刷新 windowTokens）。
        if (ev.kind === 'run.completed') {
          const u = (
            ev as {
              usage?: {
                promptTokens?: number;
                completionTokens?: number;
                cachedTokens?: number;
                costUsd?: number;
                providerId?: string;
                modelId?: string;
              };
            }
          ).usage;
          if (u) {
            sessionDashboardDispatch({
              type: 'update',
              delta: {
                sessionId: env.sessionId as never,
                promptTokens: u.promptTokens ?? 0,
                completionTokens: u.completionTokens ?? 0,
                cachedTokens: u.cachedTokens ?? 0,
                costUsd: u.costUsd ?? 0,
                ...(u.providerId && u.modelId
                  ? { providerId: u.providerId, modelId: u.modelId }
                  : {}),
              },
            });
          }
          // run 已结束，本条 run 的 usage_record 已落库 → 重拉真值，
          //   保证右栏上下文值与点击左侧会话加载后完全一致。
          void loadSessionDashboardRef.current?.(env.sessionId, { force: true });
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(`[shanhai:bootstrap] side-effect handler failed for kind=${ev.kind}:`, e);
      }
    });
    return () => {
      try {
        off();
      } catch {
        /* swallow */
      }
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      w[flag] = false;
    };
    // scheduleDashboardV2Refresh / refreshTimerRef 是局部变量，每次 render 重新绑定；
    //   flag 守"全局只订阅一次"语义保证 effect 不会重复执行（即使 deps 变化）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  // §P2-C2 — App mount 时拉历史会话列表 → store.sessions；按 localStorage 恢复激活态
  //   - actions.bootstrapSessionList 幂等；内部已用 useCallback 包好
  //   - store 准备好后立即调用，让 sidebar 出现历史会话而不是空白
  //   - 用 ref 守住「只跑一次」的语义：HMR / StrictMode 不会触发重复 bootstrap
  //   - 同时给一条 200ms 定时回查，兜底 `store` 在 mount 时尚未注入
  //     （AppPropsBootstrap 渲染时 store 引用为 null → useEffect 早返；
  //      StoreProvider 在 commit 之后才把 store 灌进 context）
  const bootstrappedRef = useRef(false);
  useEffect(() => {
    if (!store || bootstrappedRef.current) return;
    bootstrappedRef.current = true;
    void actions.bootstrapSessionList().catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[shanhai:bootstrap] bootstrapSessionList failed:', e);
    });
    // §P2-D — 暴露一个 DevTools 可调用的清空入口（不需要重启 preload）
    //   用法（Electron 窗口 DevTools console）:
    //     await window.__shanhai_clear_all_sessions__()
    //   dev 模式：直接清本地 store
    //   真接 IPC 模式：直接走 ipcRenderer.invoke（绕过 preload 白名单 — 但需 IPC 通道已被 IpcRouter 注册）
    //   关键：electron 的 ipcRenderer.invoke 不在 sandbox preload 之后渲染端不可调；
    //         这里走 window.shanhai.invoke（preload 暴露的），所以仍受白名单约束。
    if (typeof window !== 'undefined' && api) {
      type WindowWithClear = typeof window & {
        __shanhai_clear_all_sessions__?: () => Promise<number>;
      };
      const w = window as WindowWithClear;
      w.__shanhai_clear_all_sessions__ = async () => {
        const n = await actions.deleteSessions({ deleteAll: true });
        return n;
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, actions.bootstrapSessionList, api, actions.deleteSessions]);
  // §P2-C2 兜底：若 store 在 mount 时还没就绪、且后续 1.5s 内任一次 render 命中
  //   store 引用变化、但 bootstrappedRef 还是 false → 立即补一次。
  //   通过 window.__shanhai_post_mount_bootstrap 钩子，store 备好后再调一次。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    type WindowWithHook = typeof window & {
      __shanhai_post_mount_bootstrap__?: () => void;
    };
    const w = window as WindowWithHook;
    w.__shanhai_post_mount_bootstrap__ = () => {
      if (bootstrappedRef.current) return;
      if (!store) return;
      bootstrappedRef.current = true;
      void actions.bootstrapSessionList().catch(() => undefined);
    };
    return () => {
      delete w.__shanhai_post_mount_bootstrap__;
    };
  }, [store, actions.bootstrapSessionList]);

  // §remote-sync-list — 会话列表轮询：飞书远程桥 / CLI / 定时任务在主进程（或别的进程）
  //   新建会话时没有事件推到 renderer，之前必须重启窗口才看得到。
  // §sidebar-order — 自适应频率：只有「确实会有变化」时才 3s 回查（有 run 在跑 /
  //   待答 / 排队消息），完全空闲时降到 20s。固定 3s 全量拉取会让运行中的会话
  //   （updated_at 被每个 delta 刷新）每 3s 重排一次，列表看起来很跳。
  //   页面不可见时跳过本轮，但仍继续调度。
  useEffect(() => {
    if (!store || !api) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
      if (cancelled) return;
      const st = store.getState();
      const busy =
        Object.values(st.runsBySession).some((runs) => runs.some((r) => r.status === 'running')) ||
        Object.keys(st.pendingQuestionsBySession ?? {}).length > 0 ||
        Object.values(st.pendingInputsBySession ?? {}).some((items) => items.length > 0);
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void actions.refreshSessionList().catch(() => undefined);
      }
      timer = setTimeout(tick, busy ? 3_000 : 20_000);
    };
    timer = setTimeout(tick, 3_000);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [store, api, actions.refreshSessionList]);

  // §stale-run-heal — 「永远执行中」自愈：若 renderer 认为当前会话还有 run 在跑，
  //   但连续 60s 没有任何新事件（lastSeq 不变），就从磁盘增量回放一次事件。
  //   · 真在跑的慢 run：没有新事件 → 一次 no-op IPC，不影响
  //   · run.completed 丢过（订阅晚于事件 / handler 抛错 / IPC 丢包）：补到即复位 busy
  //   修前只能靠「回退」（history/reset 清空 runsBySession）才能恢复输入。
  const staleRunHealRef = useRef<{ sid: string; seq: number; since: number } | null>(null);
  useEffect(() => {
    if (!store || !api) return undefined;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const st = store.getState();
      const sid = st.activeSessionId;
      if (!sid) return;
      const running = (st.runsBySession[sid] ?? []).some((r) => r.status === 'running');
      if (!running) {
        staleRunHealRef.current = null;
        return;
      }
      const seq = st.lastSeqBySession[sid] ?? 0;
      const prev = staleRunHealRef.current;
      if (!prev || prev.sid !== sid || prev.seq !== seq) {
        staleRunHealRef.current = { sid, seq, since: Date.now() };
        return;
      }
      if (Date.now() - prev.since < 60_000) return;
      staleRunHealRef.current = null;
      void actions.catchUpSession(sid).catch(() => undefined);
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [store, api, actions.catchUpSession]);

  // §Dashboard-cost-fix — 仪表盘 v2 数据拉取（4 条 IPC channel 并发）
  //
  //  时窗换算（renderer 端）：
  //    - today:  [今天 00:00,  现在]
  //    - month:  [本月 1 号 00:00, 现在]
  //    - all:    ['1970-01-01T00:00:00.000Z', 现在]
  //  scope 状态用 ref 守 —— 切换时只触发 fetch，不触发重渲染（fetch 是命令式）。
  //  4 条 channel 并行：
  //    - shanhai.usage.byRole / byModel / cacheHitSeries：usage repo 聚合（E_NOT_READY 时不挂）
  //    - shanhai.usage.budgetStatus：globalCostCap.check()（同上）
  //  结果合并成一次 dispatch({type:'data/set'}) —— DashboardV2Reducer 同步替换 4 路数据。
  //
  //  拆 4 个 helper 把 complexity 从 22 降到 ≤ 15：
  //    1. computeScopeWindow(scope, now)            → { fromIso, toIso }
  //    2. invokeUsageChannels(api, fromIso, toIso)  → 4 个 IPC envelope（并行）
  //    3. extractDashboardV2Data(envs)              → { byRole, byModel, cacheHitSeries, budgetStatus } 或 null
  //    4. fetchDashboardV2(scope)                   → 编排：setBusy → 调 2 → 走 3 派发
  const scopeRef = useRef<'today' | 'month' | 'all'>('today');
  const fetchDashboardV2 = useCallback(
    async (scope: 'today' | 'month' | 'all') => {
      if (!api || !dashboardV2Store) return;
      const { fromIso, toIso } = computeScopeWindow(scope);
      dashboardV2Dispatch({ type: 'setBusy', busy: true });
      try {
        const envs = await invokeUsageChannels(api, fromIso, toIso);
        const data = extractDashboardV2Data(envs);
        if (data === null) {
          const code = firstErrorCode(envs) ?? 'E_UNKNOWN';
          dashboardV2Dispatch({ type: 'setError', error: `dashboard v2 加载失败：${code}` });
          return;
        }
        dashboardV2Dispatch({
          type: 'data/set',
          scope,
          byRole: data.byRole as never,
          byModel: data.byModel as never,
          cacheHitSeries: data.cacheHitSeries as never,
          budgetStatus: data.budgetStatus as never,
        });
        // §Budget-synth-fetchdata：dashboardV2 store 刚把 cacheHitSeries 更新进去，
        //   此刻合成 budget.update 让右栏 cacheHit% 立即显示真实值（不必等下一次
        //   user msg 或 run.completed）。fingerprint dedupe 保证只在 cache 系列
        //   真的有新点时才 dispatch。
        if (store) {
          const sid = store.getState().activeSessionId;
          if (sid) emitSyntheticBudgetUpdate(sid, syntheticBudgetRunIdFallback());
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[shanhai:bootstrap] fetchDashboardV2 异常：', e);
        dashboardV2Dispatch({
          type: 'setError',
          error: `dashboard v2 加载异常：${(e as Error).message ?? String(e)}`,
        });
      }
    },
    [api, dashboardV2Store, dashboardV2Dispatch, emitSyntheticBudgetUpdate, store],
  );

  // §Dashboard-cost-fix — mount 时拉一次；后续在 scope 切换 / refresh 时再拉
  //   - api 为 null 时直接 no-op（dev fallback），不会报错
  //   - store 没就绪也 no-op（dashboardV2Store 在 DashboardV2StoreProvider 子树注入）
  const dashboardBootstrappedRef = useRef(false);
  useEffect(() => {
    if (!api || !dashboardV2Store || dashboardBootstrappedRef.current) return;
    dashboardBootstrappedRef.current = true;
    void fetchDashboardV2(scopeRef.current);
  }, [api, dashboardV2Store, fetchDashboardV2]);

  // §Dashboard-cost-fix — refresh / change scope 回调；通过 AppProps 暴露给 <DashboardV2 />
  const onRefreshDashboardV2 = useCallback((): void => {
    void fetchDashboardV2(scopeRef.current);
  }, [fetchDashboardV2]);
  const onChangeDashboardV2Scope = useCallback(
    (scope: 'today' | 'month' | 'all'): void => {
      scopeRef.current = scope;
      dashboardV2Dispatch({ type: 'setScope', scope });
      void fetchDashboardV2(scope);
    },
    [fetchDashboardV2, dashboardV2Dispatch],
  );

  // §Dashboard-v2-auto-refresh — event-driven debounce refresh
  //   收到 run.completed / cost.cap.exceeded 时 scheduleRefresh 合并触发；
  //   1500ms 内多次事件合并成 1 次 4-IPC 重拉。
  //   refreshTimerRef 跨 render 共享（cleanup 时也要清）。
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleDashboardV2Refresh = useCallback((): void => {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void fetchDashboardV2(scopeRef.current);
    }, 1500);
  }, [fetchDashboardV2]);

  // ───────────────────────────────────────────────────────────────────
  // §C-rightpane-session-agg：右栏「本会话」真值加载
  //   - 入口：activeSessionId 变化（用户切 sidebar / 启动恢复 lastActive）
  //   - 内部：并行 fetch sessionAggregate + sessionCacheHit + 读 chat config 取 contextWindow
  //   - 性能：单次 useEffect 监听 activeId，不重启 React 树；fetch 失败只设 errorCode 不重试
  //   - 实时叠加：run.completed → sessionDashboardDispatch({type:'update', delta:{...}})
  // ───────────────────────────────────────────────────────────────────
  const resolveWindowTokens = useCallback(
    async (
      _modelProviderId: string | null,
      _modelId: string | null,
      sessionId?: string | null,
    ): Promise<number | null> => {
      // §C-rightpane-window-tokens + §19 M5+ / v1.92+ Models-rescue：
      //   v1.92 之前：读 shanhai.config.get → chat.windowTokens（已弃用）
      //   v1.92+：调 shanhai.session.getActiveModel 拿当前 session 的模型卡
      //     → maxContext 直接是上下文窗口上限（与右栏顶部"已用 / 上限"直接关联）。
      //     解析路径：session.activeModelId → catalog.activeModelId → null
      //   兼容：fallback 120_000（旧默认）—— 调不通 IPC 时保持旧行为。
      if (!api) return 120_000;
      try {
        // 1) 优先：调新 IPC 拿 session 当前的模型卡 maxContext
        if (sessionId && sessionId.length > 0) {
          const env = await api.invoke(
            'shanhai.session.getActiveModel',
            { sessionId },
            cryptoRid(),
          );
          if (env.ok) {
            const r = (env as { result?: { model?: { maxContext?: number } | null } }).result;
            const mc = r?.model?.maxContext;
            if (typeof mc === 'number' && mc > 0) return mc;
          }
        }
        return 120_000;
      } catch {
        return 120_000;
      }
    },
    [api],
  );

  const loadSessionDashboard = useCallback(
    async (sessionId: string, opts: { force?: boolean } = {}): Promise<void> => {
      if (!api || !sessionDashboardStore) return;
      // §C-rightpane-session-agg：先看 store 里 status/status 决定是否要再拉
      //   - force=true（切会话触发）→ 直接开拉
      //   - 已 ready 且 1 分钟内更新过 → 跳（避免 IPC 风暴）
      //   - 兜底：直接开拉
      const cur = sessionDashboardStore.getState().bySession[sessionId];
      if (
        !opts.force &&
        cur &&
        cur.status === 'ready' &&
        cur.lastUpdatedAt &&
        Date.now() - new Date(cur.lastUpdatedAt).getTime() < 60_000
      ) {
        return;
      }
      sessionDashboardDispatch({ type: 'load/start', sessionId: sessionId as never });
      try {
        const [aggEnv, hitEnv, reqsEnv, windowTokens] = await Promise.all([
          api.invoke('shanhai.usage.sessionAggregate', { sessionId }, cryptoRid()),
          api.invoke('shanhai.usage.sessionCacheHit', { sessionId }, cryptoRid()),
          // §Cache-diag / P1：逐次请求明细（定位断链发生在哪一轮）
          api.invoke('shanhai.usage.sessionCacheHitRequests', { sessionId }, cryptoRid()),
          // §C-rightpane-window-tokens：取最匹配的 chat 配置；不阻塞 hydrate（fallback 120_000 由 reducer/UI 兜底）
          (async () => {
            const lp = sessionDashboardStore.getState().bySession[sessionId]?.lastModel;
            // §19 M5+ / v1.92+ Models-rescue：把 sessionId 透传，让 resolveWindowTokens
            //   走新 IPC shanhai.session.getActiveModel 拿 maxContext（旧路径读
            //   shanhai.config.get 已弃用）。lp 仍保留向后兼容（如未来 schema 调整）。
            return resolveWindowTokens(lp?.providerId ?? null, lp?.modelId ?? null, sessionId);
          })(),
        ]);
        const aggResp = (aggEnv as { ok: boolean; result?: unknown }).result as
          | {
              aggregate?: {
                promptTokens: number;
                completionTokens: number;
                cachedTokens: number;
                totalCostUsd: number;
                recordCount: number;
                lastModel: { providerId: string; modelId: string } | null;
                // §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度
                lastPromptTokens: number | null;
              };
            }
          | undefined;
        const hitResp = (hitEnv as { ok: boolean; result?: unknown }).result as
          | {
              hit: {
                promptTokens: number;
                cachedTokens: number;
                hitRatio: number | null;
                recordCount: number;
              } | null;
            }
          | undefined;
        // §Cache-diag / P1：逐次明细（拉失败不阻断 hydrate —— 降级为空数组）
        const reqsResp = (reqsEnv as { ok: boolean; result?: unknown }).result as
          | {
              points: Array<{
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
            }
          | undefined;
        if (!aggResp?.aggregate) {
          sessionDashboardDispatch({
            type: 'error',
            sessionId: sessionId as never,
            code: 'E_NOT_READY',
          });
          return;
        }
        sessionDashboardDispatch({
          type: 'hydrate',
          sessionId: sessionId as never,
          aggregate: aggResp.aggregate,
          cacheHit: hitResp?.hit ?? null,
          cacheHitRequests: reqsResp?.points ?? null,
          windowTokens,
        });
      } catch (e) {
        sessionDashboardDispatch({
          type: 'error',
          sessionId: sessionId as never,
          code: (e as Error)?.message ?? 'E_UNKNOWN',
        });
      }
    },
    [api, sessionDashboardStore, sessionDashboardDispatch, resolveWindowTokens],
  );

  // §C-rightpane-context-correct：把最新 loadSessionDashboard 暴露给上方事件订阅 effect
  useEffect(() => {
    loadSessionDashboardRef.current = loadSessionDashboard;
  }, [loadSessionDashboard]);

  // ───────────────────────────────────────────────────────────────────
  // §C-rightpane-live — 右栏在 run 进行中实时刷新
  //
  //   问题：右栏两块数据的刷新入口只有「切会话」与「run.completed」——
  //     · Dashboard  → sessionDashboardStore（切会话 / run 结束后 hydrate）
  //     · 回退点列表 → checkpoints state（切会话 / run 结束后 1.2s 刷新）
  //     于是一轮 run 跑完之前，右栏数值完全冻结在上一轮（token / 命中率 /
  //     上下文占用 / 回退点都是旧的），用户感知为「右栏不刷新」。
  //
  //   事实：每轮 LLM 的 usage 其实**已经在写 SQLite**（orchestrator 的
  //     recordUsageChunk），只是运行期没人去读。
  //
  //   方案：run 进行中按节拍拉 SQLite 真值：
  //     · Dashboard  : 每 2s 一次（force hydrate，覆盖 run.completed 的增量 update）
  //     · 回退点列表 : 每 4s 一次（本轮 beginTurn 已建行，partial→ready 在 finalize 变）
  //   空闲时自动停止拉取（回到 0 IPC），不打扰。
  // ───────────────────────────────────────────────────────────────────
  const rightPaneLiveRef = useRef<{ sid: string; lastCheckpointAt: number } | null>(null);
  useEffect(() => {
    if (!store || !api) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async (): Promise<void> => {
      if (cancelled) return;
      try {
        const st = store.getState();
        const sid = st.activeSessionId;
        const running = sid
          ? (st.runsBySession[sid] ?? []).some((r) => r.status === 'running')
          : false;
        const prev = rightPaneLiveRef.current;
        const decision = decideRightPaneLive({
          activeSessionId: sid ?? null,
          hasRunningRun: running,
          lastCheckpointAt: prev && prev.sid === sid ? prev.lastCheckpointAt : null,
          now: Date.now(),
        });
        if (decision.refreshDashboard && sid) {
          // Dashboard：拉 SQLite 真值（usage_record 每轮 LLM 都会写）
          await loadSessionDashboardRef.current?.(sid, { force: true });
        }
        if (decision.refreshCheckpoints && sid) {
          // 回退点：本轮 beginTurn 行已存在；状态变更频率低 → 4s 一次足够
          rightPaneLiveRef.current = { sid, lastCheckpointAt: Date.now() };
          const list = await actions.refreshCheckpoints(sid);
          if (!cancelled && store.getState().activeSessionId === sid) {
            setCheckpoints(list);
          }
        }
        if (!running) {
          rightPaneLiveRef.current = null;
        }
      } catch {
        // §0.1 硬规则 10：右栏刷新失败不打断对话，静默重试下一拍
      }
      if (cancelled) return;
      timer = setTimeout(() => void tick(), RIGHT_PANE_DASHBOARD_INTERVAL_MS);
    };
    timer = setTimeout(() => void tick(), RIGHT_PANE_DASHBOARD_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [store, api, actions.refreshCheckpoints]);

  const state = useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );

  // ─── 工作区闸门回填：state 拿到后立即同步到 ref ─────────────────────
  //   ref 的好处是 onPickWorkspace / onOpenWorkspace 的 useCallback 不需要
  //   把 workspaceGate 进 deps（避免每次闸门切换重建 → InputBox 失焦）。
  useEffect(() => {
    workspaceGateRef.current = state?.workspaceGate ?? 'open';
  }, [state]);

  // 切会话 / 启动恢复 → 拉该会话的回退点（多会话隔离，不串数据）
  const checkpointSessionId = state?.activeSessionId ?? null;
  useEffect(() => {
    void loadCheckpoints(checkpointSessionId);
  }, [checkpointSessionId, loadCheckpoints]);

  // ─── 会话级目录绑定：当前会话根 + draft 根 ───────────────────────────
  //   boundRoot = 当前会话自己的目录；draftRoot = 尚未建会话时的默认目录。
  //   ref 同步给 useShanhaiActions.getWorkspaceRoot，用于 session.create 时携带。
  const activeSessionItem = state
    ? (state.sessions.find((s) => s.id === state.activeSessionId) ?? null)
    : null;
  const boundWorkspaceRoot = activeSessionItem?.workspaceRoot ?? null;
  useEffect(() => {
    boundRootRef.current = boundWorkspaceRoot;
  }, [boundWorkspaceRoot]);
  useEffect(() => {
    draftRootRef.current = draftRoot;
  }, [draftRoot]);

  /**
   * 新建会话 = 回到 draft 态，并继承「当前会话目录」（没有则用最近使用目录）。
   *   session.create 在首次发送时发生，由 getWorkspaceRoot 取 draftRoot。
   */
  const onCreateSession = useCallback((): void => {
    const current = store?.getState();
    const cur = current?.activeSessionId
      ? current.sessions.find((s) => s.id === current.activeSessionId)
      : null;
    setDraftRoot(cur?.workspaceRoot ?? draftRoot);
    void actions.onCreateSession();
  }, [store, actions, draftRoot]);

  /** v1.84+ 在指定项目目录下新建会话：设置 draftRoot 后走 onCreateSession */
  const onCreateInProject = useCallback(
    (workspaceRoot: string): void => {
      setDraftRoot(workspaceRoot);
      void actions.onCreateSession();
    },
    [actions],
  );

  /**
   * 锁态提示：locked 时点击触发器调用此回调。
   *   现在先 console.warn + 让 toast 系统接入更自然；定义在外层以进 useMemo deps。
   */
  const onWorkspaceLockedHint = useCallback((): void => {
    ensureGateOpen('open');
  }, [ensureGateOpen]);

  // ───────────────────────────────────────────────────────────────────
  // §Budget-synth-triggers — 让右栏在「重启」「切会话」「用户输入」「dashboard
  //   数据落地」4 种时机都有真实值；跨多触发点合流后只 dispatch 真正变化的 budget。
  //
  // §设计取舍（性能优先）：
  //   - 用 store.subscribe() 直接订阅而非 useSyncExternalStore —— 避免每 dispatch
  //     触发 React 重渲染（reducer 即使不影响 activeSessionId / msgLen 也会换 state）
  //   - 同 fingerprint 直接 return，无 dispatch、无对象分配
  //   - char-bucket=50 字符 / ratio-bucket=0.5% / cache-bucket=0.1%：
  //     量化精度足以满足 UI 平滑、避免每键击触发
  //
  // §链路触发：
  //   - activeSessionId 第一次被 bootstrap 设置 → subscribe 回调触发
  //   - 用户消息加载（restoreActiveOrAutoselect → history.load）→ msgLen 累加 → 触发
  //   - 用户手动切会话 → activeSessionId 变 → 触发
  //   - dashboardV2 data 落地 → fetchDashboardV2 success 分支直接 emit（同条路径）
  //   - run.completed / message.completed → onEvent 里的 trigger 同条路径
  // ───────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!store) return undefined;
    const unsub = store.subscribe(() => {
      const cur = store.getState();
      const sid = cur.activeSessionId;
      if (!sid) return;
      const len = cur.messagesBySession[sid as never]?.length ?? 0;
      if (len === 0) return;
      emitSyntheticBudgetUpdate(sid, syntheticBudgetRunIdFallback());
    });
    return unsub;
  }, [store, emitSyntheticBudgetUpdate]);

  // §C-rightpane-session-agg：activeSessionId 变化 → 拉本会话真值
  //   设计要点：
  //   - mount 时也对当前 activeSessionId 触发一次（保证重启后第一帧开始拉）
  //   - 切换会话（activeId 变）→ 立即触发 force 拉取
  //   - 通过 window.__shanhai_load_session_dashboard__ 钩子让 useShanhaiActions.onSelectSession
  //     完成后能显式调一次（避免 history.load 的等待期间右栏空白）
  //   - §C-rightpane-session-agg-retry：失败时自动重试 1 次（间隔 800ms）。
  //     适用场景：dev 模式下 runtime 刚启动 sqlite 还没就绪（首次 IPC 返 E_NOT_READY）
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const w = window as unknown as {
      __shanhai_load_session_dashboard__?: (sid: string) => void;
    };
    w.__shanhai_load_session_dashboard__ = (sid: string): void => {
      void loadSessionDashboard(sid, { force: true });
    };
    return () => {
      delete w.__shanhai_load_session_dashboard__;
    };
  }, [loadSessionDashboard]);

  // §C-rightpane-session-agg-retry：监听 error 事件，800ms 后自动重试一次
  //   - 触发：sessionDashboardStore dispatch error 后由 mergeSessionStore 触发 schedule
  //   - 只重试一次（避免永久风暴）
  //   - 用户主动 retry 不再额外叠加（force 路径仍走原 force）
  const retryTimersRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    if (!sessionDashboardStore) return undefined;
    const unsub = sessionDashboardStore.subscribe(() => {
      const cur = sessionDashboardStore.getState();
      for (const [sid, rec] of Object.entries(cur.bySession)) {
        // 仅 error 状态 + 没安排重试 + 没正在 loading + 当前 activeId 触发重试
        if (
          rec.status === 'error' &&
          !retryTimersRef.current.has(sid) &&
          rec.lastUpdatedAt !== null
        ) {
          const timerId = window.setTimeout(() => {
            retryTimersRef.current.delete(sid);
            void loadSessionDashboard(sid, { force: true });
          }, 800);
          retryTimersRef.current.set(sid, timerId);
        }
      }
    });
    return () => {
      unsub();
      for (const t of retryTimersRef.current.values()) clearTimeout(t);
      retryTimersRef.current.clear();
    };
  }, [sessionDashboardStore, loadSessionDashboard]);

  useEffect(() => {
    // 重启 mount：拉一次当前 activeSessionId（store 可能为 null，最多重试几次）
    if (!store) return;
    const cur = store.getState();
    const sid = cur.activeSessionId;
    if (sid) {
      void loadSessionDashboard(sid, { force: true });
    }
  }, [store, loadSessionDashboard]);

  // §C-rightpane-session-agg：订阅 sessionDashboardStore（activeId record）。
  //   - 用 useSyncExternalStore 订阅整个 bySession —— dispatch 任何 record 都会触发
  //   - 性能：bySession 是 keyed record map，React 浅比较 store 引用变化即可
  //   - 取 record 在 merged useMemo 里做（按 activeId 切片）
  const sessionDashboardState = useSyncExternalStore(
    (cb) => sessionDashboardStore?.subscribe(cb) ?? (() => undefined),
    () => (sessionDashboardStore ? sessionDashboardStore.getState() : null),
    () => (sessionDashboardStore ? sessionDashboardStore.getState() : null),
  );

  // §Option C：权限域的「动作 + 模式」统一从这里注入；规则数据由 permission store 投影。
  const permissionProps = useMemo(
    () => ({
      // mode 数据由 permission store 投影，这里只注入动作
      onSetPermissionMode,
      onFilterPermissionRules,
      onRemovePermissionRule,
      onSetPermissionRuleEnabled,
      onPreviewPermissionRules,
      onRefreshPermissionRules: () => {
        void permissionActions.loadRules();
      },
      onRefreshPermissionHistory: () => {
        void permissionActions.loadHistory();
      },
    }),
    [
      onSetPermissionMode,
      onFilterPermissionRules,
      onRemovePermissionRule,
      onSetPermissionRuleEnabled,
      onPreviewPermissionRules,
      permissionActions,
    ],
  );

  // §Run-process — 懒加载运行过程明细（点开折叠块时才拉）。
  //   会话 id 由当前激活会话补齐（气泡只在当前会话里渲染）。
  //
  //   用 useCallback 固定引用：若写成内联箭头，它会随 `merged` 的 useMemo 重建
  //   （deps 含整个 state）而每次渲染都换新引用 → 下游折叠块的懒加载 effect
  //   deps 变化 → 每次 store 变化都重新触发 → dispatch → 通知订阅者 →
  //   重渲染 → 无限循环（React「Maximum update depth exceeded」）。
  const onLoadProcess = useCallback(
    (input: { sessionId: string; runId: string }): void => {
      void actions.loadRunProcess(input);
    },
    [actions],
  );

  // ─── §10.6 v2：定时任务域（schedule.* 8 条 IPC）───────────────
  //   与 skills / workspace 同型：mount 时拉一次列表，写操作后重拉。
  //   数据源唯一 = scheduled_task 表（不在 renderer 另存 store，避免两套状态漂移）。
  const [scheduleTasks, setScheduleTasks] = useState<readonly ScheduleTaskView[]>([]);
  const [scheduleRuns, setScheduleRuns] = useState<readonly ScheduleRunView[]>([]);
  const [scheduleSelectedId, setScheduleSelectedId] = useState<string | null>(null);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [scheduleFormVisible, setScheduleFormVisible] = useState(false);

  const refreshSchedules = useCallback(async (): Promise<void> => {
    if (!api) return;
    try {
      const env = await api.invoke('shanhai.schedule.list', {}, cryptoRid());
      if (!env.ok) {
        setScheduleError(env.error?.userMessage ?? 'schedule.list 失败');
        return;
      }
      const result = env.result as { tasks?: ScheduleTaskView[] } | undefined;
      setScheduleTasks(result?.tasks ?? []);
      setScheduleError(null);
    } catch (e) {
      setScheduleError((e as Error).message);
    }
  }, [api]);

  const loadScheduleHistory = useCallback(
    async (id: string): Promise<void> => {
      if (!api) return;
      try {
        const env = await api.invoke('shanhai.schedule.history', { id, limit: 20 }, cryptoRid());
        if (!env.ok) return;
        const result = env.result as { runs?: ScheduleRunView[] } | undefined;
        setScheduleRuns(result?.runs ?? []);
      } catch {
        // 历史拉取失败不阻塞主流程（列表仍可用）
      }
    },
    [api],
  );

  /**
   * 统一的写操作跑法：置 busy → invoke → 失败写 error → 成功后重拉列表。
   *   返回是否成功，供 create 决定是否关闭表单。
   */
  const runScheduleMutation = useCallback(
    async (
      channel:
        | 'shanhai.schedule.create'
        | 'shanhai.schedule.update'
        | 'shanhai.schedule.delete'
        | 'shanhai.schedule.pause'
        | 'shanhai.schedule.resume'
        | 'shanhai.schedule.trigger',
      params: Record<string, unknown>,
    ): Promise<boolean> => {
      if (!api) return false;
      setScheduleBusy(true);
      try {
        const env = await api.invoke(channel, params, cryptoRid());
        if (!env.ok) {
          setScheduleError(env.error?.userMessage ?? `${channel} 失败`);
          return false;
        }
        setScheduleError(null);
        await refreshSchedules();
        return true;
      } catch (e) {
        setScheduleError((e as Error).message);
        return false;
      } finally {
        setScheduleBusy(false);
      }
    },
    [api, refreshSchedules],
  );

  const scheduleWsRoot = boundWorkspaceRoot ?? draftRoot;
  const scheduleProps = useMemo<SchedulePropsBundle>(
    () => ({
      scheduleTasks: [...scheduleTasks],
      scheduleHistory: [...scheduleRuns],
      scheduleSelectedId,
      scheduleBusy,
      scheduleError,
      scheduleFormVisible,
      ...(scheduleWsRoot ? { scheduleWorkspaceRoot: scheduleWsRoot } : {}),
      onSelectSchedule: (id: string): void => {
        setScheduleSelectedId(id);
        void loadScheduleHistory(id);
      },
      onOpenScheduleForm: (): void => setScheduleFormVisible(true),
      onCloseScheduleForm: (): void => setScheduleFormVisible(false),
      onCreateSchedule: (draft: ScheduleCreateDraft): void => {
        void (async () => {
          const ok = await runScheduleMutation('shanhai.schedule.create', {
            title: draft.title,
            rule: ruleDraftToRule(draft.rule),
            payload: {
              workspaceRoot: draft.workspaceRoot,
              profileId: 'default',
              prompt: draft.prompt,
              yolo: draft.yolo,
              outputSink: 'session_only',
            },
          });
          if (ok) setScheduleFormVisible(false);
        })();
      },
      onTriggerSchedule: (id: string): void => {
        void runScheduleMutation('shanhai.schedule.trigger', { id });
      },
      onPauseSchedule: (id: string): void => {
        void runScheduleMutation('shanhai.schedule.pause', { id });
      },
      onResumeSchedule: (id: string): void => {
        void runScheduleMutation('shanhai.schedule.resume', { id });
      },
      onDeleteSchedule: (id: string): void => {
        void runScheduleMutation('shanhai.schedule.delete', { id });
      },
    }),
    [
      scheduleTasks,
      scheduleRuns,
      scheduleSelectedId,
      scheduleBusy,
      scheduleError,
      scheduleFormVisible,
      scheduleWsRoot,
      loadScheduleHistory,
      runScheduleMutation,
    ],
  );

  useEffect(() => {
    void refreshSchedules();
  }, [refreshSchedules]);

  const merged = useMemo<AppProps>(() => {
    if (!state) {
      // 没 store：维持基线
      return {
        ...emptyProps,
        ...permissionProps,
        ...scheduleProps,
        onSend: () => undefined,
        onSelectSession: () => undefined,
        onCreateSession: () => undefined,
      };
    }
    const activeId = state.activeSessionId;
    const messages = activeId ? (state.messagesBySession[activeId] ?? []) : [];
    // v1.83 §B：toolsBySession 已并入 runsBySession[].toolCalls；这里不读旧字段。
    // §C-rightpane-session-agg：取当前 activeId 对应的 dashboard record
    const sessionRecord =
      activeId && sessionDashboardState
        ? (sessionDashboardState.bySession[activeId] ?? null)
        : null;
    return {
      ...emptyProps,
      ...scheduleProps,
      activeSessionId: activeId,
      busy: state.busy,
      // P0：per-session 运行态（InputBox / ModelSwitcher 用这个，不用全局 busy）
      //   ask_user 挂起时 run 已收尾但本轮对话未结束 —— 视作 busy（新输入走排队）
      activeSessionBusy: activeId
        ? (state.runsBySession[activeId] ?? []).some((r) => r.status === 'running') ||
          Boolean(state.pendingQuestionsBySession?.[activeId])
        : false,
      // P1：运行中排队消息（主进程事件投影）
      pendingInputs: activeId ? (state.pendingInputsBySession?.[activeId] ?? []) : [],
      // P2-9：输入框上方任务条（todo.updated 事件投影；切会话互不覆盖）。
      //   注意：本对象是手工投影，新增 session 域字段时要与 mergeSessionStore 同步，
      //   否则会出现「store 有值但 UI 拿不到」——之前 todos 就是漏在这里。
      todos: activeId ? (state.todosBySession[activeId] ?? []) : [],
      messages,
      // v1.83 §B：工具调用全部装进 RunRecord.toolCalls；外层 AppProps.tools 留空避免双渲染
      tools: [],
      // v1.83 §B：把 store.runsBySession 投影进 AppProps.runsBySession，让中栏渲染
      //   InterleavedConversation 看到真实 run 记录（之前漏了 → runsBySession 始终空）
      ...(state.runsBySession ? { runsBySession: state.runsBySession } : {}),
      // §multi-session P5：侧栏运行徽标 / 呼吸竖条依赖 runningSessionIds。
      //   本对象是手工投影，漏掉它 → SessionList 永远拿不到 data-running。
      runningSessionIds: selectRunningSessionIds(state),
      // §Sidebar-result-badge：结果未读徽标（sessionId → 种类）
      //   漏掉它 → SessionList 拿不到 resultBadges，完成标识就不显示。
      sessionResultBadges: state.unreadResults as Readonly<Record<string, SessionResultBadge>>,
      // §human-input §Bug2 §Bug3：把 reducer 已投影的 pendingQuestion 直传给 AppProps。
      //   - reducer 已保证「仅 activeSessionId 匹配时进 projected 字段」
      //   - PendingQuestion.sessionId 字段是真值（来自 question.asked 时所在 session）
      //   - 多 session 并发：切 tab 时 setActive 重投影；侧栏徽标由
      //     pendingQuestionsBySession 派生 selectedSession 列表
      pendingQuestion: state.pendingQuestion,
      // §human-input §Bug2：完整 pendingQuestionsBySession 用于派生侧栏徽标。
      //   App 内部 SessionList 据此对「有挂起的 session」加 ⚠️ 提示。
      pendingQuestionsBySession: state.pendingQuestionsBySession,
      // §C+.6：把 store.sessions 投影进 AppProps.sessions，让 SessionList 看到
      //   真实新建的 session（之前 store 没管 → 永远是 emptyProps.sessions=[]，
      //   点「+ 新建」看不到任何变化）。
      // §Sidebar-order-v2：**单一排序键** = 用户可见活跃时间（updatedAt）倒序。
      //   旧规则「运行中单独置顶」已移除 —— 它会让会话在 run 结束时从顶部掉回原位，
      //   用户观感是"上下乱跳 / 跑完找不到"。运行态改由红点徽标表达。
      sessions: orderSessionsForSidebar(state.sessions),
      dashboard: {
        // 旧字段（向后兼容）—— SessionDashboardStore 没就位时由 store.state.dashboard 兜底
        contextUsageRatio: state.dashboard.contextUsageRatio,
        cachedRatio: state.dashboard.cachedRatio,
        promptCost: state.dashboard.promptCost,
        completionCost: state.dashboard.completionCost,
        cachedCost: state.dashboard.cachedCost,
        totalCost: state.dashboard.totalCost,
        // §C-rightpane-session-agg：新字段（SessionDashboardStore 真值）。
        //   关键修复：fallback **不再回退到 state.dashboard.{x}**，因为：
        //   - state.dashboard.promptCost 等是 session-store 内嵌、跨 session 累加的
        //     旧字段（跨切 session 会显示"上一个 session 的累计"——典型 bug 现象）
        //   - SessionDashboardStore 是真相源，按 sid 隔离
        //   - 没有 record 时走 idle 空态（全 0），避免误导
        //   - 字符级 record（status==='error'）也清掉旧值，避免"保留旧数据"误显示
        // §C-rightpane-context-correct：contextUsedTokens 用 lastPromptTokens（最近一次），
        //   不是 promptTokens（累计费用口径）—— 用户的语义是观察 context 逼近临界值。
        sessionDashboard: {
          contextUsedTokens: sessionRecord?.lastPromptTokens ?? 0,
          contextWindowTokens: sessionRecord?.windowTokens ?? 120_000,
          promptTokens: sessionRecord?.promptTokens ?? 0,
          completionTokens: sessionRecord?.completionTokens ?? 0,
          cachedTokens: sessionRecord?.cachedTokens ?? 0,
          // §C-rightpane-cacheHit：本会话级。没 record 时 null（UI 显示 —），不用旧 cachedRatio 兜底
          cacheHitRatio: sessionRecord?.cacheHitRatio ?? null,
          // §Cache-diag / P1：逐次请求明细（右栏展示"每轮命中率"）
          cacheHitRequests: sessionRecord?.cacheHitRequests ?? [],
          // §C-rightpane-context-correct：把最近一次 prompt 长度单独透出（语义清晰）
          lastPromptTokens: sessionRecord?.lastPromptTokens ?? null,
          // §C-rightpane-session-agg：status 决定右栏是否显示 loading 占位
          status: !activeId ? 'idle' : sessionRecord ? sessionRecord.status : 'loading',
          lastUpdatedAt: sessionRecord?.lastUpdatedAt ?? null,
          // §C-rightpane-session-agg-err：把错误码透传给 UI 用于显示
          errorCode: sessionRecord?.errorCode ?? null,
        },
      },
      // IPC actions
      onSend: actions.onSend,
      onInterrupt: actions.onInterrupt,
      onCancelPendingInput: actions.onCancelPendingInput,
      onSelectSession: actions.onSelectSession,
      // §branch — 会话分支：从某条结论复刻上下文到新会话（并自动切过去）
      onBranch: (input: { sourceSessionId: string; runId: string }) => {
        void actions.onBranch(input);
      },
      // §Run-process — 懒加载运行过程明细（点开折叠块时才拉）。
      //   引用由上面的 useCallback 固定（见那里的循环说明）。
      onLoadProcess,
      // §human-input：ask_user 卡片回调（IPC 'shanhai.question.answer' +
      //   'shanhai.session.interrupt'）。把 useShanhaiActions.onAnswerQuestion/onCancelQuestion
      //   透传给 AppProps，让 main.tsx 喂给 AskUserDialog。
      onAnswerQuestion: actions.onAnswerQuestion,
      onCancelQuestion: actions.onCancelQuestion,
      // §19 M5+ / v1.92+ Models-rescue：模型切换回调（chat 头部 ModelSwitcher →
      //   ZhCenterColumn.onModelChanged → App.onModelChanged → 这里 setCurrentModelId）
      onModelChanged,
      // 新建会话：回到 draft 并继承当前会话目录（见上方 onCreateSession 包装）
      // §P2-D — 单条删除 / 全清（侧栏垃圾桶按钮 + × 按钮）
      onDeleteSession: (id: string): void => {
        void actions.deleteSessions({ ids: [id] });
      },
      onClearAllSessions: (): void => {
        void actions.deleteSessions({ deleteAll: true });
      },
      // §Dashboard-cost-fix — 仪表盘 v2 refresh / 切 scope；fetchDashboardV2
      //   在 mount 后已就绪（api + dashboardV2Store 都到位时拉过第一次）。
      //   api 为 null 时也提供函数（dashboardV2Store reducer 端兜底 → setError）。
      onRefreshDashboardV2,
      onChangeDashboardV2Scope,
      // 工作区（项目目录）绑定：每条会话一个目录
      //   - 有 activeSessionId → context='session'，面板标题/提示按「当前会话」措辞
      //   - 否则 context='draft'，绑定只影响「下一个新会话」
      //   - activeRoot 用于顶栏展示：优先当前会话自己的目录，其次 draft 默认目录
      //   - gate 直接从 store.workspaceGate 派生：切成 activeSessionId→locked 否则→open
      workspace: {
        activeRoot: boundWorkspaceRoot ?? draftRoot,
        projects: workspaceState.projects.map((p) => ({
          ...p,
          active: matchesRoot(p.root, boundWorkspaceRoot ?? draftRoot),
        })),
        busy: workspaceBusy,
        error: workspaceError,
        context: state?.activeSessionId ? 'session' : 'draft',
        gate: workspaceGate,
      },
      onPickWorkspace,
      onOpenWorkspace,
      onRemoveWorkspace,
      // 砚台左下快捷印：工作根复用 workspace.activeRoot（当前会话目录 → draft 目录）
      onOpenTerminal,
      onRevealWorkspace,
      workspaceLaunchError,
      onCreateSession,
      onCreateInProject,
      onWorkspaceLockedHint,
      // 人工审核：store 的 pendingPermission 投影 + 决策回传 IPC
      pendingPermission: projectPendingPermission(state.pendingPermission),
      onDecidePermission,
      ...permissionProps,
      // DeepSeek Harness 式 Skills：catalog 在 skills store，动作走 IPC
      onChangeSkillsOriginFilter,
      onActivateSkill,
      onDeactivateSkill,
      onDisableSkill,
      onEnableSkill,
      onReloadSkills,
      // 一键回退（仅当前会话）
      checkpoints,
      checkpointsLoading,
      checkpointsError,
      onRefreshCheckpoints: (): void => {
        void loadCheckpoints(state.activeSessionId);
      },
      onPlanCheckpointRollback: (checkpointId: string) =>
        actions.planCheckpointRollback({ checkpointId }),
      onConfirmCheckpointRollback: (checkpointId: string, force: boolean) =>
        actions.rollbackCheckpoint({ checkpointId, force }),
    };
  }, [
    emptyProps,
    actions,
    // §10.6 v2：定时任务域注入字段（新值 → 需重算 merged）
    scheduleProps,
    state,
    sessionDashboardState,
    checkpoints,
    checkpointsLoading,
    checkpointsError,
    loadCheckpoints,
    onRefreshDashboardV2,
    onChangeDashboardV2Scope,
    boundWorkspaceRoot,
    draftRoot,
    workspaceState.projects,
    workspaceBusy,
    workspaceError,
    onPickWorkspace,
    onOpenWorkspace,
    onRemoveWorkspace,
    onOpenTerminal,
    onRevealWorkspace,
    workspaceLaunchError,
    onCreateSession,
    onCreateInProject,
    onWorkspaceLockedHint,
    onDecidePermission,
    permissionProps,
    onChangeSkillsOriginFilter,
    onActivateSkill,
    onDeactivateSkill,
    onDisableSkill,
    onEnableSkill,
    onReloadSkills,
    // §Models-rescue：onModelChanged 引用稳定（useCallback []），可放可不放；
    //   显式列入更稳妥。
    onModelChanged,
    // §Run-process — 懒加载回调（引用固定，避免下游 effect 反复重触发）。
    onLoadProcess,
    // §工作区入口闸门：state?.workspaceGate 投影；locked 时 ZhTopbar 锁触发器。
    workspaceGate,
  ]);

  return <App {...merged} />;
}

/**
 * §Dashboard-cost-fix — generate IPC request id（dashboard v2 拉取专用）。
 *   不复用 useShanhaiActions.cryptoRandomId —— 那个是 session 域命名空间内的；
 *   dashboard 是独立 IPC 域，需要自己的 id 空间便于主进程日志观察。
 */
function cryptoRid(): string {
  const a = new Uint8Array(8);
  if (typeof globalThis.crypto !== 'undefined') {
    globalThis.crypto.getRandomValues(a);
  } else {
    for (let i = 0; i < 8; i += 1) a[i] = Math.floor(Math.random() * 256);
  }
  let s = '';
  for (let i = 0; i < 8; i += 1) s += (a[i] ?? 0).toString(16).padStart(2, '0');
  return s;
}

// §Budget-synth 的 fallback runId helper 已经搬到 ./store/synthetic-budget.ts
//   作为 syntheticBudgetRunIdFallback 导出，避免在本文件重复定义。

/**
 * §Dashboard-cost-fix — scope → [from, to] ISO 时间窗换算。
 *   today/month/all 三档；now 走参数注入便于单测。
 */
function computeScopeWindow(
  scope: 'today' | 'month' | 'all',
  now: Date = new Date(),
): { fromIso: string; toIso: string } {
  let from: Date;
  if (scope === 'today') {
    from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  } else if (scope === 'month') {
    from = new Date(now.getFullYear(), now.getMonth(), 1);
  } else {
    from = new Date(0);
  }
  return { fromIso: from.toISOString(), toIso: now.toISOString() };
}

/** §Dashboard-cost-fix — 4 条 usage IPC channel 并行调用；返回 envelope 数组（顺序固定） */
async function invokeUsageChannels(
  api: ShanhaiApi,
  fromIso: string,
  toIso: string,
): Promise<unknown[]> {
  return Promise.all([
    api.invoke('shanhai.usage.byRole', { from: fromIso, to: toIso }, cryptoRid()),
    api.invoke('shanhai.usage.byModel', { from: fromIso, to: toIso }, cryptoRid()),
    api.invoke('shanhai.usage.cacheHitSeries', { from: fromIso, to: toIso }, cryptoRid()),
    api.invoke('shanhai.usage.budgetStatus', {}, cryptoRid()),
  ]);
}

/** §Dashboard-cost-fix — 从 4 条 IPC envelope 提取数据；任一失败返 null */
function extractDashboardV2Data(envs: readonly unknown[]): {
  byRole: readonly never[];
  byModel: readonly never[];
  cacheHitSeries: readonly never[];
  budgetStatus: unknown;
} | null {
  const [byRoleEnv, byModelEnv, cacheHitEnv, budgetEnv] = envs as [
    { ok: boolean; result?: unknown },
    { ok: boolean; result?: unknown },
    { ok: boolean; result?: unknown },
    { ok: boolean; result?: unknown },
  ];
  if (!(byRoleEnv.ok && byModelEnv.ok && cacheHitEnv.ok && budgetEnv.ok)) return null;
  return {
    byRole: ((byRoleEnv.result as { rows?: unknown }).rows as readonly never[]) ?? [],
    byModel: ((byModelEnv.result as { rows?: unknown }).rows as readonly never[]) ?? [],
    cacheHitSeries: ((cacheHitEnv.result as { points?: unknown }).points as readonly never[]) ?? [],
    budgetStatus: (budgetEnv.result as { status?: unknown }).status ?? null,
  };
}

/** §Dashboard-cost-fix — 第一个失败 envelope 的 error.code；全成功返 undefined */
function firstErrorCode(envs: readonly unknown[]): string | undefined {
  for (const env of envs) {
    const e = env as { ok: boolean; error?: { code?: string } };
    if (!e.ok && e.error?.code) return e.error.code;
  }
  return undefined;
}

/** 仅用于 UI 高亮：宽松比较两个工作区根（分隔符 / 尾斜杠 / 大小写） */
function matchesRoot(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** IPC 失败 → 用户可读文案（workspace.* / session.setWorkspace 共用） */
function workspaceErrorOf(env: { error?: { userMessage?: string } }): string {
  return env.error?.userMessage ?? '工作区操作失败';
}
