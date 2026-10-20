// trace/CheckpointPanel.tsx — 本会话「回退点」时间线（右栏）
//
// 交互设计：
//   * 只展示当前会话的回退点（多会话隔离）
//   * 每条展示：时间 + 输入摘要 + 文件数 + 可用能力（文件 / 提示词）
//   * 「回退」按钮先走 dry-run 预检，确认弹窗由 App 统一渲染
//   * 运行中（busy）禁用，避免与写操作竞争
//
// 风格：沿用 zh 右栏的「小节标题 + 细线 + 印章式小按钮」，与 Dashboard 一致。

import type { TurnCheckpointView } from '@shanhai/contracts';
import type { ReactNode } from 'react';

export interface CheckpointPanelProps {
  checkpoints: readonly TurnCheckpointView[];
  /** runtime 正在跑（本轮未结束，禁止回退） */
  busy: boolean;
  loading: boolean;
  error: string | null;
  onRefresh(): void;
  onRollback(checkpointId: string): void;
}

const STATUS_LABEL: Record<TurnCheckpointView['status'], string> = {
  pending: '准备中',
  ready: '可回退',
  partial: '快照不完整',
  failed: '快照失败',
  superseded: '已覆盖',
  rolled_back: '已回退',
};

function capability(cp: TurnCheckpointView): string {
  if (cp.status === 'pending') return '准备中';
  if (cp.status === 'partial' || cp.status === 'failed') {
    return cp.hasPromptRollback ? '仅对话回退' : '无可用快照';
  }
  if (cp.hasFileSnapshot && cp.hasPromptRollback) return `${cp.fileCount} 个文件 + 对话`;
  if (cp.hasFileSnapshot) return `${cp.fileCount} 个文件`;
  if (cp.hasPromptRollback) return '仅对话';
  return '无';
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => n.toString().padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function CheckpointPanel({
  checkpoints,
  busy,
  loading,
  error,
  onRefresh,
  onRollback,
}: CheckpointPanelProps): ReactNode {
  const items = checkpoints.filter((c) => c.status !== 'superseded' && c.status !== 'rolled_back');
  return (
    <section className="zh-right-section checkpoint-panel" data-testid="checkpoint-panel">
      <div className="zh-right-section-title checkpoint-panel-title">
        <span>回退点 · Rewind</span>
        <button
          type="button"
          className="checkpoint-refresh"
          onClick={onRefresh}
          disabled={loading}
          title="刷新回退点"
          aria-label="刷新回退点"
        >
          ↻
        </button>
      </div>

      {error ? (
        <div className="checkpoint-panel-error" role="alert">
          {error}
        </div>
      ) : null}

      {loading && items.length === 0 ? (
        <p className="checkpoint-empty">正在读取回退点…</p>
      ) : items.length === 0 ? (
        <p className="checkpoint-empty">暂无回退点。发送一条指令后，本轮会在这里生成回退点。</p>
      ) : (
        <ol className="checkpoint-list" data-testid="checkpoint-list">
          {items.map((cp) => {
            // 只有「本轮还在跑」或「既无文件快照也无提示词锚点」才禁用；
            // 快照不完整的轮次仍可回退（弹窗会给出 degraded 警告）。
            const disabled =
              busy || cp.status === 'pending' || (!cp.hasFileSnapshot && !cp.hasPromptRollback);
            return (
              <li
                key={cp.id}
                className="checkpoint-item"
                data-status={cp.status}
                data-testid={`checkpoint-item-${cp.id}`}
              >
                <div className="checkpoint-item-head">
                  <span className="checkpoint-time">{formatClock(cp.createdAt)}</span>
                  <span className="checkpoint-status" data-status={cp.status}>
                    {STATUS_LABEL[cp.status]}
                  </span>
                </div>
                <p className="checkpoint-preview" title={cp.preview}>
                  {cp.preview || '（无输入摘要）'}
                </p>
                <div className="checkpoint-item-foot">
                  <span className="checkpoint-capability">{capability(cp)}</span>
                  <button
                    type="button"
                    className="checkpoint-rollback"
                    disabled={disabled}
                    onClick={() => onRollback(cp.id)}
                    title={busy ? '会话运行中，结束后可回退' : '回退到这条输入之前'}
                  >
                    回退
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {busy ? <p className="checkpoint-hint">会话运行中，结束后才能回退。</p> : null}
    </section>
  );
}
