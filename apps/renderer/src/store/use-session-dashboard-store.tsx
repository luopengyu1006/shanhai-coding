/**
 * §C-rightpane-session-agg — Session Dashboard store React 适配
 *
 *  范式与 DashboardV2 / Task / Mcp 等 store hook 同型：
 *    - Context 暴露 store 句柄；null = 未挂 Provider（旧 caller 兼容）
 *    - useSessionDashboardStore(selector) 用 useSyncExternalStore 订阅
 *    - useSessionDashboardRecord(sid) 返回该 sid 的 record 或 null
 *
 *  性能取舍：
 *    - selector 必须返回**新对象/新数组**时，每次 dispatch 都触发；返回 number / boolean
 *      等 primitive 时，React 内部浅比较生效。
 *    - bySession[sid]?.promptTokens 这种 selector 每次都返回新数字（primitive），
 *      没问题；但 bySession[sid]?.lastModel 每次新对象，需要在 caller 用 useMemo 包一层。
 */

import type { SessionId } from '@shanhai/contracts';
import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';
import {
  createSessionDashboardStore,
  initialSessionDashboardState,
  type SessionDashboardAction,
  type SessionDashboardRecord,
  type SessionDashboardState,
} from './session-dashboard-store.ts';

export type SessionDashboardStore = DomainStore<SessionDashboardState, SessionDashboardAction>;

export const SessionDashboardStoreContext = createContext<SessionDashboardStore | null>(null);
SessionDashboardStoreContext.displayName = 'SessionDashboardStoreContext';

export interface SessionDashboardStoreProviderProps {
  children: ReactNode;
}

export function SessionDashboardStoreProvider({
  children,
}: SessionDashboardStoreProviderProps): ReactNode {
  const storeRef = useRef<SessionDashboardStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createSessionDashboardStore();
  }
  return (
    <SessionDashboardStoreContext.Provider value={storeRef.current}>
      {children}
    </SessionDashboardStoreContext.Provider>
  );
}

export function useSessionDashboardDispatch(): (action: SessionDashboardAction) => void {
  const store = useContext(SessionDashboardStoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: SessionDashboardAction) => store.dispatch(action);
  }, [store]);
}

export function useSessionDashboardStoreHandle(): SessionDashboardStore | null {
  return useContext(SessionDashboardStoreContext);
}

export function useSessionDashboardStore<T>(selector: (state: SessionDashboardState) => T): T {
  const store = useContext(SessionDashboardStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialSessionDashboardState)),
    () => selector(initialSessionDashboardState),
  );
}

/**
 * §C-rightpane-session-agg：caller 用的便捷 hook：直接读某 sid 的 record。
 *   - record 不存在 → 返 null（避免 EMPTY 假数据迷惑）
 *   - record 存在 → 浅拷一份（防止外层 mutate store 内部引用）
 */
export function useSessionDashboardRecord(sid: SessionId | null): SessionDashboardRecord | null {
  return useSessionDashboardStore((s) => {
    if (!sid) return null;
    const r = s.bySession[sid];
    if (!r) return null;
    // shallow copy（lastModel 也是对象，但更内层）
    return {
      ...r,
      lastModel: r.lastModel ? { ...r.lastModel } : null,
    };
  });
}

// §C-rightpane-session-agg：导出 createDomainStore 类型给测试用
export { createDomainStore };
