// trace/RollbackDialog.tsx — 回退确认弹窗（预检结果 + 冲突二次确认）
//
// 与 PermissionDialog 保持同一套「铜金边框 + 朱砂印章 + 暗色遮罩」风格。
//   * 预检（plan）未就绪 → 显示"正在分析"
//   * 有冲突 → 默认禁止回退；勾选「我已了解风险」后才允许强制回退
//   * 回退前会自动创建安全快照（文案中明示）

import type { CheckpointPlanFile, CheckpointPlanView } from '@shanhai/contracts';
import { type ReactNode, useEffect, useState } from 'react';

export interface RollbackDialogProps {
  visible: boolean;
  plan: CheckpointPlanView | null;
  loading: boolean;
  error: string | null;
  /** 正在执行回退 */
  busy: boolean;
  onCancel(): void;
  onConfirm(force: boolean): void;
}

const ACTION_LABEL: Record<CheckpointPlanFile['action'], string> = {
  restore: '恢复',
  delete: '删除',
  merge: '合并',
  unchanged: '不变',
  conflict: '冲突',
};

const ACTION_GLYPH: Record<CheckpointPlanFile['action'], string> = {
  restore: '复',
  delete: '删',
  merge: '合',
  unchanged: '同',
  conflict: '争',
};

export function RollbackDialog({
  visible,
  plan,
  loading,
  error,
  busy,
  onCancel,
  onConfirm,
}: RollbackDialogProps): ReactNode | null {
  const [ackConflicts, setAckConflicts] = useState(false);
  useEffect(() => {
    if (!visible) setAckConflicts(false);
  }, [visible]);
  if (!visible) return null;

  const conflicts = plan?.conflicts ?? [];
  const hasConflicts = conflicts.length > 0;
  const changed = (plan?.files ?? []).filter((f) => f.action !== 'unchanged');
  const canConfirm =
    !loading &&
    !busy &&
    plan !== null &&
    plan.canRollback !== false &&
    (!hasConflicts || ackConflicts);

  return (
    <div role="dialog" aria-modal="true" className="permission-dialog">
      <div className="permission-card rollback-card" data-testid="rollback-dialog">
        <header className="permission-card-head">
          <span className="permission-tier-seal" aria-hidden="true" data-tier="destructive">
            退
          </span>
          <div className="permission-head-text">
            <h2 className="permission-card-title">回退 · 回到输入之前</h2>
            <div className="permission-head-meta">
              <span className="permission-tier-label">文件与对话将一起回退</span>
            </div>
          </div>
        </header>

        <div className="rollback-body" data-testid="rollback-body">
          {loading ? <p className="rollback-loading">正在分析受影响的文件…</p> : null}

          {error ? (
            <div className="rollback-error" role="alert" data-testid="rollback-error">
              {error}
            </div>
          ) : null}

          {plan ? (
            <>
              {plan.degraded ? (
                <div className="rollback-warning" data-testid="rollback-degraded">
                  部分历史回退点缺少完整快照，本次按「目标 → 当前」全量差异估算；
                  列表中的文件可能包含其他会话的改动，请逐项确认。
                </div>
              ) : null}

              {plan.promptText ? (
                <blockquote className="rollback-prompt" data-testid="rollback-prompt">
                  <span className="rollback-prompt-tag">将撤销的输入</span>
                  <span className="rollback-prompt-text">{plan.promptText}</span>
                </blockquote>
              ) : null}

              <div className="rollback-stats">
                <span className="rollback-stat">
                  文件 <strong>{changed.length}</strong>
                </span>
                <span className="rollback-stat">
                  对话 <strong>{plan.discardedMessages}</strong> 条
                </span>
                {hasConflicts ? (
                  <span className="rollback-stat rollback-stat-danger">
                    冲突 <strong>{conflicts.length}</strong>
                  </span>
                ) : null}
              </div>

              {plan.blockedReason ? (
                <div className="rollback-warning" role="status">
                  {plan.blockedReason}
                </div>
              ) : null}

              {changed.length > 0 ? (
                <ul className="rollback-file-list" data-testid="rollback-file-list">
                  {changed.slice(0, 200).map((f) => (
                    <li key={f.path} className="rollback-file" data-action={f.action}>
                      <span className="rollback-file-glyph" aria-hidden="true">
                        {ACTION_GLYPH[f.action]}
                      </span>
                      <span className="rollback-file-action">{ACTION_LABEL[f.action]}</span>
                      <code className="rollback-file-path">{f.path}</code>
                    </li>
                  ))}
                  {changed.length > 200 ? (
                    <li className="rollback-file rollback-file-more">
                      还有 {changed.length - 200} 个文件…
                    </li>
                  ) : null}
                </ul>
              ) : (
                <p className="rollback-no-files">本轮没有检测到文件改动，仅回退对话。</p>
              )}

              {hasConflicts ? (
                <label className="rollback-ack" data-testid="rollback-ack">
                  <input
                    type="checkbox"
                    checked={ackConflicts}
                    onChange={(e) => setAckConflicts(e.currentTarget.checked)}
                  />
                  <span>
                    我已了解冲突文件不会被自动覆盖，仍要强制回退（冲突文件将保持当前内容）
                  </span>
                </label>
              ) : null}

              <p className="rollback-safety-hint">
                回退前会自动创建安全快照；若回退校验失败，将自动恢复到回退前状态。
              </p>
            </>
          ) : null}
        </div>

        <footer className="rollback-actions">
          <button
            type="button"
            className="rollback-cancel"
            onClick={onCancel}
            disabled={busy}
            data-testid="rollback-cancel"
          >
            取消
          </button>
          <button
            type="button"
            className="rollback-confirm"
            onClick={() => onConfirm(hasConflicts)}
            disabled={!canConfirm}
            data-testid="rollback-confirm"
          >
            {busy ? '正在回退…' : hasConflicts ? '仍要回退（含冲突）' : '确认回退'}
          </button>
        </footer>
      </div>
    </div>
  );
}
