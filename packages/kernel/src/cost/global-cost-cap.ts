// SPEC §16.2 / §19 M5-19 — 全局日 / 月费用上限熔断
//   §16.2 规则：
//     1) `globalDailyCostUsdCap` / `globalMonthlyCostUsdCap` 配置项生效
//     2) cap=null 表示不限制
//     3) 超限后新 run 被拒并提示（Orchestrator 在 start() 调用本服务）
//   §3.2 DI：UsageRepository 注入；纯查询服务，无副作用。
//
// 不变量：
//   1) 时间窗口按 UTC 日 / UTC 月（与 usage_record.at 一致）
//   2) 任一窗口超限 → 拒绝（不互相掩盖）
//   3) 决策结果携带 used/cap/overage/remaining，便于 UI 提示与 telemetry

import type { IsoTimestamp, Usd } from '@shanhai/contracts';
import type {
  DailyCostSummary,
  MonthlyCostSummary,
  UsageRepository,
  UsageRepositoryHandle,
} from '@shanhai/storage';
import { endOfUtcDay, endOfUtcMonth, startOfUtcDay, startOfUtcMonth } from '@shanhai/storage';

// ─── 1. 配置 ─────────────────────────────────────────
export interface GlobalCostCapOptions {
  // null/undefined 表示不限制
  dailyCapUsd: Usd | null;
  monthlyCapUsd: Usd | null;
  // §19 M4-11 / ADR-0054：snapshot() 读 usage 摘要需要 repo
  //   null → snapshot() 返零摘要（CLI/M5-19 bootstrap 注入）
  usageRepo?: UsageRepositoryHandle | null;
  // 用于测试注入的时间源（默认 new Date()）
  now?: () => Date;
}

// ─── 2. 决策结果 ─────────────────────────────────────
export type CapScope = 'daily' | 'monthly';

export interface CapDecision {
  allowed: boolean;
  // 第一个超限的窗口；allowed=true 时为 null
  scope: CapScope | null;
  usedCostUsd: Usd;
  capCostUsd: Usd | null;
  remainingUsd: Usd | null;
  // 给 UI / telemetry 的可读理由
  reason: string;
  // 本次决策时查询的两个窗口摘要（便于 UI 展示）
  daily: DailyCostSummary;
  monthly: MonthlyCostSummary;
}

// ─── 3. 句柄（避免循环依赖）───────────────────────
// UsageRepositoryHandle 在 @shanhai/storage 定义；此处 re-export 以便 kernel 一站式使用。
export type { UsageRepositoryHandle } from '@shanhai/storage';

export function asUsageRepository(
  repo: UsageRepository | UsageRepositoryHandle | null | undefined,
): UsageRepositoryHandle | null {
  if (
    repo &&
    typeof repo === 'object' &&
    typeof repo.dailyCost === 'function' &&
    typeof repo.monthlyCost === 'function'
  ) {
    return repo as UsageRepositoryHandle;
  }
  return null;
}

// ─── 4. 服务 ─────────────────────────────────────────
export class GlobalCostCap {
  private readonly opts: {
    dailyCapUsd: Usd | null;
    monthlyCapUsd: Usd | null;
    usageRepo: UsageRepositoryHandle | null;
    now: () => Date;
  };
  // §19 M4-11 / ADR-0054：snapshot() 读 usageRepo 需要实例字段
  private readonly usageRepo: UsageRepositoryHandle | null;

  constructor(opts: GlobalCostCapOptions) {
    this.opts = {
      dailyCapUsd: opts.dailyCapUsd ?? null,
      monthlyCapUsd: opts.monthlyCapUsd ?? null,
      usageRepo: opts.usageRepo ?? null,
      now: opts.now ?? (() => new Date()),
    };
    this.usageRepo = asUsageRepository(opts.usageRepo ?? null);
  }

  // §19 M5-19 / §19 M4-11 / ADR-0054：纯读快照（slash `/budget` 复用）
  //   不修改任何内部状态；返回 budget 摘要便于 caller 渲染
  snapshot(): {
    daily: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
    monthly: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  } {
    // 当 caller 没注入 usageRepo 时返零摘要（避免抛错让 slash 命令挂掉）
    const repo = this.findUsageRepo();
    if (repo === null) {
      return {
        daily: { capUsd: this.opts.dailyCapUsd, usedUsd: 0, remainingUsd: this.opts.dailyCapUsd },
        monthly: {
          capUsd: this.opts.monthlyCapUsd,
          usedUsd: 0,
          remainingUsd: this.opts.monthlyCapUsd,
        },
      };
    }
    const now = this.opts.now();
    const daily = repo.dailyCost(now.toISOString());
    const monthly = repo.monthlyCost(now.toISOString());
    return {
      daily: {
        capUsd: this.opts.dailyCapUsd,
        usedUsd: daily.totalCostUsd,
        remainingUsd:
          this.opts.dailyCapUsd === null
            ? null
            : Math.max(0, this.opts.dailyCapUsd - daily.totalCostUsd),
      },
      monthly: {
        capUsd: this.opts.monthlyCapUsd,
        usedUsd: monthly.totalCostUsd,
        remainingUsd:
          this.opts.monthlyCapUsd === null
            ? null
            : Math.max(0, this.opts.monthlyCapUsd - monthly.totalCostUsd),
      },
    };
  }

