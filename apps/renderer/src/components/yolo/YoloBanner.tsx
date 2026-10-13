// ============================================================================
// yolo/YoloBanner.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 376-380,382-390）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface YoloBannerProps {
  visible: boolean;
  workspace: string | null;
  remainingMs: number | null;
}

export function YoloBanner({ visible, workspace, remainingMs }: YoloBannerProps): ReactNode | null {
  if (!visible) return null;
  const remaining = remainingMs != null ? new Date(remainingMs).toISOString().slice(11, 19) : '∞';
  return (
    <div role="alert" className="yolo-banner">
      ⚠️ YOLO 全自主模式 · 工作区: {workspace ?? '?'} · 剩余 {remaining}
    </div>
  );
}
