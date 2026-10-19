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
import type { AgentEvent, RunId } from '@shanhai/contracts';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useShanhaiActions } from './hooks/useShanhaiActions.ts';
import type { ShanhaiApi } from './ipc/bridge.ts';
import { App, type AppProps } from './main.tsx';
import { computeSyntheticBudget, syntheticBudgetRunIdFallback } from './store/synthetic-budget.ts';
import {
  useDashboardV2Dispatch,
  useDashboardV2StoreHandle,
} from './store/use-dashboard-v2-store.tsx';
import {
  useSessionDashboardDispatch,
  useSessionDashboardStoreHandle,
} from './store/use-session-dashboard-store.tsx';
import { useSessionStoreHandle } from './store/use-session-store.tsx';

export interface AppPropsBootstrapProps {
  api: ShanhaiApi | null;
  emptyProps: AppProps;
}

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
  // §Models-rescue：onModelChanged 回调（ZhCenterColumn → ModelSwitcher.onChanged 写入）
  //   useCallback([]) 锁定引用稳定 —— 父组件 render 时不会传新函数 → ModelSwitcher
  //   不会因 prop 抖动重渲染。
  const onModelChanged = useCallback(
    (input: { modelId: string | null; model: unknown }): void => {
      void input.model;
      setCurrentModelId(input.modelId);
    },
    [],
  );
  const actions = useShanhaiActions(api, { getCurrentModelId });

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
        // §C-rightpane-context-correct：同时把 ev.usage.promptTokens 作为 lastPromptTokens
        //   单值覆盖（不是 delta）—— 让右栏上下文条立即反映最新一次的实际投递大小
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
                // §C-rightpane-context-correct：覆盖（不是加）
                //   - u.promptTokens 可能是 undefined（ev.usage 不带 promptTokens）
                //   - 此时 reducer 会保留上一次 lastPromptTokens（不更新）
                ...(u.promptTokens !== undefined ? { lastPromptTokens: u.promptTokens } : {}),
                ...(u.providerId && u.modelId
                  ? { providerId: u.providerId, modelId: u.modelId }
                  : {}),
              },
            });
          }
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
        const [aggEnv, hitEnv, windowTokens] = await Promise.all([
          api.invoke('shanhai.usage.sessionAggregate', { sessionId }, cryptoRid()),
          api.invoke('shanhai.usage.sessionCacheHit', { sessionId }, cryptoRid()),
          // §C-rightpane-window-tokens：取最匹配的 chat 配置；不阻塞 hydrate（fallback 120_000 由 reducer/UI 兜底）
          (async () => {
            const lp = sessionDashboardStore.getState().bySession[sessionId]?.lastModel;
            // §19 M5+ / v1.92+ Models-rescue：把 sessionId 透传，让 resolveWindowTokens
            //   走新 IPC shanhai.session.getActiveModel 拿 maxContext（旧路径读
            //   shanhai.config.get 已弃用）。lp 仍保留向后兼容（如未来 schema 调整）。
            return resolveWindowTokens(
              lp?.providerId ?? null,
              lp?.modelId ?? null,
              sessionId,
            );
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

  const state = useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );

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

  const merged = useMemo<AppProps>(() => {
    if (!state) {
      // 没 store：维持基线
      return {
        ...emptyProps,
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
      activeSessionId: activeId,
      busy: state.busy,
      messages,
      // v1.83 §B：工具调用全部装进 RunRecord.toolCalls；外层 AppProps.tools 留空避免双渲染
      tools: [],
      // v1.83 §B：把 store.runsBySession 投影进 AppProps.runsBySession，让中栏渲染
      //   InterleavedConversation 看到真实 run 记录（之前漏了 → runsBySession 始终空）
      ...(state.runsBySession ? { runsBySession: state.runsBySession } : {}),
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
      sessions: state.sessions,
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
      onSelectSession: actions.onSelectSession,
      // §human-input：ask_user 卡片回调（IPC 'shanhai.question.answer' +
      //   'shanhai.session.interrupt'）。把 useShanhaiActions.onAnswerQuestion/onCancelQuestion
      //   透传给 AppProps，让 main.tsx 喂给 AskUserDialog。
      onAnswerQuestion: actions.onAnswerQuestion,
      onCancelQuestion: actions.onCancelQuestion,
      // §19 M5+ / v1.92+ Models-rescue：模型切换回调（chat 头部 ModelSwitcher →
      //   ZhCenterColumn.onModelChanged → App.onModelChanged → 这里 setCurrentModelId）
      onModelChanged,
      onCreateSession: () => {
        void actions.onCreateSession();
      },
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
    };
  }, [
    emptyProps,
    actions,
    state,
    sessionDashboardState,
    onRefreshDashboardV2,
    onChangeDashboardV2Scope,
    // §Models-rescue：onModelChanged 引用稳定（useCallback []），可放可不放；
    //   显式列入更稳妥。
    onModelChanged,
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
