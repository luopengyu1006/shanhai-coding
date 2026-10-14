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
  const usagePct = Math.max(0, Math.min(1, contextUsageRatio)) * 100;
  const usageState = usagePct >= 90 ? 'critical' : usagePct >= 70 ? 'warn' : 'ok';
  const cachePct = (Math.max(0, Math.min(1, cachedRatio)) * 100).toFixed(1);
  return (
    <aside className="dashboard">
      {/* ── 上下文占用（计刻盘） ─────────────────────────────── */}
      <div className="dashboard-block">
        <div className="dashboard-block-head">
          <span className="dashboard-block-title">上下文</span>
          <span className="dashboard-block-meta">{usagePct.toFixed(1)}%</span>
        </div>
        <div className="dashboard-progress" data-state={usageState}>
          <div
            className="dashboard-progress-bar"
            style={{ width: `${usagePct}%` }}
            role="progressbar"
            aria-valuenow={Math.round(usagePct)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span className="dashboard-progress-shimmer" aria-hidden="true" />
          </div>
        </div>
      </div>

      {/* ── 命中率（篆体大字） ────────────────────────────────── */}
      <div className="dashboard-block">
        <div className="dashboard-block-head">
          <span className="dashboard-block-title">缓存命中</span>
        </div>
        <div className="dashboard-stat-big">
          <span className="dashboard-stat-big-num">{cachePct}</span>
          <span className="dashboard-stat-big-unit">%</span>
        </div>
      </div>

      {/* ── 费用明细（计刻盘） ────────────────────────────────── */}
      <div className="dashboard-block">
        <div className="dashboard-block-head">
          <span className="dashboard-block-title">费用</span>
          <span className="dashboard-block-meta accent">${totalCost.toFixed(4)}</span>
        </div>
        <ul className="dashboard-stat-list">
          <li className="dashboard-stat-row">
            <span>提示</span>
            <span className="dashboard-stat-val">${promptCost.toFixed(4)}</span>
          </li>
          <li className="dashboard-stat-row">
            <span>命中</span>
            <span className="dashboard-stat-val jade">${cachedCost.toFixed(4)}</span>
          </li>
          <li className="dashboard-stat-row">
            <span>补全</span>
            <span className="dashboard-stat-val">${completionCost.toFixed(4)}</span>
          </li>
        </ul>
      </div>
    </aside>
  );
}
