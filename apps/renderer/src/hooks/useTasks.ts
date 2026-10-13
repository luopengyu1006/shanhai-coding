/**
 * useTasks — 阶段 A.5 / C+.2 升级
 *
 *  阶段 C+.2：task 域（tasks / selectedTaskId / taskHistory / taskBusy / taskError /
 *    taskWizardVisible）走 task store 投影；actions 仍走 AppProps。
 *  实现：context + task store + selector 薄壳。
 */
import { useSyncExternalStore } from 'react';
import { useTaskStoreHandle } from '../store/use-task-store.tsx';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectTasks, type UseTasksResult } from './selectors.ts';

export type { UseTasksResult };

export function useTasks(): UseTasksResult {
  const ctx = requireAppContext(useAppContext(), 'useTasks');
  // §C+.2：task 域订阅 task store；store=null 时走 fallback（main.test.tsx 兼容）
  const store = useTaskStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectTasks(ctx, state);
}
