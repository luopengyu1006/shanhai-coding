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

const TIER_GLYPH: Record<PermissionDialogProps['tier'], string> = {
  read: '读',
  write: '书',
  execute: '行',
  network: '网',
  destructive: '毁',
};

const TIER_LABEL: Record<PermissionDialogProps['tier'], string> = {
  read: '读 · 只读',
  write: '书 · 写入',
  execute: '行 · 执行',
  network: '网 · 网络',
  destructive: '毁 · 破坏',
};

interface DecisionDef {
  key: 'allow' | 'allow_session' | 'deny' | 'allow_project' | 'allow_global';
  glyph: string;
  short: string;
  full: string;
  primary?: boolean;
}

const DECISIONS: readonly DecisionDef[] = [
  { key: 'allow', glyph: '允', short: 'A', full: '允许一次' },
  { key: 'allow_session', glyph: '会', short: 'S', full: '本会话允许' },
  { key: 'allow_project', glyph: '项', short: 'P', full: '项目允许' },
  { key: 'allow_global', glyph: '全', short: 'G', full: '全局允许' },
  { key: 'deny', glyph: '拒', short: 'D', full: '拒绝', primary: true },
];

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
      <div className="permission-card" data-tier={tier}>
        {/* 顶部小楣头：tier 字符印 + 标题 */}
        <header className="permission-card-head">
          <span className="permission-tier-seal" aria-hidden="true" data-tier={tier}>
            {TIER_GLYPH[tier]}
          </span>
          <div className="permission-head-text">
            <h2 className="permission-card-title">需示下 · 工具请示</h2>
            <div className="permission-head-meta">
              <code className="permission-tool-name" data-testid="permission-tool">
                {tool}
              </code>
              <span className="permission-tier-label">{TIER_LABEL[tier]}</span>
            </div>
          </div>
        </header>

        <p className="permission-args">{argsSummary}</p>

        {diffPreview ? (
          <div className="permission-preview-wrap">
            <div className="permission-preview-tag">DIFF</div>
            <pre className="permission-preview">{diffPreview}</pre>
          </div>
        ) : null}

        {command ? (
          <div className="permission-cmd-wrap">
            <div className="permission-cmd-tag">CMD</div>
            <code className="permission-cmd">{command}</code>
          </div>
        ) : null}

        <div className="permission-actions">
          {DECISIONS.map((d) => (
            <button
              key={d.key}
              type="button"
              className={`permission-action ${d.primary ? 'permission-action--deny' : ''}`}
              onClick={() => onDecide(d.key)}
              data-decision={d.key}
              data-primary={d.primary ? 'true' : 'false'}
            >
              <span className="permission-action-glyph" aria-hidden="true">
                {d.glyph}
              </span>
              <span className="permission-action-text">
                <span className="permission-action-short">{d.short}</span>
                <span className="permission-action-full">{d.full}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
