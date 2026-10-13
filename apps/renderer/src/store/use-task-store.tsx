/**
 * §C+.2 — Task store React 适配
 *
 *  - TaskStoreProvider：构造 task store + 注入 React Context
 *  - useTaskStoreHandle()：取 store 句柄
 *  - useTaskState()：订阅整个 TaskState
 *  - useTaskStore<T>(selector)：selector 形式订阅
 *
 *  与 session-store 的差异：
 *    - 单一 Provider 包全部 task 域；不与 session-store 共享（避免 god store）
 *    - task store 由 caller 显式 dispatch 驱动（不订阅 shanhai.event 流）；
 *      StoreProvider 内部不再订阅 api.onEvent（§C.3 的 session 流由 SessionStoreProvider 处理）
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
  createTaskStore,
  type TaskAction,
  type TaskState,
} from './task-store.ts';
import type { DomainStore } from './create-domain-store.ts';

export type TaskStore = DomainStore<TaskState, TaskAction>;

const TaskStoreContext = createContext<TaskStore | null>(null);
TaskStoreContext.displayName = 'TaskStoreContext';

export interface TaskStoreProviderProps {
  children: ReactNode;
}

export function TaskStoreProvider({ children }: TaskStoreProviderProps): ReactNode {
  const storeRef = useRef<TaskStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createTaskStore();
  }
  return (
    <TaskStoreContext.Provider value={storeRef.current}>
      {children}
    </TaskStoreContext.Provider>
  );
}

/** 取 store 句柄（用于 dispatch） */
export function useTaskDispatch(): (action: TaskAction) => void {
  const store = useContext(TaskStoreContext);
  return useMemo(() => {
    if (!store) return () => undefined;
    return (action: TaskAction) => store.dispatch(action);
  }, [store]);
}

/** 取 store 句柄（取 state / subscribe / dispatch） */
export function useTaskStoreHandle(): TaskStore | null {
  return useContext(TaskStoreContext);
}

/** 订阅整个 TaskState */
export function useTaskState(): TaskState {
  return useTaskStore((s) => s);
}

/** selector 形式订阅 */
export function useTaskStore<T>(selector: (state: TaskState) => T): T {
  const store = useContext(TaskStoreContext);
  return useSyncExternalStore(
    (cb) => store?.subscribe(cb) ?? (() => undefined),
    () => (store ? selector(store.getState()) : selector(initialTaskStateFallback)),
    () => selector(initialTaskStateFallback),
  );
}

// Provider 缺位时 selector 兜底：返 initial state 的一个稳定引用
import { initialTaskState } from './task-store.ts';
const initialTaskStateFallback: TaskState = initialTaskState;
