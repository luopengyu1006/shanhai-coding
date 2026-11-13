/**
 * §C+.6 — Skills domain store + reducer
 *
 *  数据源：shanhai.skills.catalog / activate / deactivate 3 channel（§19 M4-09 / ADR-0052）
 *  reducer 行为：
 *    - 'catalog/set': 替换 skills 列表（同时重算 totalCount / activatedCount）
 *    - 'setActivated': 按 name 切 activated 标志（true / false）
 *    - 'setDisabled': 按 name 切 disabled 标志（true / false；禁用优先于激活）
 *    - 'setOriginFilter': 切 origin 过滤（'all' / 4 档 origin）
 *    - 'setBusy' / 'setError'
 *    - 'reset'
 *
 *  与 task / mcp / permission / history store 同型：基于 createDomainStore 范式。
 *  skills 数据扁平：单一 skills 列表 + origin 过滤 + activated 标志；
 *  不需要 nested 结构（不像 mcp / history 的 toolsByServer / searchResult）。
 */
import type { SkillCatalogView, SkillsOriginFilter } from '../app/skills-catalog.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface SkillsState {
  skills: readonly SkillCatalogView[];
  originFilter: SkillsOriginFilter;
  busy: boolean;
  error: string | null;
  lastAction: string | null;
}

export const initialSkillsState: SkillsState = {
  skills: [],
  originFilter: 'all',
  busy: false,
  error: null,
  lastAction: null,
};

export type SkillsAction =
  | { type: 'catalog/set'; skills: readonly SkillCatalogView[] }
  | { type: 'setActivated'; name: string; activated: boolean }
  | { type: 'setDisabled'; name: string; disabled: boolean }
  | { type: 'setOriginFilter'; filter: SkillsOriginFilter }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'reset' };

export function skillsReducer(state: SkillsState, action: SkillsAction): SkillsState {
  switch (action.type) {
    case 'reset':
      return { ...initialSkillsState, lastAction: 'reset' };
    case 'catalog/set':
      return { ...state, skills: action.skills, lastAction: 'catalog/set' };
    case 'setActivated': {
      const next = state.skills.map((s) =>
        s.name === action.name ? { ...s, activated: action.activated } : s,
      );
      return { ...state, skills: next, lastAction: 'setActivated' };
    }
    case 'setDisabled': {
      // §19 M4-09 修复：禁用优先于激活 —— 禁用时同步清掉 activated
      const next = state.skills.map((s) =>
        s.name === action.name
          ? {
              ...s,
              disabled: action.disabled,
              ...(action.disabled ? { activated: false } : {}),
            }
          : s,
      );
      return { ...state, skills: next, lastAction: 'setDisabled' };
    }
    case 'setOriginFilter':
      return { ...state, originFilter: action.filter, lastAction: 'setOriginFilter' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
  }
}

export function createSkillsStore(
  reducer: (state: SkillsState, action: SkillsAction) => SkillsState = skillsReducer,
  initial: SkillsState = initialSkillsState,
): DomainStore<SkillsState, SkillsAction> {
  return createDomainStore(reducer, initial);
}
