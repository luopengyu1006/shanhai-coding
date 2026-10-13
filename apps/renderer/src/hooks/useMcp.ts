/**
 * useMcp — 阶段 A.5
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectMcp, type UseMcpResult } from './selectors.ts';

export type { UseMcpResult };

export function useMcp(): UseMcpResult {
  return selectMcp(requireAppContext(useAppContext(), 'useMcp'));
}
