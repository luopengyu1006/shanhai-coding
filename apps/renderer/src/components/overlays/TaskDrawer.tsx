// ============================================================================
// overlays/TaskDrawer.tsx
//
// v1.83+ 阶段 C：任务面板从左栏 tab 抽出，顶栏触发后从左侧滑入抽屉。
// ----------------------------------------------------------------------------
// 设计动机：
//   - 任务（cron / queue）是"工作流配置"而非"主面板"，访问频率中低但
//     内容需要 ≥ 360px 宽度才能完整展示（cron preview / 触发按钮 / 历史）。
//   - 抽屉形态：占用屏幕左侧 380px，不挤压中栏对话区；
//     关闭后 IPC 订阅保留（panel 仍 mount，display:none），回归与原 tab 一致。
//
// 不动 call flow：
//   - 内部直接渲染 <TaskPanel {...taskPanelProps} />，所有 store / hook / IPC 通道不变。
//   - 顶栏触发仅修改 useState；不存在新的 IPC 通道或 callback。
// ============================================================================

import type { ReactNode } from 'react';
import { TaskPanel } from '../../app/task-panel.tsx';
import type { useTaskPanelProps } from '../../hooks/panels/use-task-panel-props.ts';

export interface TaskDrawerProps {
  /** 抽屉开关（由 App 顶层 useState 控制） */
  open: boolean;
  /** §19 M5-11 / ADR-0043：任务域 hook 产物（App 层 useTaskPanelProps 算好） */
  taskPanelProps: ReturnType<typeof useTaskPanelProps>;
  /** 关闭回调（点 backdrop / × 按钮） */
  onClose(): void;
}

export function TaskDrawer(props: TaskDrawerProps): ReactNode {
  // 始终挂载在 DOM，关闭时 display:none —— 保留 TaskPanel 内部 IPC 订阅与表单状态。
  // data-open 供 CSS 决定动画方向与可交互性（关闭时 backdrop pointer-events:none）。
  return (
    <div
      className="zh-drawer-root zh-drawer-root--task"
      data-open={props.open}
      data-testid="zh-task-drawer"
      aria-hidden={!props.open}
    >
      <button
        type="button"
        className="zh-drawer-backdrop"
        aria-label="关闭任务抽屉"
        onClick={props.open ? props.onClose : undefined}
        onKeyDown={(e) => {
          if (props.open && e.key === 'Escape') {
            props.onClose();
          }
        }}
        data-testid="zh-task-drawer-backdrop"
      />
      <aside
        className="zh-drawer zh-drawer--task"
        role="dialog"
        aria-label="任务面板"
        aria-modal="false"
        data-testid="zh-task-drawer-panel"
      >
        <header className="zh-drawer-head">
          <h3 className="zh-drawer-title">任务 · Tasks</h3>
          <button
            type="button"
            className="zh-drawer-close"
            onClick={props.onClose}
            data-testid="zh-task-drawer-close"
            aria-label="关闭任务抽屉"
            title="关闭"
          >
            ×
          </button>
        </header>
        <div className="zh-drawer-body">
          {/* 内部若 useTaskPanelProps.visible=false 则 TaskPanel 自身渲染 null，
              此时抽屉显示"任务域未启用"提示；保留抽屉框架便于未来启用。 */}
          {props.taskPanelProps.visible ? (
            <TaskPanel {...props.taskPanelProps} />
          ) : (
            <p className="zh-drawer-empty" data-testid="zh-task-drawer-empty">
              任务域未启用（需提供 onCreateTask 等回调）
            </p>
          )}
        </div>
      </aside>
    </div>
  );
}
