// ============================================================================
// dashboard/Dashboard.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 342-349,351-374）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
//
// §C-rightpane-session-agg（v1.85+）：
//   - props 字段从 promptCost/completionCost/cachedCost（命名误导，实际是 token）
//     显式重命名为 promptTokens/completionTokens/cachedTokens
//   - 新增 contextUsedTokens / contextWindowTokens 显示「已用 / 上限」数值
//   - 缓存命中率改用 session 级（来自 SessionDashboardStore），与设置tab 全局聚合语义分离
//   - token 数值走 formatTokens(n) 单位后缀（k/M），不再 toLocaleString()
// ============================================================================

import type { ReactNode } from 'react';
import { formatTokens } from '../../lib/format-tokens.ts';

export interface DashboardProps {
  /**
   * §C-rightpane-session-agg：右栏本会话运行时视图真值。
   * - status='loading' 时显示占位骨架（不显示数字）
   * - status='error' 时显示错误提示（具体错误码 + 提示用户刷新）
   * - status='idle' 时右栏进入"未关联会话"空态
   * - errorCode 仅在 status='error' 时有值（如 'E_NOT_READY' / 'E_BAD_REQUEST'）
   *
   * §C-rightpane-context-correct：
   *   - contextUsedTokens 来自"最近一次 LLM 调用的 prompt 长度"（单 run 真值）
   *     不是 promptTokens（跨 run 累计）—— 用于观察 context 逼近临界值
   *   - lastPromptTokens：原始字段；null 表示该 sid 从未跑过 run
   */
  sessionDashboard?: {
    /**
     * 已用 prompt token 数（单 run 真值，来自 lastPromptTokens）
     * - 实时对话中：每次 run.completed 会用 ev.usage.promptTokens 覆盖
     */
    contextUsedTokens: number;
    /** 上下文窗口 token 上限（来自 chat 配置 → 120_000 兜底） */
    contextWindowTokens: number;
    /** 累计 prompt tokens（费用口径：跨该 sid 所有 run 累加） */
    promptTokens: number;
    /** 累计 completion tokens */
    completionTokens: number;
    /** 累计 cached tokens（命中部分） */
    cachedTokens: number;
    /** 本会话缓存命中率；null = 无数据 */
    cacheHitRatio: number | null;
    /**
     * §Cache-diag / P1：逐次 LLM 请求的缓存命中明细（每轮覆盖率 + 断链标记）。
     *   - 用于定位"断链发生在第几次请求"
     */
    cacheHitRequests?: Array<{
      seq: number;
      at: string;
      runId: string | null;
      promptTokens: number;
      cachedTokens: number;
      cacheableTokens: number;
      coverageRatio: number | null;
      /** 上一条请求的 prompt token（null = 本会话第 1 条） */
      prevPromptTokens: number | null;
      /** 断链：命中量 < 上一条 prompt 的 20% → 前缀在早期分叉 */
      isChainBreak: boolean;
      isColdStart: boolean;
    }>;
    /**
     * 最近一次 LLM 调用的 prompt 长度（单 run 真值）
     * - null：recordCount=0（该 sid 从未跑过 run）
     */
    lastPromptTokens?: number | null;
    status: 'idle' | 'loading' | 'ready' | 'error';
    lastUpdatedAt: string | null;
    errorCode?: string | null;
  };
  /**
   * §向后兼容：旧 caller / 测试 fixture 不传 sessionDashboard 时，
   *   用 promptCost/completionCost/cachedCost 这些 deprecated 字段做兜底。
   *   下个 PR 统一清理。
   */
  /** @deprecated 实际是 prompt token 数 */
  promptCost?: number;
  /** @deprecated 实际是 completion token 数 */
  completionCost?: number;
  /** @deprecated 实际是 cached token 数 */
  cachedCost?: number;
  /** @deprecated 全局缓存命中率（dashboard v2 cacheHitSeries 最后一点） */
  cachedRatio?: number;
  /** @deprecated 当前 context %（0~1） */
  contextUsageRatio?: number;
}

const EMPTY_SESSION_DASHBOARD: NonNullable<DashboardProps['sessionDashboard']> = {
  contextUsedTokens: 0,
  contextWindowTokens: 120_000,
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  cacheHitRatio: null,
  // §C-rightpane-context-correct：最近一次 prompt 长度（无数据 → null）
  lastPromptTokens: null,
  status: 'idle',
  lastUpdatedAt: null,
  errorCode: null,
};

