/**
 * §C+.2 — Task domain store + reducer
 *
 *  数据源：shanhai.task.list / create / pause / resume / cancel / trigger / history 7 channel
 *  reducer 行为（由 entry.tsx 或 caller 调 shanhai.task.* invoke 后 dispatch）：
 *    - 'list/set': 替换整个 tasks 列表
 *    - 'upsert': 单条更新 / 新增
 *    - 'remove': 按 id 删除
 *    - 'setSelected': 切 selectedTaskId
 *    - 'setWizard': 切 wizardVisible
 *    - 'setBusy' / 'setError': 切 busy / error 标志
 *    - 'history/set': 替换 taskHistory
 *
 *  与 session-store 的不同：
 *    - session-store 由 runtime 事件流驱动（passive 收 shanhai.event）
 *    - task-store 由 caller 显式 dispatch 驱动（active 调 shanhai.task.* 后回填数据）
 */
import type { ScheduledTaskView, TaskRunView } from '../app/task-panel.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface TaskState {
  tasks: readonly ScheduledTaskView[];
  selectedTaskId: string | null;
  taskHistory: readonly TaskRunView[];
  busy: boolean;
  error: string | null;
  wizardVisible: boolean;
  /** 最近一次 dispatch 的 action type（debug / 单测用） */
  lastAction: string | null;
}

export const initialTaskState: TaskState = {
  tasks: [],
  selectedTaskId: null,
  taskHistory: [],
  busy: false,
  error: null,
  wizardVisible: false,
  lastAction: null,
};

export type TaskAction =
  | { type: 'list/set'; tasks: readonly ScheduledTaskView[] }
  | { type: 'upsert'; task: ScheduledTaskView }
  | { type: 'remove'; taskId: string }
  | { type: 'setSelected'; taskId: string | null }
  | { type: 'setWizard'; visible: boolean }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'history/set'; runs: readonly TaskRunView[] }
  | { type: 'history/append'; run: TaskRunView }
  | { type: 'reset' };

export function taskReducer(state: TaskState, action: TaskAction): TaskState {
  switch (action.type) {
    case 'reset':
      return { ...initialTaskState, lastAction: 'reset' };
    case 'list/set':
      return { ...state, tasks: action.tasks, lastAction: 'list/set' };
    case 'upsert': {
      const idx = state.tasks.findIndex((t) => t.id === action.task.id);
      const next =
        idx >= 0
          ? state.tasks.map((t, i) => (i === idx ? action.task : t))
          : [...state.tasks, action.task];
      return { ...state, tasks: next, lastAction: 'upsert' };
    }
    case 'remove':
      return {
        ...state,
        tasks: state.tasks.filter((t) => t.id !== action.taskId),
        // 删除当前选中 → 清 selectedTaskId
        selectedTaskId:
          state.selectedTaskId === action.taskId ? null : state.selectedTaskId,
        lastAction: 'remove',
      };
    case 'setSelected':
      return { ...state, selectedTaskId: action.taskId, lastAction: 'setSelected' };
    case 'setWizard':
      return { ...state, wizardVisible: action.visible, lastAction: 'setWizard' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
    case 'history/set':
      return { ...state, taskHistory: action.runs, lastAction: 'history/set' };
    case 'history/append': {
      // 新 run 追加到头部（caller 期望最新在上）
      return {
        ...state,
        taskHistory: [action.run, ...state.taskHistory],
        lastAction: 'history/append',
      };
    }
  }
}

export function createTaskStore(
  reducer: (state: TaskState, action: TaskAction) => TaskState = taskReducer,
  initial: TaskState = initialTaskState,
): DomainStore<TaskState, TaskAction> {
  return createDomainStore(reducer, initial);
}
