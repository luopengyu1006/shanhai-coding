/**
 * §C-rightpane-session-agg — token 数值格式化 helper
 *
 *  设计要点：
 *    - 与用户最终看到单位的语义对齐（不是 USD，是 token）
 *    - < 1k 显示原数；>= 1k 用 k；>= 1M 用 M
 *    - 千分位超过 1 万时去掉小数，避免 12,300 看起来"很精确但其实是 12k"
 *    - 不显示单位（单位由 caller 拼接 "tokens" 之类），便于 i18n
 *
 *  边界：
 *    - 负数 / NaN → '0'（兜底，右栏必须显示稳定字符）
 *    - null / undefined → '—'（占位，与 UI 的 loading 语义对齐）
 */

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n < 0) return '0';
  if (n < 1_000) return `${Math.round(n)}`;
  if (n < 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

/**
 * §C-rightpane-session-agg：百分比格式化（0~1 → 0.0% ~ 100.0%）
 *   - null → '—'（占位）
 *   - 0 → '0.0%' / 1 → '100.0%'
 */
export function formatPercent(ratio: number | null, digits = 1): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}
