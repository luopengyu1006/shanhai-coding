// L6.1.b / ADR-0036 §2.2 — baseline 对比机制
//   §19 M5-21 验收要求 Eval 扩充至 60 用例 + baseline 对比机制（回退 > 5% 阻断）+ `--baseline` CLI
//   本文件提供三个纯函数，CLI / 测试共用：
//     * `aggregateBaseline(reports)`   把 EvalReport[] 聚合为 BaselineReport
//     * `diffBaselines(base, cur, t)`  比较基线与当前报告产出 BaselineDiff
//     * `pickExitCode(diff)`          把 diff 转 exit code（0 / 2）
//
//   数据契约（v1）：
//     BaselineReport {
//       schemaVersion: 1,
//       capturedAt: ISO string,
//       commitSha: '<hex sha>' | '<unknown>',
//       byFixture: Record<fixtureId, {total, passed, rate}>,
//       byCategory: Record<category, {total, passed, rate}>,
//       total: {cases, passed, rate},
//     }
//
//   BaselineDiff {
//       baseline, current: BaselineReport,
//       regressions: Array<{scope, baselineRate, currentRate, dropPct, threshold}>,
//       pass: boolean,
//     }
//
//   设计纪律：
//     - 纯函数：fs / git / process.exit 一律外移到 baseline-io.ts 与 eval-cli.ts
//     - 浮点用整数分（rate * 10000 = basis points）避免浮点累加
//     - threshold 单位 = 百分点（5 表示 5%）
//     - dropPct = (baselineRate - currentRate) * 100（百分点，无符号表示回退幅度）
//
//   退出码约定（本工作区，与 §17.2 shanhai run 退出码表无覆盖关系）：
//     0  全绿 + 无 baseline 回退
//     1  Eval 用例失败（runner 内部标记，与 baseline 无关）
//     2  baseline 回退 > 阈值
//     3  配置错（如 mode='live' 缺 key；不属本文件）
import type { EvalReport } from './runner.ts';

export const BASELINE_SCHEMA_VERSION = 1 as const;

export interface BaselineRateSlice {
  readonly total: number;
  readonly passed: number;
  /** 0..1 范围；0 表示全失败、1 表示全绿；>1 或 <0 永不出现（assertByReport 守门）*/
  readonly rate: number;
}

export interface BaselineReport {
  readonly schemaVersion: typeof BASELINE_SCHEMA_VERSION;
  readonly capturedAt: string;
  readonly commitSha: string;
  readonly byFixture: Readonly<Record<string, BaselineRateSlice>>;
  readonly byCategory: Readonly<Record<string, BaselineRateSlice>>;
  readonly total: BaselineRateSlice;
}

export interface BaselineRegression {
  readonly scope: string;
  readonly baselineRate: number;
  readonly currentRate: number;
  /** 百分点，非负；当 dropPct > threshold 时记入 regressions */
  readonly dropPct: number;
  /** 触发本次扫描的阈值（百分点） */
  readonly threshold: number;
}

export interface BaselineDiff {
  readonly baseline: BaselineReport;
  readonly current: BaselineReport;
  readonly regressions: readonly BaselineRegression[];
  readonly pass: boolean;
}

/**
 * Aggregate EvalReport[] into a BaselineReport.
 * - 总用 0 容忍；Eval 在空 fixture 集合下不应调用本函数（CLI 守门）
 * - rate 分子分母均为 0 时返回 rate=0（按 §0.1 硬规则 9 不抛错）
 *   —— 但本函数调用前 assertReportsNonEmpty(reports) 守门
 */
export function aggregateBaseline(
  reports: readonly EvalReport[],
  opts: { capturedAt: string; commitSha: string },
): BaselineReport {
  if (reports.length === 0) {
    throw new Error('aggregateBaseline: reports must be non-empty');
  }
  const byFixture = new Map<string, { total: number; passed: number }>();
  const byCategory = new Map<string, { total: number; passed: number }>();
  let totalCases = 0;
  let totalPassed = 0;
  for (const r of reports) {
    totalCases += 1;
    if (r.passed) totalPassed += 1;
    const fx = reportFixtureId(r);
    bump(byFixture, fx, r.passed);
    bump(byCategory, r.category, r.passed);
  }
  const toSlices = (
    m: Map<string, { total: number; passed: number }>,
  ): Record<string, BaselineRateSlice> => {
    const out: Record<string, BaselineRateSlice> = {};
    for (const [k, v] of m) {
      out[k] = slice(v.total, v.passed);
    }
    return out;
  };
  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    capturedAt: opts.capturedAt,
    commitSha: opts.commitSha,
    byFixture: toSlices(byFixture),
    byCategory: toSlices(byCategory),
    total: slice(totalCases, totalPassed),
  };
}

