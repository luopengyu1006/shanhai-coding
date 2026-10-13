// ============================================================================
// chat/ToolCard.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 24-39,41-60）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface ToolCardProps {
  name: string;
  argsSummary: string;
  status:
    | 'pending'
    | 'awaiting_permission'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'denied'
    | 'aborted'
    | 'externalized';
  durationMs?: number;
  resultPreview?: string;
  isError: boolean;
}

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
        <span className="tool-name">{name}</span>
        <span className="tool-args">{argsSummary}</span>
        <span className="tool-status">{status}</span>
        {durationMs != null ? <span className="tool-duration">{durationMs}ms</span> : null}
      </summary>
      {resultPreview ? <pre className="tool-preview">{resultPreview}</pre> : null}
    </details>
  );
}
