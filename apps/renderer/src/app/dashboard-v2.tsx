// SPEC §19 M5-18 / ADR-0048 — 仪表盘 v2
//
//   §14.2.2 列出的展示项：
//     1. 按 role 堆叠柱状（UsageByRoleRow 列表）
//     2. 按模型分组表格（UsageByModelRow 列表）
//     3. 缓存命中率折线（CacheHitPoint 列表；< 30% 高亮告警）
//     4. 预算条 + 熔断状态（BudgetStatusView：daily / monthly 两个窗口 + scope 徽章）
//     5. 工具 schema 占用 + 裁剪明细（§9.2 BudgetDecision.prune_tools）—— v2 通过 props
//        透传 BudgetReport.bySection.tools；本卡不实现 BudgetReport → IPC 持久化，
//        留 §14.2.2 v3 扩 "M5-22 性能轮" 范围。
//
//   范式与 M5-16 PermissionRulesPanel / M5-11 TaskPanel / M5-09 SessionHistoryPanel 同型：
//     * 纯展示组件 + 数据通过 props 注入
//     * 错误码与 §17.2 / ADR-0031 一致（不在渲染层抛）
//     * visible = props.onRefresh !== undefined（向后兼容旧 caller 不传就不渲染）
//     * 子组件拆出以让主函数 complexity ≤ 15

import type {
  BudgetStatusView,
  CacheHitPointView,
  UsageByModelRowView,
  UsageByRoleRowView,
} from '@shanhai/contracts';
import type { ReactNode } from 'react';

// ─── 1. 类型 ──────────────────────────────────────────
export type DashboardScope = 'today' | 'month' | 'all';

export interface DashboardV2Props {
  /** §14.2.2 时窗（today / month / all）—— 由 caller 传，组件层不调 IPC */
  scope: DashboardScope;
  /** SQL GROUP BY role 聚合结果 */
  byRole: readonly UsageByRoleRowView[];
  /** SQL GROUP BY (provider_id, model_id) 聚合结果 */
  byModel: readonly UsageByModelRowView[];
  /** SQL 按 UTC 日聚合的 cache hit 折线 */
  cacheHitSeries: readonly CacheHitPointView[];
  /** GlobalCostCap.check() 状态 */
  budgetStatus: BudgetStatusView;
  /** 加载中（caller store 转发） */
  busy: boolean;
  /** 错误信息（caller store 转发） */
  error: string | null;
  /** 时窗切换回调（caller 调 IPC 重发请求） */
  onChangeScope?: (scope: DashboardScope) => void;
  /** 手动刷新回调（caller 调 IPC 重发请求） */
  onRefresh?: () => void;
}

// ─── 2. 子组件：按 role 堆叠柱状 ────────────────────────

export function ByRoleStackedChart(props: {
  rows: readonly UsageByRoleRowView[];
  totalCostUsd: number;
}): ReactNode {
  if (props.rows.length === 0) {
    return (
      <p className="empty" data-empty="byRole">
        暂无 role 维度数据
      </p>
    );
  }
  const max = Math.max(...props.rows.map((r) => r.totalCostUsd));
  return (
    <ul className="by-role-stack" data-testid="by-role-stack">
      {props.rows.map((r) => {
        const widthPct = max > 0 ? (r.totalCostUsd / max) * 100 : 0;
        return (
          <li key={r.role} className="by-role-row" data-role={r.role}>
            <span className="by-role-label">{r.role}</span>
            <span
              className="by-role-bar"
              data-width={`${widthPct.toFixed(1)}%`}
              style={{ width: `${widthPct}%` }}
            />
            <span className="by-role-cost">${r.totalCostUsd.toFixed(4)}</span>
            <span className="by-role-tokens">
              {formatCompact(r.totalPromptTokens + r.totalCompletionTokens)} tokens
            </span>
            <span className="by-role-calls">{r.callCount} calls</span>
          </li>
        );
      })}
    </ul>
  );
}

// ─── 3. 子组件：按 model 表格 ─────────────────────────────

