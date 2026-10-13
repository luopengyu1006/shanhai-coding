/**
 * useTrace — 阶段 A.5 / C+.8 升级
 *
 *  阶段 C+.8：trace 域（runId / spans / selectedSpanId / detail / busy / error）走 trace store
 *    投影；actions 仍走 AppProps。
 */
import { useSyncExternalStore } from 'react';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { useTraceStoreHandle } from '../store/use-trace-store.tsx';
import { selectTrace, type UseTraceResult } from './selectors.ts';

export type { UseTraceResult };

export function useTrace(): UseTraceResult {
  const ctx = requireAppContext(useAppContext(), 'useTrace');
  // §C+.8：trace 域订阅 trace store；store=null 走 fallback
  const store = useTraceStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectTrace(ctx, state);
}
