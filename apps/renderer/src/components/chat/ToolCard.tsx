// ============================================================================
// chat/ToolCard.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 24-39,41-60）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export type ToolStatus =
  | 'pending'
  | 'awaiting_permission'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'aborted'
  | 'externalized';

export interface ToolCardProps {
  name: string;
  argsSummary: string;
  status: ToolStatus;
  durationMs?: number;
  resultPreview?: string;
  isError: boolean;
}

/** 状态 → 中文小标 */
const STATUS_LABEL: Record<ToolStatus, string> = {
  pending: '待命',
  awaiting_permission: '请示',
  running: '行中',
  succeeded: '已成',
  failed: '失败',
  denied: '已拒',
  aborted: '已止',
  externalized: '外发',
};

/** 状态 → 视觉符（篆体短字 + unicode 兜底） */
const STATUS_GLYPH: Record<ToolStatus, string> = {
  pending: '○',
  awaiting_permission: '?',
  running: '◐',
  succeeded: '✓',
  failed: '✕',
  denied: '⊘',
  aborted: '—',
  externalized: '⇗',
};

export function ToolCard({
  name,
  argsSummary,
  status,
  durationMs,
  resultPreview,
  isError,
}: ToolCardProps): ReactNode {
  return (
    <details className="tool-card" data-status={status} data-error={isError ? 'true' : 'false'}>
      <summary>
        {/* 状态徽章（带颜色 + 图标） */}
        <span
          className="tool-status-badge"
          data-status={status}
          role="status"
          aria-label={STATUS_LABEL[status]}
        >
          <span className="tool-status-glyph">{STATUS_GLYPH[status]}</span>
        </span>

        {/* 工具名（篆体） */}
        <span className="tool-name">{name}</span>

        {/* 参数 */}
        <span className="tool-args">{argsSummary}</span>

        {/* 状态中文 */}
        <span className="tool-status-text">{STATUS_LABEL[status]}</span>

        {/* 时长 */}
        {durationMs != null ? (
          <span className="tool-duration">{formatDuration(durationMs)}</span>
        ) : null}

        {/* 展开箭头 */}
        {resultPreview ? (
          <span className="tool-chevron" aria-hidden="true">
            ▾
          </span>
        ) : null}
      </summary>
      {resultPreview ? (
        <div className="tool-preview-wrap">
          <div className="tool-preview-head">
            <span className="tool-preview-tag">OUTPUT</span>
            <span className="tool-preview-meta">{resultPreview.length} chars</span>
          </div>
          <pre className="tool-preview">{resultPreview}</pre>
        </div>
      ) : null}
    </details>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}
