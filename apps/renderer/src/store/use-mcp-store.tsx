/**
 * §C+.3 — MCP store React 适配
 *  与 task-store 的 useTaskStore 同型（useXxxStore / useXxxState / useXxxDispatch / useXxxStoreHandle）
 */
import {
  type ReactNode,
  createContext,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  createMcpStore,
  initialMcpState,
  type McpAction,
  type McpState,
} from './mcp-store.ts';
import type { DomainStore } from './create-domain-store.ts';

export type McpStore = DomainStore<McpState, McpAction>;

const McpStoreContext = createContext<McpStore | null>(null);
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
