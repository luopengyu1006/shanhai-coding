/**
 * §C+.6 — Skills store React 适配（同 task / mcp / permission / history 范式）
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
  createSkillsStore,
  initialSkillsState,
  type SkillsAction,
  type SkillsState,
} from './skills-store.ts';

export type SkillsStore = DomainStore<SkillsState, SkillsAction>;

export const SkillsStoreContext = createContext<SkillsStore | null>(null);
SkillsStoreContext.displayName = 'SkillsStoreContext';

export interface SkillsStoreProviderProps {
  children: ReactNode;
}

export function SkillsStoreProvider({ children }: SkillsStoreProviderProps): ReactNode {
  const storeRef = useRef<SkillsStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createSkillsStore();
  }
  return (
    <SkillsStoreContext.Provider value={storeRef.current}>{children}</SkillsStoreContext.Provider>
  );
}

export function useSkillsDispatch(): (action: SkillsAction) => void {
  const store = useContext(SkillsStoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: SkillsAction) => store.dispatch(action);
  }, [store]);
}

export function useSkillsStoreHandle(): SkillsStore | null {
  return useContext(SkillsStoreContext);
}

export function useSkillsState(): SkillsState {
  return useSkillsStore((s) => s);
}

export function useSkillsStore<T>(selector: (state: SkillsState) => T): T {
  const store = useContext(SkillsStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialSkillsState)),
    () => selector(initialSkillsState),
  );
}
