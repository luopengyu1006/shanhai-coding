/**
 * usePermissions — 阶段 A.5 / C+.4 升级
 *
 *  阶段 C+.4：permission 域（rules / scope / busy / error）走 permission store 投影；
 *    pendingPermission + actions 仍走 AppProps。
 */
import { useSyncExternalStore } from 'react';
import { usePermissionStoreHandle } from '../store/use-permission-store.tsx';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { selectPermissions, type UsePermissionsResult } from './selectors.ts';

export type { UsePermissionsResult };

export function usePermissions(): UsePermissionsResult {
  const ctx = requireAppContext(useAppContext(), 'usePermissions');
  // §C+.4：permission 域订阅 permission store；store=null 走 fallback
  const store = usePermissionStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectPermissions(ctx, state);
}
