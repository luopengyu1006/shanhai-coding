/**
 * §C+.4 — Permission store React 适配（同 task / mcp 范式）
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
  createPermissionStore,
  initialPermissionState,
  type PermissionAction,
  type PermissionState,
} from './permission-store.ts';

export type PermissionStore = DomainStore<PermissionState, PermissionAction>;

export const PermissionStoreContext = createContext<PermissionStore | null>(null);
PermissionStoreContext.displayName = 'PermissionStoreContext';

export interface PermissionStoreProviderProps {
  children: ReactNode;
}

export function PermissionStoreProvider({ children }: PermissionStoreProviderProps): ReactNode {
  const storeRef = useRef<PermissionStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createPermissionStore();
  }
  return (
    <PermissionStoreContext.Provider value={storeRef.current}>
      {children}
    </PermissionStoreContext.Provider>
  );
}

export function usePermissionDispatch(): (action: PermissionAction) => void {
  const store = useContext(PermissionStoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: PermissionAction) => store.dispatch(action);
  }, [store]);
}

export function usePermissionStoreHandle(): PermissionStore | null {
  return useContext(PermissionStoreContext);
}

export function usePermissionState(): PermissionState {
  return usePermissionStore((s) => s);
}

export function usePermissionStore<T>(selector: (state: PermissionState) => T): T {
  const store = useContext(PermissionStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialPermissionState)),
    () => selector(initialPermissionState),
  );
}
