/**
 * useTasks — 阶段 A.5
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectTasks, type UseTasksResult } from './selectors.ts';

export type { UseTasksResult };

export function useTasks(): UseTasksResult {
  return selectTasks(requireAppContext(useAppContext(), 'useTasks'));
}
