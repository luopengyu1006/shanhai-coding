/**
 * useSkillsCatalogPanelProps — 阶段 C+.6 / §P1 升级（ADR-0082）
 *
 *  阶段 C+.6：skills 域（catalog / originFilter / totalCount / activatedCount / busy / error）
 *    走 skills store 投影；actions 仍走 AppProps。
 *
 *  §P1 / ADR-0082：
 *    - nullable context + nullable store；store=null 退化到 props-only 投影。
 *
 *  投影字段：visible / originFilter / skills / totalCount / activatedCount / busy / error
 *    + 3 个 action（onChangeOriginFilter / onActivate / onDeactivate）
 *    + §19 M4-09 修复：2 个 action（onDisable / onEnable）
 */
import { useSyncExternalStore } from 'react';
import type { SkillsOriginFilter } from '../../app/skills-catalog.tsx';
import type { AppProps } from '../../main.tsx';
import { useSkillsStoreHandle } from '../../store/use-skills-store.tsx';
import { selectSkills } from '../selectors.ts';

export function useSkillsCatalogPanelProps(props: AppProps) {
  const store = useSkillsStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  // 数据走 store 投影；动作必须取当前 AppProps（Option C：已移除 AppProvider /
  // useAppContext，所有 panel hook 统一「数据 store / 动作 props」）。
  const { data, busy, error, actions } = selectSkills(props, state);
  return {
    visible: props.onActivateSkill !== undefined,
    originFilter: data.originFilter,
    skills: data.catalog,
    totalCount: data.totalCount,
    activatedCount: data.activatedCount,
    busy,
    error,
    onChangeOriginFilter: (next: SkillsOriginFilter) => actions.onChangeOriginFilter?.(next),
    onActivate: (name: string) => actions.onActivate?.(name),
    onDeactivate: (name: string) => actions.onDeactivate?.(name),
    onDisable: (name: string) => actions.onDisable?.(name),
    onEnable: (name: string) => actions.onEnable?.(name),
    ...(props.onReloadSkills ? { onReload: () => props.onReloadSkills?.() } : {}),
  };
}
