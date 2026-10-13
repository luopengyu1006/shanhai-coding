/**
 * useTrace — 阶段 A.5
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectTrace, type UseTraceResult } from './selectors.ts';

export type { UseTraceResult };

export function useTrace(): UseTraceResult {
  return selectTrace(requireAppContext(useAppContext(), 'useTrace'));
}