export function Dashboard(props: DashboardProps): ReactNode {
  // §C-rightpane-session-agg：双源融合 —— sessionDashboard 优先；缺位走老字段兜底
  const sd = props.sessionDashboard ?? null;
  const promptTokens = sd?.promptTokens ?? props.promptCost ?? 0;
  const completionTokens = sd?.completionTokens ?? props.completionCost ?? 0;
  const cachedTokens = sd?.cachedTokens ?? props.cachedCost ?? 0;
  const cacheHitRatio =
    sd?.cacheHitRatio ??
    (typeof props.cachedRatio === 'number' && props.cachedRatio > 0 ? props.cachedRatio : null);
  // §Cache-diag / P1：逐次明细（2026-11-18 拆到 PerTurnCacheHits，右栏顺序：预览 → 逐轮 → 回退点）
  const contextUsedTokens = sd?.contextUsedTokens ?? promptTokens;
  const contextWindowTokens = sd?.contextWindowTokens ?? 120_000;
  const ratio =
    contextWindowTokens > 0 ? Math.max(0, Math.min(1, contextUsedTokens / contextWindowTokens)) : 0;
  // 兼容老 props.contextUsageRatio（如果给了）
  const legacyRatio =
    typeof props.contextUsageRatio === 'number'
      ? Math.max(0, Math.min(1, props.contextUsageRatio))
      : null;
  const finalRatio = sd ? ratio : (legacyRatio ?? 0);
  const usagePct = finalRatio * 100;
  const usageState = usagePct >= 90 ? 'critical' : usagePct >= 70 ? 'warn' : 'ok';
  const status = sd?.status ?? 'idle';

  return (
    <aside className="dashboard" data-status={status}>
      {/* ── 上下文占用（数值 + 单位 + 进度条） ─────────────────────────────── */}
      <div className="dashboard-block">
        <div className="dashboard-block-head">
          <span className="dashboard-block-title">上下文</span>
          <span className="dashboard-block-meta">
            {status === 'loading' ? (
              <span className="dashboard-skeleton" aria-busy="true">
                —/—
              </span>
            ) : (
              // §ctx-line-compact：只去掉 "tokens" 这个单位词，保留数值（已用 / 上限）与百分比。
              <>
                <span className="dashboard-context-used">{formatTokens(contextUsedTokens)}</span>
                <span className="dashboard-context-sep"> / </span>
                <span className="dashboard-context-window">
                  {formatTokens(contextWindowTokens)}
                </span>
                <span className="dashboard-context-pct"> · {usagePct.toFixed(1)}%</span>
              </>
            )}
          </span>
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
        {status === 'error' ? (
          // §C-rightpane-session-agg-err：错误时显示具体错误码。
          //   关键：不显示旧的 prompt/completion/cached tokens 数字（避免误导）。
          //   常见错误：
          //   - E_NOT_READY：desktop 主进程 SQLite 还没就绪（runtime 装配未完成）
          //   - E_BAD_REQUEST：参数缺失（不该发生 —— 上游 bug）
          //   - E_INTERNAL：未知 IPC 异常
          <p className="dashboard-block-warn" role="status">
            加载失败：{props.sessionDashboard?.errorCode ?? '未知'}
            <span className="dashboard-block-warn-hint">点击左栏切回会话可重试</span>
          </p>
        ) : null}
      </div>

      {/* ── 命中率（本会话） ────────────────────────────────── */}
      <div className="dashboard-block">
        <div className="dashboard-block-head">
          <span className="dashboard-block-title">缓存命中</span>
          <span className="dashboard-block-meta dashboard-block-meta-sub">本会话</span>
        </div>
        <div className="dashboard-stat-big">
          <span className="dashboard-stat-big-num">
            {cacheHitRatio === null ? '—' : (cacheHitRatio * 100).toFixed(1)}
          </span>
          <span className="dashboard-stat-big-unit">%</span>
        </div>
      </div>

      {/* ── 费用（token 累计，单位格式化） ─────────── */}
      <div className="dashboard-block">
        <div className="dashboard-block-head">
          <span className="dashboard-block-title">费用</span>
        </div>
        <ul className="dashboard-stat-list">
          <li className="dashboard-stat-row">
            <span>提示 tokens</span>
            <span className="dashboard-stat-val" title={String(promptTokens)}>
              {formatTokens(promptTokens)}
            </span>
          </li>
          <li className="dashboard-stat-row">
            <span>命中 tokens</span>
            <span className="dashboard-stat-val jade" title={String(cachedTokens)}>
              {formatTokens(cachedTokens)}
            </span>
          </li>
          <li className="dashboard-stat-row">
            <span>补全 tokens</span>
            <span className="dashboard-stat-val" title={String(completionTokens)}>
              {formatTokens(completionTokens)}
            </span>
          </li>
        </ul>
      </div>
    </aside>
  );
}

// §C-rightpane-session-agg：测试导出兜底常量
export const DEFAULT_DASHBOARD_PROPS: DashboardProps = {
  sessionDashboard: EMPTY_SESSION_DASHBOARD,
};

/**
 * §Cache-diag / P1：逐轮命中率（2026-11-18 从 Dashboard 拆出）——
 *   右栏顺序：浏览器预览 → 逐轮命中 → 回退点；只显示最近 2 条
 *   （标题右侧保留累计次数，定位断链时仍能看到总轮数）。
 */
export function PerTurnCacheHits(props: {
  requests: NonNullable<DashboardProps['sessionDashboard']>['cacheHitRequests'];
}): ReactNode {
  const requests = props.requests ?? [];
  if (requests.length === 0) return null;
  const shown = requests.slice(-2);
  return (
    <section className="zh-right-section" data-testid="per-turn-cache-hits">
      <div className="zh-right-section-title">
        <span>逐轮命中</span>
        <span className="dashboard-block-meta dashboard-block-meta-sub">
          共 {requests.length} 次
        </span>
      </div>
      <ul className="dashboard-stat-list">
        {shown.map((p) => (
          <li className="dashboard-stat-row" key={String(p.seq)}>
            <span>
              #{p.seq}
              {p.isColdStart ? ' · 冷启动' : ''}
            </span>
            <span
              className="dashboard-stat-val"
              title={`prompt=${p.promptTokens} cached=${p.cachedTokens} cacheable=${p.cacheableTokens} prev=${p.prevPromptTokens ?? '—'}`}
            >
              覆盖 {p.coverageRatio === null ? '—' : (p.coverageRatio * 100).toFixed(1)}%{' · '}
              {p.isChainBreak
                ? '⚠ 断链'
                : p.prevPromptTokens !== null && p.prevPromptTokens > 0
                  ? `复用上轮 ${((p.cachedTokens / p.prevPromptTokens) * 100).toFixed(1)}%`
                  : '—'}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
