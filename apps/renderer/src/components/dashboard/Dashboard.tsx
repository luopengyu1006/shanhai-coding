// ============================================================================
// dashboard/Dashboard.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 342-349,351-374）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface DashboardProps {
  contextUsageRatio: number;
  cachedRatio: number;
  promptCost: number;
  completionCost: number;
  cachedCost: number;
  totalCost: number;
}

export function Dashboard({
  contextUsageRatio,
  cachedRatio,
  promptCost,
  completionCost,
  cachedCost,
  totalCost,
}: DashboardProps): ReactNode {
  return (
    <aside className="dashboard">
      <h3>Token / 费用</h3>
      <div className="bar" data-usage={contextUsageRatio}>
        <span className="used" style={{ width: `${Math.min(1, contextUsageRatio) * 100}%` }} />
      </div>
      <p>缓存命中率 {(cachedRatio * 100).toFixed(1)}%</p>
      <ul>
        <li>Prompt: ${promptCost.toFixed(4)}</li>
        <li>Cached: ${cachedCost.toFixed(4)}</li>
        <li>Completion: ${completionCost.toFixed(4)}</li>
        <li>Total: ${totalCost.toFixed(4)}</li>
      </ul>
    </aside>
  );
}