export function ByModelTable(props: {
  rows: readonly UsageByModelRowView[];
  totalCostUsd: number;
}): ReactNode {
  if (props.rows.length === 0) {
    return (
      <p className="empty" data-empty="byModel">
        暂无 model 维度数据
      </p>
    );
  }
  return (
    <table className="by-model-table" data-testid="by-model-table">
      <thead>
        <tr>
          <th>provider</th>
          <th>model</th>
          <th>cost</th>
          <th>tokens</th>
          <th>calls</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r) => (
          <tr
            key={`${r.providerId}/${r.modelId}`}
            data-provider={r.providerId}
            data-model={r.modelId}
          >
            <td>{r.providerId}</td>
            <td>{r.modelId}</td>
            <td>${r.totalCostUsd.toFixed(4)}</td>
            <td>{formatCompact(r.totalPromptTokens + r.totalCompletionTokens)}</td>
            <td>{r.callCount} calls</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ─── 4. 子组件：缓存命中率折线 ──────────────────────────

export function CacheHitSeriesChart(props: { points: readonly CacheHitPointView[] }): ReactNode {
  if (props.points.length === 0) {
    return (
      <p className="empty" data-empty="cacheHitSeries">
        暂无缓存命中率数据
      </p>
    );
  }
  return (
    <ol className="cache-hit-series" data-testid="cache-hit-series">
      {props.points.map((p) => {
        const warn = p.hitRatio < 0.3;
        return (
          <li
            key={p.date}
            className="cache-hit-point"
            data-date={p.date}
            data-warn={warn ? 'true' : 'false'}
          >
            <span className="cache-hit-date">{p.date}</span>
            <span className="cache-hit-ratio">{(p.hitRatio * 100).toFixed(1)}%</span>
            <span className="cache-hit-tokens">
              {formatCompact(p.totalCachedTokens)} / {formatCompact(p.totalPromptTokens)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

// ─── 5. 子组件：预算条 + 熔断状态 ──────────────────────

export function BudgetStatusBar(props: { status: BudgetStatusView }): ReactNode {
  const { status } = props;
  const { dailyPct, monthlyPct, hasAnyCap } = computeBudgetPct(status);
  return (
    <section className="budget-bar" data-testid="budget-bar">
      {/* §Dashboard-v2-dup-fix：原这里有 `<h4>预算与熔断</h4>` + DashboardSection title 重复。
          DashboardV2 已经通过 DashboardSection 提供 title；这里只放 badge。 */}
      <header>
        <BreakerBadge status={status} />
      </header>
      {!hasAnyCap ? (
        <p className="empty" data-empty="noCap">
          无 cap：未配置日 / 月费用上限（{status.reason}）
        </p>
      ) : (
        <div className="budget-rows">
          {dailyPct !== null ? (
            <BudgetRow
              label="日预算"
              usedCostUsd={status.dailyUsedCostUsd}
              capCostUsd={status.dailyCapCostUsd as number}
              pct={dailyPct}
            />
          ) : null}
          {monthlyPct !== null ? (
            <BudgetRow
              label="月预算"
              usedCostUsd={status.monthlyUsedCostUsd}
              capCostUsd={status.monthlyCapCostUsd as number}
              pct={monthlyPct}
            />
          ) : null}
        </div>
      )}
      <footer className="budget-asof" data-asof={status.asOfIsoTimestamp}>
        更新于 {formatAsOf(status.asOfIsoTimestamp)}
      </footer>
    </section>
  );
}

/**
 * §Dashboard-v2-dup-fix：把 ISO 时间戳格式化为本地时区的 HH:mm:ss。
 *   原样输出 `2026-10-15T10:42:51.575Z` 不友好；右栏受众是中文用户，按本地时区显示更直观。
 *   invalid date → 兜底回原始字符串（数据错误时仍能看出问题）。
 */
function formatAsOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number): string => n.toString().padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function BreakerBadge(props: { status: BudgetStatusView }): ReactNode {
  const { status } = props;
  return (
    <span
      className="breaker-badge"
      data-breaker={status.scope ?? 'normal'}
      data-allowed={status.allowed ? 'true' : 'false'}
    >
      {status.allowed ? '正常' : `熔断 (${status.scope ?? '?'})`}
    </span>
  );
}

function computeBudgetPct(status: BudgetStatusView): {
  dailyPct: number | null;
  monthlyPct: number | null;
  hasAnyCap: boolean;
} {
  const dailyPct =
    status.dailyCapCostUsd !== null && status.dailyCapCostUsd > 0
      ? Math.min(1, status.dailyUsedCostUsd / status.dailyCapCostUsd)
      : null;
  const monthlyPct =
    status.monthlyCapCostUsd !== null && status.monthlyCapCostUsd > 0
      ? Math.min(1, status.monthlyUsedCostUsd / status.monthlyCapCostUsd)
      : null;
  return {
    dailyPct,
    monthlyPct,
    hasAnyCap: dailyPct !== null || monthlyPct !== null,
  };
}

function BudgetRow(props: {
  label: string;
  usedCostUsd: number;
  capCostUsd: number;
  pct: number;
}): ReactNode {
  return (
    <div className="budget-row" data-label={props.label}>
      <span className="budget-label">{props.label}</span>
      <div className="budget-track" data-pct={props.pct.toFixed(3)}>
        <span
          className="budget-fill"
          data-fill-pct={props.pct.toFixed(3)}
          style={{ width: `${(props.pct * 100).toFixed(1)}%` }}
        />
      </div>
      <span className="budget-amount">
        {props.usedCostUsd.toFixed(4)} / {props.capCostUsd.toFixed(4)} USD
      </span>
    </div>
  );
}

// ─── 6. 容器：DashboardV2 ──────────────────────────────

export function DashboardV2(props: DashboardV2Props): ReactNode {
  // 向后兼容：未提供 onRefresh 视为旧 caller，不渲染
  if (typeof props.onRefresh !== 'function') return null;

  const totalRoleCost = props.byRole.reduce((acc, r) => acc + r.totalCostUsd, 0);
  const totalModelCost = props.byModel.reduce((acc, r) => acc + r.totalCostUsd, 0);

  return (
    <section
      className="dashboard-v2"
      data-testid="dashboard-v2"
      data-busy={props.busy ? 'true' : 'false'}
      data-scope={props.scope}
    >
      <header className="dashboard-v2-header">
        <h3>仪表盘 v2</h3>
        <nav className="dashboard-scope-toggle" aria-label="时间窗口切换">
          <ScopeButton
            value="today"
            label="今日"
            active={props.scope === 'today'}
            disabled={!props.onChangeScope}
            onClick={props.onChangeScope ?? (() => undefined)}
          />
          <ScopeButton
            value="month"
            label="本月"
            active={props.scope === 'month'}
            disabled={!props.onChangeScope}
            onClick={props.onChangeScope ?? (() => undefined)}
          />
          <ScopeButton
            value="all"
            label="总计"
            active={props.scope === 'all'}
            disabled={!props.onChangeScope}
            onClick={props.onChangeScope ?? (() => undefined)}
          />
        </nav>
        <button
          type="button"
          className="dashboard-refresh"
          onClick={props.onRefresh}
          disabled={props.busy}
          data-action="refresh"
        >
          {props.busy ? '刷新中…' : '刷新'}
        </button>
      </header>
      {props.error !== null ? (
        <p className="dashboard-error" data-error={props.error}>
          数据加载失败：{props.error}
        </p>
      ) : null}
      <div className="dashboard-grid">
        <DashboardSection title="按 role 分布" subtitle={`总花费 $${totalRoleCost.toFixed(4)}`}>
          <ByRoleStackedChart rows={props.byRole} totalCostUsd={totalRoleCost} />
        </DashboardSection>
        <DashboardSection title="按 model 分布" subtitle={`总花费 $${totalModelCost.toFixed(4)}`}>
          <ByModelTable rows={props.byModel} totalCostUsd={totalModelCost} />
        </DashboardSection>
        <DashboardSection title="缓存命中率（§14.2.2 折线，< 30% 高亮）">
          <CacheHitSeriesChart points={props.cacheHitSeries} />
        </DashboardSection>
        <DashboardSection title="预算与熔断">
          <BudgetStatusBar status={props.budgetStatus} />
        </DashboardSection>
      </div>
    </section>
  );
}

function ScopeButton(props: {
  value: DashboardScope;
  label: string;
  active: boolean;
  disabled: boolean;
  onClick: (next: DashboardScope) => void;
}): ReactNode {
  return (
    <button
      type="button"
      className="dashboard-scope-btn"
      data-scope={props.value}
      data-active={props.active ? 'true' : 'false'}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={() => props.onClick(props.value)}
    >
      {props.label}
    </button>
  );
}

function DashboardSection(props: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <section className="dashboard-section">
      <header>
        <h4>{props.title}</h4>
        {props.subtitle !== undefined ? (
          <span className="dashboard-section-subtitle">{props.subtitle}</span>
        ) : null}
      </header>
      {props.children}
    </section>
  );
}

// ─── helpers ──────────────────────────────────────────

function formatCompact(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${n}`;
}