/**
 * Compare two BaselineReports.
 *
 * @param thresholdPct 百分点，5 表示回退 >5% 触发。整数；0 表示严格相等。
 * @returns BaselineDiff；pass=false 当存在任一 scope（fixture / category / total）回退 > 阈值
 *
 * 规则：
 *   - 仅统计**两边都存在**的 scope（fixture / category）
 *   - 旧 fixture 已删 / 新 fixture 已加 → 不算回退（"不一致"另说）
 *   - total 单独算
 */
export function diffBaselines(
  baseline: BaselineReport,
  current: BaselineReport,
  thresholdPct: number,
): BaselineDiff {
  if (!Number.isFinite(thresholdPct) || thresholdPct < 0) {
    throw new Error(
      `diffBaselines: thresholdPct must be a non-negative finite number, got ${thresholdPct}`,
    );
  }
  const regressions: BaselineRegression[] = [];
  regressions.push(...diffScoping(baseline.byFixture, current.byFixture, thresholdPct, 'fixture'));
  regressions.push(
    ...diffScoping(baseline.byCategory, current.byCategory, thresholdPct, 'category'),
  );
  if (baseline.total.total > 0 && current.total.total > 0) {
    const dropPct = (baseline.total.rate - current.total.rate) * 100;
    if (dropPct > thresholdPct) {
      regressions.push({
        scope: 'total',
        baselineRate: baseline.total.rate,
        currentRate: current.total.rate,
        dropPct,
        threshold: thresholdPct,
      });
    }
  }
  return {
    baseline,
    current,
    regressions,
    pass: regressions.length === 0,
  };
}

/**
 * Iterate one dimension of slice maps (fixture / category) and surface regressions.
 * Scopes present in baseline but absent from current are skipped
 * ("new fixture" is not a regression).
 */
function diffScoping(
  baselineDim: Readonly<Record<string, BaselineRateSlice>>,
  currentDim: Readonly<Record<string, BaselineRateSlice>>,
  thresholdPct: number,
  scopeKind: 'fixture' | 'category',
): BaselineRegression[] {
  const out: BaselineRegression[] = [];
  for (const [scope, baseSlice] of Object.entries(baselineDim)) {
    const curSlice = currentDim[scope];
    if (!curSlice) continue;
    const dropPct = (baseSlice.rate - curSlice.rate) * 100;
    if (dropPct > thresholdPct) {
      out.push({
        scope: `${scopeKind}:${scope}`,
        baselineRate: baseSlice.rate,
        currentRate: curSlice.rate,
        dropPct,
        threshold: thresholdPct,
      });
    }
  }
  return out;
}

/**
 * Decide exit code from a diff.
 *   - diff.pass=true              → 0
 *   - 存在回归                   → 2
 *   - thresholdPct 参数保留       → 让 CLI 能在 1 + 2 同时触发时报 2（回退优先级 > 单测失败）
 */
export function pickExitCode(diff: BaselineDiff): 0 | 2 {
  return diff.pass ? 0 : 2;
}

function slice(total: number, passed: number): BaselineRateSlice {
  if (total < 0 || passed < 0 || passed > total) {
    throw new Error(`slice: invalid counters total=${total} passed=${passed}`);
  }
  return { total, passed, rate: total === 0 ? 0 : passed / total };
}

function bump(
  m: Map<string, { total: number; passed: number }>,
  key: string | undefined,
  passed: boolean,
): void {
  if (!key) return;
  const cur = m.get(key);
  const next = cur
    ? { total: cur.total + 1, passed: cur.passed + (passed ? 1 : 0) }
    : { total: 1, passed: passed ? 1 : 0 };
  m.set(key, next);
}

/**
 * EvalReport 本身不带 fixtureId；runner.ts 的 caseId 形如 `<fixtureId>.<n>`。
 * 这里按 "最后一个 '.' 前缀" 推断 fixtureId；不命中时归 'unknown'。
 */
function reportFixtureId(r: EvalReport): string {
  const idx = r.caseId.lastIndexOf('.');
  if (idx <= 0) return 'unknown';
  const head = r.caseId.slice(0, idx);
  return head.length > 0 ? head : 'unknown';
}
