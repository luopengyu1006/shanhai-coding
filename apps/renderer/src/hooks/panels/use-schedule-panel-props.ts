/**
 * useSchedulePanelProps — §10.6 v2 定时任务面板投影
 *
 *  与 use-task-panel-props 的差异：
 *    - task 域有专用 store（历史包袱）；schedule 域**没有 store** —— 数据由
 *      caller（AppPropsBootstrap）经 IPC 拉到 AppProps 后直接投影，避免为此再养一份
 *      重复状态（数据源唯一 = scheduled_task 表）。
 *    - 因此本 hook 是纯 props 投影：data / busy / error / actions 全部来自当前 AppProps。
 *    - visible 以「caller 是否传了 onCreateSchedule」为开关 —— 未接 schedule IPC 的
 *      旧 caller 不渲染该面板，向后兼容。
 *
 *  投影字段（与 SchedulePanelProps 对齐）：
 *    visible / tasks / selectedId / history / busy / error / formVisible /
 *    defaultWorkspaceRoot + 8 个 action callback
 */
import type { AppProps } from '../../main.tsx';

const NOOP = (): void => undefined;

export function useSchedulePanelProps(props: AppProps) {
  return {
    visible: props.onCreateSchedule !== undefined,
    tasks: props.scheduleTasks ?? [],
    selectedId: props.scheduleSelectedId ?? null,
    history: props.scheduleHistory ?? [],
    busy: props.scheduleBusy ?? false,
    error: props.scheduleError ?? null,
    formVisible: props.scheduleFormVisible ?? false,
    ...(props.scheduleWorkspaceRoot !== undefined
      ? { defaultWorkspaceRoot: props.scheduleWorkspaceRoot }
      : {}),
    onSelect: props.onSelectSchedule ?? NOOP,
    onOpenForm: props.onOpenScheduleForm ?? NOOP,
    onCloseForm: props.onCloseScheduleForm ?? NOOP,
    onCreate: props.onCreateSchedule ?? NOOP,
    onTrigger: props.onTriggerSchedule ?? NOOP,
    onPause: props.onPauseSchedule ?? NOOP,
    onResume: props.onResumeSchedule ?? NOOP,
    onDelete: props.onDeleteSchedule ?? NOOP,
  };
}
