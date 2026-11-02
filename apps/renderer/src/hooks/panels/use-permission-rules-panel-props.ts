/**
 * usePermissionRulesPanelProps — 阶段 C+.4 / §P1 升级（ADR-0082）
 *
 *  阶段 C+.4：permission 域（rules / scope / busy / error）走 permission store 投影；
 *    actions 仍走 AppProps。
 *
 *  §P1 / ADR-0082：
 *    - nullable context + nullable store；store=null 退化到 props-only 投影。
 *    - visible 仅在 caller 传了 onRemovePermissionRule 时为 true —— 旧 caller（未接
 *      guard store）不渲染新面板，向后兼容。
 *
 *  投影字段：visible / rules / scope / busy / error
 *    + 2 个 action（onFilterChange / onRemove）
 */
import { useSyncExternalStore } from 'react';
import type { AppProps } from '../../main.tsx';
import { usePermissionStoreHandle } from '../../store/use-permission-store.tsx';
import { useAppContext } from '../context.tsx';
import { selectPermissions } from '../selectors.ts';

const NOOP_PERMISSION = (): void => undefined;

export function usePermissionRulesPanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = usePermissionStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectPermissions(ctx ?? props, state);
  return {
    visible: props.onRemovePermissionRule !== undefined,
    rules: data.rules,
    scope: data.scope,
    ...(data.mode !== undefined ? { mode: data.mode } : {}),
    busy,
    error,
    onFilterChange: actions.onFilter ?? NOOP_PERMISSION,
    onRemove: actions.onRemove ?? NOOP_PERMISSION,
    ...(actions.onModeChange !== undefined ? { onModeChange: actions.onModeChange } : {}),
  };
}
