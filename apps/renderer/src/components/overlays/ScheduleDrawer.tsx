// ============================================================================
// overlays/ScheduleDrawer.tsx
//
// §10.6 v2：定时任务面板抽屉（左侧 380px 滑入，与 MissionDrawer 同型）。
// ----------------------------------------------------------------------------
// 设计动机：
//   - 定时任务与旧「任务（cron/queue）」是两套语义，分开抽屉避免混淆；
//   - 面板内容需要 ≥ 360px（规则表单 + 时区 + 投递历史），抽屉形态不挤压对话区；
//   - 关闭时仍 mount（display:none），保留表单输入与列表状态。
//
// 不引入新 IPC：内部只渲染 <SchedulePanel {...schedulePanelProps} />，
//   数据与回调全部由 App 层的 useSchedulePanelProps 注入。
// ============================================================================

import type { ReactNode } from 'react';
import { SchedulePanel } from '../../app/schedule-panel.tsx';
import type { useSchedulePanelProps } from '../../hooks/panels/use-schedule-panel-props.ts';

export interface ScheduleDrawerProps {
  /** 抽屉开关（由 App 顶层 useState 控制） */
  open: boolean;
  /** 定时任务域 hook 产物（App 层 useSchedulePanelProps 算好） */
  schedulePanelProps: ReturnType<typeof useSchedulePanelProps>;
  onClose(): void;
}

export function ScheduleDrawer(props: ScheduleDrawerProps): ReactNode {
  return (
    <div
      className="zh-drawer-root zh-drawer-root--schedule"
      data-open={props.open}
      data-testid="zh-schedule-drawer"
      aria-hidden={!props.open}
    >
      <button
        type="button"
        className="zh-drawer-backdrop"
        aria-label="关闭定时任务抽屉"
        onClick={props.open ? props.onClose : undefined}
        onKeyDown={(e) => {
          if (props.open && e.key === 'Escape') props.onClose();
        }}
        data-testid="zh-schedule-drawer-backdrop"
      />
      <aside
        className="zh-drawer zh-drawer--schedule"
        role="dialog"
        aria-label="定时任务面板"
        aria-modal="false"
        data-testid="zh-schedule-drawer-panel"
      >
        <header className="zh-drawer-head">
          <h3 className="zh-drawer-title">定时任务 · Schedules</h3>
          <button
            type="button"
            className="zh-drawer-close"
            onClick={props.onClose}
            data-testid="zh-schedule-drawer-close"
            aria-label="关闭定时任务抽屉"
            title="关闭"
          >
            ×
          </button>
        </header>
        <div className="zh-drawer-body">
          {props.schedulePanelProps.visible ? (
            <SchedulePanel {...props.schedulePanelProps} />
          ) : (
            <p className="zh-drawer-empty" data-testid="zh-schedule-drawer-empty">
              定时任务域未启用（caller 未注入 onCreateSchedule 等回调）
            </p>
          )}
        </div>
      </aside>
    </div>
  );
}
