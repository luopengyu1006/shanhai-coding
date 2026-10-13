// ============================================================================
// banners/UncommittedSnapshotBanner.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 783-796,798-855）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface UncommittedSnapshotBannerProps {
  /** probeUncommittedSnapshot() 的结果 */
  probe: {
    hasUncommitted: boolean;
    checkpointId?: string;
    reason?: string;
  } | null;
  /** 用户点「保留当前」 → 父组件调 clearUncommittedSnapshot() */
  onKeep?(): void;
  /** 用户点「回滚」 → 父组件调 checkpoint_restore(checkpointId) + clearUncommittedSnapshot() */
  onRollback?(): void;
  /** 父组件是否正在处理用户决定（按钮 disabled） */
  busy?: boolean;
}

export function UncommittedSnapshotBanner({
  probe,
  onKeep,
  onRollback,
  busy,
}: UncommittedSnapshotBannerProps): ReactNode | null {
  if (!probe?.hasUncommitted) return null;
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="uncommitted-banner"
      data-testid="uncommitted-snapshot-banner"
    >
      <div className="uncommitted-icon" aria-hidden="true">
        ⚠️
      </div>
      <div className="uncommitted-body">
        <h3 className="uncommitted-title">上次会话异常中断，可能存在未完成的写操作</h3>
        <p className="uncommitted-detail">
          检测到 checkpoint
          {probe.checkpointId ? (
            <code className="uncommitted-id" data-testid="uncommitted-checkpoint-id">
              {probe.checkpointId.slice(0, 16)}
            </code>
          ) : (
            <span>（无 id）</span>
          )}
          的 pending 标记
          {probe.reason ? (
            <span className="uncommitted-reason">{probe.reason}</span>
          ) : null}
          。 请选择：
        </p>
        <div className="uncommitted-actions">
          <button
            type="button"
            className="uncommitted-keep"
            onClick={onKeep}
            disabled={busy || !onKeep}
            data-testid="uncommitted-snapshot-keep"
          >
            保留当前（信任未完成的写）
          </button>
          <button
            type="button"
            className="uncommitted-rollback"
            onClick={onRollback}
            disabled={busy || !onRollback}
            data-testid="uncommitted-snapshot-rollback"
          >
            回滚到 checkpoint（撤销半成品）
          </button>
        </div>
      </div>
    </div>
  );
}
