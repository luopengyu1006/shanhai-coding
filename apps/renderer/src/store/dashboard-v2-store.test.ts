/**
 * §C+.7 — Dashboard v2 reducer + 投影单测
 *   - dashboardV2Reducer 全部 4 action
 *   - applyStoreToProps dashboard v2 域：覆盖 / fallback / 不可变
 *   - selectDashboard 双参形态
 */

import type {
  BudgetStatusView,
  CacheHitPointView,
  UsageByModelRowView,
  UsageByRoleRowView,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { AppProps } from '../main.tsx';
import {
  type DashboardV2State,
  dashboardV2Reducer,
  initialDashboardV2State,
} from './dashboard-v2-store.ts';
import { applyStoreToProps } from './store-to-props.ts';

function makeByRole(): UsageByRoleRowView {
  return {
    role: 'planner',
    totalCostUsd: 0.42,
    totalPromptTokens: 1000,
    totalCompletionTokens: 200,
    totalCachedTokens: 500,
    callCount: 10,
  };
}
function makeByModel(): UsageByModelRowView {
  return {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    totalCostUsd: 1.49,
    totalPromptTokens: 5000,
    totalCompletionTokens: 1000,
    totalCachedTokens: 2000,
    callCount: 40,
  };
}
function makeCache(): CacheHitPointView {
  return { date: '2026-10-12', totalPromptTokens: 5000, totalCachedTokens: 2000, hitRatio: 0.4 };
}
function makeBudget(): BudgetStatusView {
  return {
    allowed: true,
    scope: null,
    usedCostUsd: 1.49,
    capCostUsd: 10,
    remainingUsd: 8.51,
    reason: 'within budget',
    dailyUsedCostUsd: 1.49,
    dailyCapCostUsd: 10,
    monthlyUsedCostUsd: 18.7,
    monthlyCapCostUsd: 200,
    asOfIsoTimestamp: '2026-10-12T10:30:00.000Z',
  };
}

describe('dashboardV2Reducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: DashboardV2State = {
      ...initialDashboardV2State,
      busy: true,
      scope: 'month',
    };
    const next = dashboardV2Reducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.scope).toBe('today');
    expect(next.lastAction).toBe('reset');
  });
});

describe('dashboardV2Reducer — data/set / setScope', () => {
  it('data/set 完整替换 5 字段（byRole / byModel / cache / budget / scope）', () => {
    const budget = makeBudget();
    const s = dashboardV2Reducer(initialDashboardV2State, {
      type: 'data/set',
      scope: 'month',
      byRole: [makeByRole()],
      byModel: [makeByModel()],
      cacheHitSeries: [makeCache()],
      budgetStatus: budget,
    });
    expect(s.scope).toBe('month');
    expect(s.byRole.length).toBe(1);
    expect(s.byModel.length).toBe(1);
    expect(s.cacheHitSeries.length).toBe(1);
    expect(s.budgetStatus?.usedCostUsd).toBe(1.49);
    expect(s.busy).toBe(false); // data/set 隐式清 busy
    expect(s.error).toBeNull();
    expect(s.lastAction).toBe('data/set');
  });

  it('data/set 不传 scope → 保留原 scope', () => {
    let s = dashboardV2Reducer(initialDashboardV2State, {
      type: 'setScope',
      scope: 'all',
    });
    s = dashboardV2Reducer(s, {
      type: 'data/set',
      byRole: [makeByRole()],
      byModel: [makeByModel()],
      cacheHitSeries: [makeCache()],
      budgetStatus: makeBudget(),
    });
    expect(s.scope).toBe('all');
  });

  it('setScope 3 档', () => {
    let s = initialDashboardV2State;
    for (const scope of ['today', 'month', 'all'] as const) {
      s = dashboardV2Reducer(s, { type: 'setScope', scope });
      expect(s.scope).toBe(scope);
    }
  });
});

describe('dashboardV2Reducer — setBusy / setError', () => {
  it('setBusy / setError', () => {
    let s = dashboardV2Reducer(initialDashboardV2State, { type: 'setBusy', busy: true });
    s = dashboardV2Reducer(s, { type: 'setError', error: 'e' });
    expect(s.busy).toBe(true);
    expect(s.error).toBe('e');
  });
});

