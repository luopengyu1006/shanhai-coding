/**
 * useDashboard — 阶段 A.5 / C+.7 升级
 *
 *  阶段 C+.7：dashboard v2 域（scope / byRole / byModel / cacheHitSeries / budgetStatus /
 *    busy / error）走 dashboard v2 store 投影；legacy dashboard 保持 AppProps。
 *    actions 仍走 AppProps。
 */
import { useSyncExternalStore } from 'react';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { useDashboardV2StoreHandle } from '../store/use-dashboard-v2-store.tsx';
import { selectDashboard, type UseDashboardResult } from './selectors.ts';

export type { UseDashboardResult };

export function useDashboard(): UseDashboardResult {
  const ctx = requireAppContext(useAppContext(), 'useDashboard');
  // §C+.7：dashboard v2 域订阅 dashboard v2 store；store=null 走 fallback
  const store = useDashboardV2StoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectDashboard(ctx, state);
}
