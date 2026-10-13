// ============================================================================
// trace/CheckpointTimeline.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 574-581,583-590,615-674）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface CheckpointTimelineItem {
  id: string;
  reason: string;
  fileCount: number;
  sizeBytes: number;
  createdAt: string;
  message: string;
}

export interface CheckpointTimelineProps {
  checkpoints: readonly CheckpointTimelineItem[];
  activeCheckpointId: string | null;
  backend: 'shadow_git' | 'file_backup' | 'disabled';
  onSelect(id: string): void;
  onRestoreDryRun(id: string, paths?: readonly string[]): void;
  onRestoreConfirm(id: string, paths?: readonly string[]): void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function reasonLabel(reason: string): string {
  switch (reason) {
    case 'run_start':
      return '启动';
    case 'before_write_batch':
      return '写前';
    case 'before_dangerous':
      return '危险前';
    case 'periodic':
      return '周期';
    case 'manual':
      return '手动';
    default:
      return reason;
  }
}

export function CheckpointTimeline({
  checkpoints,
  activeCheckpointId,
  backend,
  onSelect,
  onRestoreDryRun,
  onRestoreConfirm,
}: CheckpointTimelineProps): ReactNode {
  const disabled = backend === 'disabled';
  const sorted = [...checkpoints].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <section className="checkpoint-timeline" data-backend={backend}>
      <header>
        <h3>快照时间线</h3>
        <span className="backend-tag">{backend}</span>
      </header>
      {disabled ? (
        <p className="empty">快照不可用：disabled 后端（无 shadow_git / file_backup）</p>
      ) : sorted.length === 0 ? (
        <p className="empty">暂无 checkpoint</p>
      ) : (
        <ol>
          {sorted.map((c) => {
            const isActive = c.id === activeCheckpointId;
            return (
              <li key={c.id} className={isActive ? 'active' : ''}>
                <button type="button" className="select" onClick={() => onSelect(c.id)}>
                  <span className="reason">{reasonLabel(c.reason)}</span>
                  <span className="time">{c.createdAt.slice(0, 19).replace('T', ' ')}</span>
                  <span className="meta">
                    {c.fileCount} 文件 · {formatSize(c.sizeBytes)}
                  </span>
                  <span className="msg">{c.message}</span>
                </button>
                <button
                  type="button"
                  className="restore-dry"
                  onClick={() => onRestoreDryRun(c.id)}
                  disabled={disabled}
                >
                  预览回滚
                </button>
                {isActive ? (
                  <button
                    type="button"
                    className="restore-confirm"
                    onClick={() => onRestoreConfirm(c.id)}
                    disabled={disabled}
                  >
                    确认回滚
                  </button>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
