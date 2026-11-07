/**
 * useTaskPanelProps — 阶段 C+.2 / §P1 升级（ADR-0082）
 *
 *  阶段 C+.2：task 域（tasks / selectedTaskId / taskHistory / taskBusy / taskError /
 *    taskWizardVisible）走 task store 投影；actions 仍走 AppProps。
 *
 *  §P1 / ADR-0082 + Option C：
 *    - 数据只来自 task store；动作只来自当前 AppProps（不取 useAppContext ——
 *      其 seed 是静态 EMPTY_PROPS，会把所有按钮变成 noop）。
 *    - store=null 时退化到 props-only 投影；panel 装配仅消费
 *      `{ data, busy, error, actions }`，actions 用 NOOP_TASK 兜底。
 *
 *  投影字段（与 TaskPanelProps 对齐）：
 *    visible / tasks / selectedTaskId / history / busy / error / wizardVisible
 *    + 9 个 action callback（onSelectTask / onOpenWizard / onCloseWizard / onCreate /
 *      onPause / onResume / onCancel / onTrigger）
 */
import { useSyncExternalStore } from 'react';
import type { AppProps } from '../../main.tsx';
import { useTaskStoreHandle } from '../../store/use-task-store.tsx';
import { selectTasks } from '../selectors.ts';

const NOOP_TASK = (): void => undefined;

export function useTaskPanelProps(props: AppProps) {
  const store = useTaskStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectTasks(props, state);
  return {
    visible: data.wizardVisible || data.tasks.length > 0 || error !== null,
    tasks: data.tasks,
    selectedTaskId: data.selectedTaskId,
    history: data.history,
    busy,
    error,
    wizardVisible: data.wizardVisible,
    onSelectTask: actions.onSelect ?? NOOP_TASK,
    onOpenWizard: actions.onOpenWizard ?? NOOP_TASK,
    onCloseWizard: actions.onCloseWizard ?? NOOP_TASK,
    onCreate: actions.onCreate ?? NOOP_TASK,
    onPause: actions.onPause ?? NOOP_TASK,
    onResume: actions.onResume ?? NOOP_TASK,
    onCancel: actions.onCancel ?? NOOP_TASK,
    onTrigger: actions.onTrigger ?? NOOP_TASK,
  };
}