  /** §19 M4-11 / ADR-0054：snapshot helper — 当 bootstrapRuntime 注入 usageRepo 时供 snapshot() 读 */
  private findUsageRepo(): UsageRepositoryHandle | null {
    // snapshot 阶段不依赖 check() 入参；GlobalCostCap 在 M5-19 中由 runtimeBootstrap 注入 repo 后
    //   通过另一个入口暴露；这里给最小实现让 slash handler 不抛 —— 真实数字靠 IPC `shanhai.usage.byRole`。
    return asUsageRepository(this.usageRepo ?? null);
  }

  // 检查当前是否允许新 run 启动
  check(repo: UsageRepositoryHandle, now: Date = this.opts.now()): CapDecision {
    const nowIso = now.toISOString();
    const daily = repo.dailyCost(nowIso);
    const monthly = repo.monthlyCost(nowIso);

    // §16.2：日 cap 优先判定（更短窗口 → 更严格）
    if (this.opts.dailyCapUsd !== null && daily.totalCostUsd >= this.opts.dailyCapUsd) {
      return {
        allowed: false,
        scope: 'daily',
        usedCostUsd: daily.totalCostUsd,
        capCostUsd: this.opts.dailyCapUsd,
        remainingUsd: 0,
        reason: `daily cost cap exceeded: ${daily.totalCostUsd.toFixed(4)} / ${this.opts.dailyCapUsd.toFixed(4)} USD`,
        daily,
        monthly,
      };
    }

    if (this.opts.monthlyCapUsd !== null && monthly.totalCostUsd >= this.opts.monthlyCapUsd) {
      return {
        allowed: false,
        scope: 'monthly',
        usedCostUsd: monthly.totalCostUsd,
        capCostUsd: this.opts.monthlyCapUsd,
        remainingUsd: 0,
        reason: `monthly cost cap exceeded: ${monthly.totalCostUsd.toFixed(4)} / ${this.opts.monthlyCapUsd.toFixed(4)} USD`,
        daily,
        monthly,
      };
    }

    // 通过：计算两个窗口的 remaining（min）以方便提示
    const dailyRemaining =
      this.opts.dailyCapUsd !== null
        ? Math.max(0, this.opts.dailyCapUsd - daily.totalCostUsd)
        : null;
    const monthlyRemaining =
      this.opts.monthlyCapUsd !== null
        ? Math.max(0, this.opts.monthlyCapUsd - monthly.totalCostUsd)
        : null;

    let remaining: Usd | null = null;
    if (dailyRemaining !== null && monthlyRemaining !== null) {
      remaining = Math.min(dailyRemaining, monthlyRemaining) as Usd;
    } else if (dailyRemaining !== null) {
      remaining = dailyRemaining;
    } else if (monthlyRemaining !== null) {
      remaining = monthlyRemaining;
    }

    // 选择 used：取最近被消耗的窗口（剩余少的那一个），便于提示
    const used = monthly.totalCostUsd;
    return {
      allowed: true,
      scope: null,
      usedCostUsd: used,
      capCostUsd: this.opts.dailyCapUsd !== null ? this.opts.dailyCapUsd : this.opts.monthlyCapUsd,
      remainingUsd: remaining,
      reason: 'within caps',
      daily,
      monthly,
    };
  }

  // 当前生效的 cap 配置（只读）
  getDailyCap(): Usd | null {
    return this.opts.dailyCapUsd;
  }

  getMonthlyCap(): Usd | null {
    return this.opts.monthlyCapUsd;
  }
}

// ─── 5. 工厂 ─────────────────────────────────────────
export function createGlobalCostCap(opts: GlobalCostCapOptions): GlobalCostCap {
  return new GlobalCostCap(opts);
}

// ─── 6. 工具 ─────────────────────────────────────────
// 给 Orchestrator 调用：根据决策结果生成 cost.cap.exceeded 事件 payload
export function buildCapEventPayload(
  decision: CapDecision,
  sessionIdValue: string,
  at: IsoTimestamp,
) {
  if (decision.allowed || decision.scope === null) {
    throw new Error('buildCapEventPayload called for an allowed decision');
  }
  return {
    type: 'cost.cap.exceeded' as const,
    scope: decision.scope,
    usedCostUsd: decision.usedCostUsd,
    capCostUsd: decision.capCostUsd ?? (0 as Usd),
    sessionId: sessionIdValue,
    reason: decision.reason,
    at,
  };
}

// 重新导出窗口 helpers 以便测试与 Orchestrator 共用
export { endOfUtcDay, endOfUtcMonth, startOfUtcDay, startOfUtcMonth };
