/**
 * useSessionHistoryPanelProps — 阶段 C+.5 升级（ADR-0082）
 *
 *  阶段 C+.5：history 域（sessions / selectedId / searchQuery / caseInsensitive /
 *    searching / showArchived / searchResult / busy / error）走 history store 投影；
 *    actions 仍走 AppProps。
 *
 *  ADR-0082：
 *    - nullable context + nullable store；store=null 退化到 props-only 投影
 *      （与重构前 buildSessionHistoryPanelProps 等价）。
 *    - 这是 panel hook 范式的**原始模板**——其它 5 个 panel hook 在 v1.82 §P1 阶段
 *      都按这个模式重写。
 *
 *  投影字段：visible / sessions / selectedId / busy / error
 *    + 7 个查询状态字段（searchQuery / caseInsensitive / searching / showArchived / searchResult）
 *    + 10 个 action callback（onToggleShowArchived / onRefresh / onSelect / onExport /
 *      onArchiveToggle / onSetTags / onSearchQuery / onToggleCaseInsensitive /
 *      onSearchSubmit / onSearchClear）
 */
import { useSyncExternalStore } from 'react';
import type { AppProps } from '../../main.tsx';
import { useHistoryStoreHandle } from '../../store/use-history-store.tsx';
import { useAppContext } from '../context.tsx';
import { selectHistory } from '../selectors.ts';

export function useSessionHistoryPanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = useHistoryStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectHistory(ctx ?? props, state);
  return {
    visible: props.onExportHistorySession !== undefined,
    sessions: data.sessions,
    selectedId: data.selectedId,
    busy,
    error,
    searchQuery: data.searchQuery,
    caseInsensitive: data.caseInsensitive,
    searching: data.searching,
    showArchived: data.showArchived,
    searchResult: data.searchResult,
    onToggleShowArchived: actions.onToggleShowArchived,
    onRefresh: actions.onRefresh,
    onSelect: actions.onSelect,
    onExport: actions.onExport,
    onArchiveToggle: actions.onArchiveToggle,
    onSetTags: actions.onSetTags,
    onSearchQuery: actions.onSearchQuery,
    onToggleCaseInsensitive: actions.onToggleCaseInsensitive,
    onSearchSubmit: actions.onSearchSubmit,
    onSearchClear: actions.onSearchClear,
  };
}
