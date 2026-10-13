/**
 * useDashboard — 阶段 A.5
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectDashboard, type UseDashboardResult } from './selectors.ts';

export type { UseDashboardResult };

export function useDashboard(): UseDashboardResult {
  return selectDashboard(requireAppContext(useAppContext(), 'useDashboard'));
}
