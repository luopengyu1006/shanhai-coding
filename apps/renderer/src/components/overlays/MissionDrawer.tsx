// Mission（规格驱动开发）抽屉
//
//   与 ScheduleDrawer 同型：始终挂载（关闭时 display:none），保留事件订阅与表单状态；
//   面板自身通过 useMission 直连 IPC，不污染 App 的 props / store。

import type { ReactNode } from 'react';
import { MissionPanel } from '../../app/mission-panel.tsx';
import { useMission } from '../../hooks/useMission.ts';

export interface MissionDrawerProps {
  open: boolean;
  /** 当前激活工作区（规格文件所在目录） */
  workspaceRoot: string | null;
  onClose(): void;
}

export function MissionDrawer(props: MissionDrawerProps): ReactNode {
  const mission = useMission(props.workspaceRoot, props.open);

  return (
    <div
      className="zh-drawer-root zh-drawer-root--mission"
      data-open={props.open}
      data-testid="zh-mission-drawer"
      aria-hidden={!props.open}
    >
      <button
        type="button"
        className="zh-drawer-backdrop"
        aria-label="关闭任务书抽屉"
        onClick={props.open ? props.onClose : undefined}
        onKeyDown={(e) => {
          if (props.open && e.key === 'Escape') props.onClose();
        }}
        data-testid="zh-mission-drawer-backdrop"
      />
      <aside
        className="zh-drawer zh-drawer--mission"
        role="dialog"
        aria-label="任务书面板"
        aria-modal="false"
        data-testid="zh-mission-drawer-panel"
      >
        <header className="zh-drawer-head">
          <h3 className="zh-drawer-title">任务书 · Mission</h3>
          <button
            type="button"
            className="zh-drawer-close"
            onClick={props.onClose}
            data-testid="zh-mission-drawer-close"
            aria-label="关闭任务书抽屉"
            title="关闭"
          >
            ×
          </button>
        </header>
        <div className="zh-drawer-body">
          <MissionPanel
            workspaceRoot={mission.workspaceRoot}
            plan={mission.plan}
            loading={mission.loading}
            busyLabel={mission.busyLabel}
            running={mission.running}
            error={mission.error}
            events={mission.events}
            lastRun={mission.lastRun}
            report={mission.report}
            history={mission.history}
            historyLoading={mission.historyLoading}
            humanGateMode={mission.humanGateMode}
            pendingTaskId={mission.pendingTaskId}
            onHumanGateModeChange={mission.setHumanGateMode}
            onRefresh={mission.onRefresh}
            onRunNext={mission.onRunNext}
            onRunTask={mission.onRunTask}
            onRunPhase={mission.onRunPhase}
            onRunAll={mission.onRunAll}
            onApprove={mission.onApprove}
            onAbort={mission.onAbort}
            onReport={mission.onReport}
            onLoadHistory={mission.onLoadHistory}
            onPickDoc={mission.onPickDoc}
            onClearEvents={mission.onClearEvents}
          />
        </div>
      </aside>
    </div>
  );
}
