// ============================================================================
// permission/PermissionDialog.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 62-70,72-110）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface PermissionDialogProps {
  visible: boolean;
  tool: string;
  tier: 'read' | 'write' | 'execute' | 'network' | 'destructive';
  argsSummary: string;
  diffPreview?: string;
  command?: string;
  onDecide(decision: 'allow' | 'deny' | 'allow_session' | 'allow_project' | 'allow_global'): void;
}

export function PermissionDialog({
  visible,
  tool,
  tier,
  argsSummary,
  diffPreview,
  command,
  onDecide,
}: PermissionDialogProps): ReactNode | null {
  if (!visible) return null;
  return (
    <div role="dialog" aria-modal="true" className="permission-dialog">
      <div className={`permission-card tier-${tier}`}>
        <h2 className="permission-card-title">需要确认：{tool}</h2>
        <p>等级：{tier}</p>
        <p>{argsSummary}</p>
        {diffPreview ? <pre>{diffPreview}</pre> : null}
        {command ? <code>{command}</code> : null}
        <div className="permission-actions">
          <button type="button" onClick={() => onDecide('allow')}>
            A · 允许一次
          </button>
          <button type="button" onClick={() => onDecide('allow_session')}>
            S · 本会话允许
          </button>
          <button type="button" onClick={() => onDecide('deny')}>
            D · 拒绝
          </button>
          <button type="button" onClick={() => onDecide('allow_project')}>
            P · 项目允许
          </button>
          <button type="button" onClick={() => onDecide('allow_global')}>
            G · 全局允许
          </button>
        </div>
      </div>
    </div>
  );
}
