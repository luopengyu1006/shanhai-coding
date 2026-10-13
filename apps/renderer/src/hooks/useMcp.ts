/**
 * useMcp — 阶段 A.5 / C+.3 升级
 *
 *  阶段 C+.3：mcp 域（servers / showAdd / expandedServerId / toolsByServer / busy / error /
 *    addBusy / addError / toolsBusyByServer / toolsErrorByServer）走 mcp store 投影；
 *    actions 仍走 AppProps。
 */
import { useSyncExternalStore } from 'react';
import { useMcpStoreHandle } from '../store/use-mcp-store.tsx';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectMcp, type UseMcpResult } from './selectors.ts';

export type { UseMcpResult };

export function useMcp(): UseMcpResult {
  const ctx = requireAppContext(useAppContext(), 'useMcp');
  // §C+.3：mcp 域订阅 mcp store；store=null 时走 fallback（main.test.tsx 兼容）
  const store = useMcpStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectMcp(ctx, state);
}
