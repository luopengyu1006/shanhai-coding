/**
 * useSkills — 阶段 A.5 / C+.6 升级
 *
 *  阶段 C+.6：skills 域（catalog / originFilter / counts / busy / error）走 skills store 投影；
 *    actions 仍走 AppProps。
 */
import { useSyncExternalStore } from 'react';
import { useSkillsStoreHandle } from '../store/use-skills-store.tsx';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectSkills, type UseSkillsResult } from './selectors.ts';

export type { UseSkillsResult };

export function useSkills(): UseSkillsResult {
  const ctx = requireAppContext(useAppContext(), 'useSkills');
  // §C+.6：skills 域订阅 skills store；store=null 走 fallback
  const store = useSkillsStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectSkills(ctx, state);
}
