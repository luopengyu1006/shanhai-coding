// ============================================================================
// trace/CheckpointDiffPreview.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 676-682,684-692,709-765）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface CheckpointDiffPreviewFile {
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  unifiedDiff?: string;
}

export interface CheckpointDiffPreviewProps {
  fromCheckpointId: string;
  toCheckpointId: string | 'worktree';
  files: readonly CheckpointDiffPreviewFile[];
  totalAdditions: number;
  totalDeletions: number;
  // 仅「确认回滚」二次确认用；不渲染 dryRun 状态
  onAcceptRestore?(): void;
}

function changeTypeLabel(t: CheckpointDiffPreviewFile['changeType']): string {
  switch (t) {
    case 'added':
      return '新增';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '改名';
    default:
      return t;
  }
}

export function CheckpointDiffPreview({
  fromCheckpointId,
  toCheckpointId,
  files,
  totalAdditions,
  totalDeletions,
  onAcceptRestore,
}: CheckpointDiffPreviewProps): ReactNode {
  return (
    <section className="checkpoint-diff-preview">
      <header>
        <h3>Diff 预览</h3>
        <span className="from">{fromCheckpointId.slice(0, 12)}</span>
        <span>→</span>
        <span className="to">
          {toCheckpointId === 'worktree' ? 'worktree' : toCheckpointId.slice(0, 12)}
        </span>
        <span className="totals">
          添加 {totalAdditions} / 删除 {totalDeletions}
        </span>
      </header>
      {files.length === 0 ? (
        <p className="empty">无差异</p>
      ) : (
        <ul>
          {files.map((f) => (
            <li key={f.path} data-change={f.changeType}>
              <details>
                <summary>
                  <span className="badge">{changeTypeLabel(f.changeType)}</span>
                  <span className="path">{f.path}</span>
                  <span className="counts">
                    添加 {f.additions} / 删除 {f.deletions}
                  </span>
                </summary>
                {f.unifiedDiff ? (
                  <pre className="unified-diff">{f.unifiedDiff}</pre>
                ) : (
                  <p className="no-diff">
                    （未展开 unified diff；调 checkpoint_diff 时设 includeUnified=true）
                  </p>
                )}
              </details>
            </li>
          ))}
        </ul>
      )}
      {onAcceptRestore ? (
        <footer>
          <button type="button" className="accept-restore" onClick={onAcceptRestore}>
            确认回滚到 {fromCheckpointId.slice(0, 12)}
          </button>
        </footer>
      ) : null}
    </section>
  );
}
