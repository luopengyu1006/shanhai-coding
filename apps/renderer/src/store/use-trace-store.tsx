/**
 * §C+.8 — Trace store React 适配（同 task / mcp / permission / history / skills / dashboardV2 范式）
 */
import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { DomainStore } from './create-domain-store.ts';
import {
  createTraceStore,
  initialTraceState,
  type TraceAction,
  type TraceState,
} from './trace-store.ts';

export type TraceStore = DomainStore<TraceState, TraceAction>;

export const TraceStoreContext = createContext<TraceStore | null>(null);
TraceStoreContext.displayName = 'TraceStoreContext';

export interface TraceStoreProviderProps {
  children: ReactNode;
}

export function TraceStoreProvider({ children }: TraceStoreProviderProps): ReactNode {
  const storeRef = useRef<TraceStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createTraceStore();
  }
  return (
    <TraceStoreContext.Provider value={storeRef.current}>{children}</TraceStoreContext.Provider>
  );
}

export function useTraceDispatch(): (action: TraceAction) => void {
  const store = useContext(TraceStoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: TraceAction) => store.dispatch(action);
  }, [store]);
}

export function useTraceStoreHandle(): TraceStore | null {
  return useContext(TraceStoreContext);
}

export function useTraceState(): TraceState {
  return useTraceStore((s) => s);
}

export function useTraceStore<T>(selector: (state: TraceState) => T): T {
  const store = useContext(TraceStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialTraceState)),
    () => selector(initialTraceState),
  );
}
