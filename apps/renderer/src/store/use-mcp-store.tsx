/**
 * §C+.3 — MCP store React 适配
 *  useXxxStore / useXxxState / useXxxDispatch / useXxxStoreHandle 范式
 *  （原 task-store 的 useTaskStore 参照系已随 §10.6 v1 下线移除）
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
import { createMcpStore, initialMcpState, type McpAction, type McpState } from './mcp-store.ts';

export type McpStore = DomainStore<McpState, McpAction>;

export const McpStoreContext = createContext<McpStore | null>(null);
McpStoreContext.displayName = 'McpStoreContext';

export interface McpStoreProviderProps {
  children: ReactNode;
}

export function McpStoreProvider({ children }: McpStoreProviderProps): ReactNode {
  const storeRef = useRef<McpStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createMcpStore();
  }
  return <McpStoreContext.Provider value={storeRef.current}>{children}</McpStoreContext.Provider>;
}

export function useMcpDispatch(): (action: McpAction) => void {
  const store = useContext(McpStoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: McpAction) => store.dispatch(action);
  }, [store]);
}

export function useMcpStoreHandle(): McpStore | null {
  return useContext(McpStoreContext);
}

export function useMcpState(): McpState {
  return useMcpStore((s) => s);
}

export function useMcpStore<T>(selector: (state: McpState) => T): T {
  const store = useContext(McpStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialMcpState)),
    () => selector(initialMcpState),
  );
}
