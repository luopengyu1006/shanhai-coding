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
 * 注意：本组件必须在 <StoreProvider> 内部挂载，hook 才能拿到 store。
 */
import { type ReactNode, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AgentEvent } from '@shanhai/contracts';
import { useShanhaiActions } from './hooks/useShanhaiActions.ts';
import type { ShanhaiApi } from './ipc/bridge.ts';
import { App, type AppProps } from './main.tsx';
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
  const actions = useShanhaiActions(api);

  // v1.83+ 诊断：每个 mount 只 log 一次 bridge 状态。
  if (typeof window !== 'undefined') {
    const w = window as unknown as Record<string, unknown>;
    const flag = '__shanhai_bridge_logged__';
    if (!w[flag]) {
      w[flag] = true;
      // eslint-disable-next-line no-console
      console.log(
        `[shanhai:bootstrap] window.shanhai = ${api ? '<ShanhaiApi>' : 'null'} ` +
          `(${api ? 'preload 已生效' : '走 dev mock 回声'})`,
      );
    }
  }

  // v1.83 §B：订阅 shanhai.event 信道 → store.dispatch({ type:'event', ...})
  //   真 LLM token 流通过这条线路推到中栏。每次 mount 只订阅一次；unmount 清。
  useEffect(() => {
    if (!api || !store) return undefined;
    const flag = '__shanhai_event_subscribed__';
    const w = window as unknown as Record<string, unknown>;
    if (w[flag]) return undefined;
    w[flag] = true;
    let n = 0;
    const off = api.onEvent((env) => {
      if (!env || env.channel !== 'shanhai.event') return;
      const ev = (env as { event?: AgentEvent }).event;
      if (!ev) return;
      n += 1;
      if (n <= 30) {
        // eslint-disable-next-line no-console
        console.log(
          `[shanhai:event:${n}] kind=${ev.kind} sid=${env.sessionId} runId=${(ev as { runId?: string }).runId ?? '-'}`,
        );
      }
      try {
        store.dispatch({ type: 'event', sessionId: env.sessionId, event: ev });
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(
          `[shanhai:bootstrap] store.dispatch(event) failed for kind=${ev.kind}:`,
          e,
        );
      }
    });
    // eslint-disable-next-line no-console
    console.log('[shanhai:bootstrap] subscribed to shanhai.event channel');
    return () => {
      try {
        off();
      } catch {
        /* swallow */
      }
      w[flag] = false;
    };
  }, [api, store]);

  const state = useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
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
      // §C+.6：把 store.sessions 投影进 AppProps.sessions，让 SessionList 看到
      //   真实新建的 session（之前 store 没管 → 永远是 emptyProps.sessions=[]，
      //   点「+ 新建」看不到任何变化）。
      sessions: state.sessions,
      dashboard: {
        contextUsageRatio: state.dashboard.contextUsageRatio,
        cachedRatio: state.dashboard.cachedRatio,
        promptCost: state.dashboard.promptCost,
        completionCost: state.dashboard.completionCost,
        cachedCost: state.dashboard.cachedCost,
        totalCost: state.dashboard.totalCost,
      },
      // IPC actions
      onSend: actions.onSend,
      onInterrupt: actions.onInterrupt,
      onSelectSession: actions.onSelectSession,
      onCreateSession: () => {
        void actions.onCreateSession();
      },
    };
  }, [emptyProps, actions, state]);

  return <App {...merged} />;
}
