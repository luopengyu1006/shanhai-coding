/**
 * usePermissions — 阶段 A.5
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectPermissions, type UsePermissionsResult } from './selectors.ts';

export type { UsePermissionsResult };

export function usePermissions(): UsePermissionsResult {
  return selectPermissions(requireAppContext(useAppContext(), 'usePermissions'));
}
