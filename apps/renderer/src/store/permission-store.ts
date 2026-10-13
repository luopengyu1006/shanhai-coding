/**
 * §C+.4 — Permission domain store + reducer
 *
 *  数据源：shanhai.permission.rules.list / add / remove 3 channel（§19 M5-16 / ADR-0045）
 *  reducer 行为（caller invoke 后回填）：
 *    - 'list/set': 替换整个 rules 列表
 *    - 'upsert': 单条更新 / 新增（按 id）
 *    - 'remove': 按 id 删除
 *    - 'setScope': 切 scope 过滤（'all' / 'once' / 'session' / 'project' / 'global'）
 *    - 'setBusy' / 'setError': 顶层 busy / error
 *    - 'reset'
 *
 *  与 task / mcp store 同型：基于 createDomainStore 范式。
 */
import type { PermissionRuleView, PermissionScope } from '../app/permission-rules.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface PermissionState {
  rules: readonly PermissionRuleView[];
  scope: PermissionScope;
  busy: boolean;
  error: string | null;
  lastAction: string | null;
}

export const initialPermissionState: PermissionState = {
  rules: [],
  scope: 'all',
  busy: false,
  error: null,
  lastAction: null,
};

export type PermissionAction =
  | { type: 'list/set'; rules: readonly PermissionRuleView[] }
  | { type: 'upsert'; rule: PermissionRuleView }
  | { type: 'remove'; id: string }
  | { type: 'setScope'; scope: PermissionScope }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'reset' };

export function permissionReducer(
  state: PermissionState,
  action: PermissionAction,
): PermissionState {
  switch (action.type) {
    case 'reset':
      return { ...initialPermissionState, lastAction: 'reset' };
    case 'list/set':
      return { ...state, rules: action.rules, lastAction: 'list/set' };
    case 'upsert': {
      const idx = state.rules.findIndex((r) => r.id === action.rule.id);
      const next =
        idx >= 0
          ? state.rules.map((r, i) => (i === idx ? action.rule : r))
          : [...state.rules, action.rule];
      return { ...state, rules: next, lastAction: 'upsert' };
    }
    case 'remove':
      return {
        ...state,
        rules: state.rules.filter((r) => r.id !== action.id),
        lastAction: 'remove',
      };
    case 'setScope':
      return { ...state, scope: action.scope, lastAction: 'setScope' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
  }
}

export function createPermissionStore(
  reducer: (
    state: PermissionState,
    action: PermissionAction,
  ) => PermissionState = permissionReducer,
  initial: PermissionState = initialPermissionState,
): DomainStore<PermissionState, PermissionAction> {
  return createDomainStore(reducer, initial);
}
