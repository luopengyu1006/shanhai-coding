// ============================================================================
// dashboard/Dashboard.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 342-349,351-374）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
//
// §Dashboard-cost-fix (v1.83+)：promptCost / completionCost / cachedCost 是 session 级
//   token 累加（session-store.run.completed reducer 把 RunUsage.{prompt,completion,cached}Tokens
//   累加进对应字段）。
// §Dashboard-cost-remove (v1.83+)：按用户反馈去掉 totalCost（USD 金额）——
//   token 累计已能表达"花了多少"，金额属于设置弹窗"用量"tab 的事。
// ============================================================================

import type { ReactNode } from 'react';

export interface DashboardProps {
  contextUsageRatio: number;
  cachedRatio: number;
  /** 累计 prompt token 数（跨本 session 所有 run） */
  promptCost: number;
  /** 累计 completion token 数 */
  completionCost: number;
  /** 累计 cached token 数（命中部分） */
  cachedCost: number;
}

export function Dashboard({
  contextUsageRatio,
  cachedRatio,
  promptCost,
  completionCost,
  cachedCost,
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

      {/* ── 费用明细（去掉 USD 金额；token 累计仍展示） ─────────── */}
      <div className="dashboard-block">
        <div className="dashboard-block-head">
          <span className="dashboard-block-title">费用</span>
        </div>
        <ul className="dashboard-stat-list">
          <li className="dashboard-stat-row">
            <span>提示 tokens</span>
            <span className="dashboard-stat-val">{promptCost.toLocaleString()}</span>
          </li>
          <li className="dashboard-stat-row">
            <span>命中 tokens</span>
            <span className="dashboard-stat-val jade">{cachedCost.toLocaleString()}</span>
          </li>
          <li className="dashboard-stat-row">
            <span>补全 tokens</span>
            <span className="dashboard-stat-val">{completionCost.toLocaleString()}</span>
          </li>
        </ul>
      </div>
    </aside>
  );
}
