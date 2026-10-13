/**
 * §C+.7 — Dashboard v2 domain store + reducer
 *
 *  数据源：shanhai.usage.byRole / byModel / cacheHitSeries / budgetStatus 4 channel
 *    （§19 M5-18 / ADR-0048）。
 *  reducer 行为：
 *    - 'data/set': 同时替换 scope / byRole / byModel / cacheHitSeries / budgetStatus（一次
 *      完整的 dashboard 数据刷新）
 *    - 'setScope': 切时间窗口（'today' / 'month' / 'all'）
 *    - 'setBusy' / 'setError'
 *    - 'reset'
 *
 *  与 task / mcp / permission / history / skills store 同型：基于 createDomainStore 范式。
 *  dashboard v2 数据扁平：5 个视图字段 + busy + error；不需要 nested 结构。
 */

import type {
  BudgetStatusView,
  CacheHitPointView,
  UsageByModelRowView,
  UsageByRoleRowView,
} from '@shanhai/contracts';
import type { DashboardScope } from '../app/dashboard-v2.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface DashboardV2State {
  scope: DashboardScope;
  byRole: readonly UsageByRoleRowView[];
  byModel: readonly UsageByModelRowView[];
  cacheHitSeries: readonly CacheHitPointView[];
  budgetStatus: BudgetStatusView | null;
  busy: boolean;
  error: string | null;
  lastAction: string | null;
}

export const initialDashboardV2State: DashboardV2State = {
  scope: 'today',
  byRole: [],
  byModel: [],
  cacheHitSeries: [],
  budgetStatus: null,
  busy: false,
  error: null,
  lastAction: null,
};

export type DashboardV2Action =
  | {
      type: 'data/set';
      scope?: DashboardScope;
      byRole: readonly UsageByRoleRowView[];
      byModel: readonly UsageByModelRowView[];
      cacheHitSeries: readonly CacheHitPointView[];
      budgetStatus: BudgetStatusView;
    }
  | { type: 'setScope'; scope: DashboardScope }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'reset' };

export function dashboardV2Reducer(
  state: DashboardV2State,
  action: DashboardV2Action,
): DashboardV2State {
  switch (action.type) {
    case 'reset':
      return { ...initialDashboardV2State, lastAction: 'reset' };
    case 'data/set':
      return {
        ...state,
        scope: action.scope ?? state.scope,
        byRole: action.byRole,
        byModel: action.byModel,
        cacheHitSeries: action.cacheHitSeries,
        budgetStatus: action.budgetStatus,
        busy: false,
        error: null,
        lastAction: 'data/set',
      };
    case 'setScope':
      return { ...state, scope: action.scope, lastAction: 'setScope' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
  }
}

export function createDashboardV2Store(
  reducer: (
    state: DashboardV2State,
    action: DashboardV2Action,
  ) => DashboardV2State = dashboardV2Reducer,
  initial: DashboardV2State = initialDashboardV2State,
): DomainStore<DashboardV2State, DashboardV2Action> {
  return createDomainStore(reducer, initial);
}
