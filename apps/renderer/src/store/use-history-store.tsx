/**
 * §C+.5 — History store React 适配（同 task / mcp / permission 范式）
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
  createHistoryStore,
  type HistoryAction,
  type HistoryState,
  initialHistoryState,
} from './history-store.ts';

export type HistoryStore = DomainStore<HistoryState, HistoryAction>;

export const HistoryStoreContext = createContext<HistoryStore | null>(null);
HistoryStoreContext.displayName = 'HistoryStoreContext';

export interface HistoryStoreProviderProps {
  children: ReactNode;
}

export function HistoryStoreProvider({ children }: HistoryStoreProviderProps): ReactNode {
  const storeRef = useRef<HistoryStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createHistoryStore();
  }
  return (
    <HistoryStoreContext.Provider value={storeRef.current}>{children}</HistoryStoreContext.Provider>
  );
}

export function useHistoryDispatch(): (action: HistoryAction) => void {
  const store = useContext(HistoryStoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: HistoryAction) => store.dispatch(action);
  }, [store]);
}

export function useHistoryStoreHandle(): HistoryStore | null {
  return useContext(HistoryStoreContext);
}

export function useHistoryState(): HistoryState {
  return useHistoryStore((s) => s);
}

export function useHistoryStore<T>(selector: (state: HistoryState) => T): T {
  const store = useContext(HistoryStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialHistoryState)),
    () => selector(initialHistoryState),
  );
}