describe('applyStoreToProps — dashboard v2 域', () => {
  function makeBaseProps(): AppProps {
    return {
      sessions: [],
      activeSessionId: null,
      busy: false,
      yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
      dashboard: {
        contextUsageRatio: 0,
        cachedRatio: 0,
        promptCost: 0,
        completionCost: 0,
        cachedCost: 0,
        totalCost: 0,
      },
      messages: [],
      tools: [],
      pendingPermission: null,
      dashboardV2: {
        scope: 'today',
        byRole: [],
        byModel: [],
        cacheHitSeries: [],
        budgetStatus: {
          allowed: true,
          scope: null,
          usedCostUsd: 0,
          capCostUsd: null,
          remainingUsd: null,
          reason: 'seed',
          dailyUsedCostUsd: 0,
          dailyCapCostUsd: null,
          monthlyUsedCostUsd: 0,
          monthlyCapCostUsd: null,
          asOfIsoTimestamp: '2026-10-12T00:00:00.000Z',
        },
        busy: false,
        error: null,
      },
      onSend: () => undefined,
      onInterrupt: () => undefined,
      onDecidePermission: () => undefined,
      onSelectSession: () => undefined,
      onCreateSession: () => undefined,
    };
  }

  it('dashboardV2Store=null → dashboardV2 保持 base（fallback）', () => {
    const base = makeBaseProps();
    const merged = applyStoreToProps(base, null, null, null, null, null, null, null);
    expect(merged.dashboardV2?.scope).toBe('today');
    expect(merged.dashboardV2?.busy).toBe(false);
  });

  it('dashboardV2Store 提供 byRole → 投影到 dashboardV2.byRole', () => {
    const base = makeBaseProps();
    const ds: DashboardV2State = {
      ...initialDashboardV2State,
      scope: 'month',
      byRole: [makeByRole()],
      byModel: [makeByModel()],
      cacheHitSeries: [makeCache()],
      budgetStatus: makeBudget(),
    };
    const merged = applyStoreToProps(base, null, null, null, null, null, null, ds);
    expect(merged.dashboardV2?.scope).toBe('month');
    const v2 = merged.dashboardV2;
    expect(v2?.byRole).toHaveLength(1);
    expect(v2?.byModel).toHaveLength(1);
    expect(v2?.cacheHitSeries).toHaveLength(1);
  });

  it('dashboardV2Store 提供 budgetStatus → 投影', () => {
    const base = makeBaseProps();
    const budget = makeBudget();
    const ds: DashboardV2State = {
      ...initialDashboardV2State,
      byRole: [],
      byModel: [],
      cacheHitSeries: [],
      budgetStatus: budget,
    };
    const merged = applyStoreToProps(base, null, null, null, null, null, null, ds);
    const v2 = merged.dashboardV2;
    if (!v2?.budgetStatus) throw new Error('expected budgetStatus');
    expect((v2.budgetStatus as { usedCostUsd: number }).usedCostUsd).toBe(1.49);
  });

  it('dashboardV2Store 完全空（仅 busy=true） → 不覆盖 dashboardV2（保持 base）', () => {
    const base = makeBaseProps();
    const ds: DashboardV2State = { ...initialDashboardV2State, busy: true };
    const merged = applyStoreToProps(base, null, null, null, null, null, null, ds);
    // busy 不投影（dashboardV2.busy 在投影逻辑里由 store.data.set 清零；
    //   单设 setBusy 不会触发 dashboardV2 整体覆盖）；保持 base
    expect(merged.dashboardV2?.scope).toBe('today');
  });

  it('不可变：原 props 不被修改', () => {
    const base = makeBaseProps();
    const snapshot = JSON.stringify(base);
    const ds: DashboardV2State = {
      ...initialDashboardV2State,
      byRole: [makeByRole()],
      byModel: [makeByModel()],
      cacheHitSeries: [makeCache()],
      budgetStatus: makeBudget(),
    };
    applyStoreToProps(base, null, null, null, null, null, null, ds);
    expect(JSON.stringify(base)).toBe(snapshot);
  });
});
