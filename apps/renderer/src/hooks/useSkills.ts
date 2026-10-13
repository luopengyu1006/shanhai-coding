/**
 * useSkills — 阶段 A.5
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectSkills, type UseSkillsResult } from './selectors.ts';

export type { UseSkillsResult };

export function useSkills(): UseSkillsResult {
  return selectSkills(requireAppContext(useAppContext(), 'useSkills'));
}
