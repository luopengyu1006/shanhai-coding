/**
 * §C+.7 — Dashboard v2 store React 适配（同 task / mcp / permission / history / skills 范式）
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
  createDashboardV2Store,
  type DashboardV2Action,
  type DashboardV2State,
  initialDashboardV2State,
} from './dashboard-v2-store.ts';

export type DashboardV2Store = DomainStore<DashboardV2State, DashboardV2Action>;

export const DashboardV2StoreContext = createContext<DashboardV2Store | null>(null);
DashboardV2StoreContext.displayName = 'DashboardV2StoreContext';

export interface DashboardV2StoreProviderProps {
  children: ReactNode;
}

export function DashboardV2StoreProvider({ children }: DashboardV2StoreProviderProps): ReactNode {
  const storeRef = useRef<DashboardV2Store | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createDashboardV2Store();
  }
  return (
    <DashboardV2StoreContext.Provider value={storeRef.current}>
      {children}
    </DashboardV2StoreContext.Provider>
  );
}

export function useDashboardV2Dispatch(): (action: DashboardV2Action) => void {
  const store = useContext(DashboardV2StoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: DashboardV2Action) => store.dispatch(action);
  }, [store]);
}

export function useDashboardV2StoreHandle(): DashboardV2Store | null {
  return useContext(DashboardV2StoreContext);
}

export function useDashboardV2State(): DashboardV2State {
  return useDashboardV2Store((s) => s);
}

export function useDashboardV2Store<T>(selector: (state: DashboardV2State) => T): T {
  const store = useContext(DashboardV2StoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialDashboardV2State)),
    () => selector(initialDashboardV2State),
  );
}
