/**
 * §C.4 — React 适配：useSessionStore + StoreProvider
 *
 *   - StoreProvider：构造 SessionStore + 订阅 shanhai.event；把 store 注入 React Context
 *   - useSessionStore(selector)：用 useSyncExternalStore 订阅 store + selector 派生
 *   - useStoreDispatch()：返 dispatch 函数（用于 action：setActive / reset）
 *
 *   Option C：StoreProvider 是 renderer 唯一的全局数据来源（不再有 AppProvider），
 *   main.test.tsx 的 <App {...props}/> 直接渲染路径仍可用（store=null 时退化为 props）。
 */

import type { AgentEvent, IpcEventEnvelope, SessionId } from '@shanhai/contracts';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import {
  createSessionStore,
  initialSessionState,
  type SessionAction,
  type SessionState,
  type SessionStore,
} from './session-store.ts';

const SessionStoreContext = createContext<SessionStore | null>(null);
SessionStoreContext.displayName = 'SessionStoreContext';

/** §C+.6：导出 SessionStoreContext，供 hooks/ 单元测试把 store 灌进 Context.Provider。
 *  与 TaskStoreContext / McpStoreContext 等保持一致。 */
export { SessionStoreContext };

export interface StoreProviderProps {
  api: ShanhaiApi | null;
  children: ReactNode;
}

/**
 * §C.4：构造 store + 订阅 shanhai.event（api 为 null 时仍构造 store，但不发订阅）。
 *   单 store 实例（useRef 锁定）；unmount 时 unsub。
 */
export function StoreProvider({ api, children }: StoreProviderProps): ReactNode {
  const storeRef = useRef<SessionStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createSessionStore();
  }
  // 订阅事件流：unmount 时 unsub
  useEffect(() => {
    if (!api) return;
    const off = api.onEvent((env: IpcEventEnvelope) => {
      const dispatch = storeRef.current?.dispatch;
      if (!dispatch) return;
      // §C+ / ADR-0080：env.event 是 RendererEvent（含 6 个 request-response 域）；
      //   session reducer 只处理 AgentEvent 子集，其它 kind 在 reducer 的 switch 里静默 no-op。
      //   因此 cast 是安全的 —— 非 AgentEvent kind 不进 reducer 业务路径。
      // docs/PLAN-multi-session-parallel P8：透传 EventStore.seq 让 reducer 守卫去重
      // §event-isolation：单条事件处理异常不能拖垮整条事件流 —— 否则一次脏事件
      //   （模型不稳定时的畸形 payload）就让该会话再也收不到后续事件，
      //   run 永远停在 running（表现为「卡死，只能回退」）。这里隔离并记录。
      try {
        dispatch({
          type: 'event',
          sessionId: env.sessionId,
          event: env.event as AgentEvent,
          ...(typeof env.seq === 'number' ? { seq: env.seq } : {}),
        });
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[shanhai:store] 事件处理失败（已隔离，后续事件继续）', env.event?.kind, e);
      }
    });
    return () => off();
  }, [api]);

  return (
    <SessionStoreContext.Provider value={storeRef.current}>{children}</SessionStoreContext.Provider>
  );
}

/**
 * §C.4：取 store 句柄（用于 dispatch）。
 *   Provider 缺位返 fallback noop store —— 与 A.5 兼容，main.test.tsx 走 fallback。
 */
export function useStoreDispatch(): (action: SessionAction) => void {
  const store = useContext(SessionStoreContext);
  return useMemo(() => {
    if (!store) {
      // 兜底：构造一个 noop store + 同步 fallback state；不在 test env 抛错
      return () => undefined;
    }
    return (action: SessionAction) => store.dispatch(action);
  }, [store]);
}

/**
 * §C.4：取 store 句柄（取 state / subscribe / dispatch）。
 *   Provider 缺位返 null；caller 应自决 fallback。
 */
export function useSessionStoreHandle(): SessionStore | null {
  return useContext(SessionStoreContext);
}

/**
 * §C.4：selector 形式订阅（与 zustand 同型）。
 *   Provider 缺位时返 initial state（保持 main.test.tsx 兼容）。
 */
export function useSessionStore<T>(selector: (state: SessionState) => T): T {
  const store = useContext(SessionStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialSessionState)),
    () => selector(initialSessionState),
  );
}

/**
 * §C+：订阅整个 SessionState（用于需要"state 任意字段变化都重渲染"的场景，
 *   比如把 store 状态合并进 AppProps 投影）。
 *   引用稳定性：dispatch 内部 reducer 总是返新对象；React 端 useSyncExternalStore
 *   在对象变化时重渲染（用 Object.is 比较）。
 */
export function useSessionState(): SessionState {
  return useSessionStore((s) => s);
}

// ───── 派生 helpers ─────

/** 当前 session 的 messages（按 activeSessionId 切片） */
export function selectCurrentMessages(
  state: SessionState,
): SessionState['messagesBySession'][SessionId] {
  if (!state.activeSessionId) return [];
  return state.messagesBySession[state.activeSessionId] ?? [];
}

/** 当前 session 的 runs（按 activeSessionId 切片） */
export function selectCurrentRuns(
  state: SessionState,
): NonNullable<SessionState['runsBySession'][SessionId]> {
  if (!state.activeSessionId) return [];
  return state.runsBySession[state.activeSessionId] ?? [];
}
