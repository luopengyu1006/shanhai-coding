/**
 * useHistory — 阶段 C+.5 新建
 *
 *  阶段 C+.5：history 域（sessions / searchQuery / caseInsensitive / searchResult /
 *    searching / showArchived / busy / error）走 history store 投影；actions 仍走 AppProps。
 *  实现：context + history store + selector 薄壳。
 *
 *  §A.5 阶段没有 useHistory hook，session-history 数据由 main.tsx 内联 buildSessionHistoryPanelProps
 *  处理；C+.5 把这段逻辑抽到 selectHistory + useHistory 复用，但保持 main.tsx 内部
 *  buildSessionHistoryPanelProps 同步（避免一次性大改 14 个 panel）。
 */
import { useSyncExternalStore } from 'react';
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import { useHistoryStoreHandle } from '../store/use-history-store.tsx';
import { selectHistory, type UseHistoryResult } from './selectors.ts';

export type { UseHistoryResult };

export function useHistory(): UseHistoryResult {
  const ctx = requireAppContext(useAppContext(), 'useHistory');
  const store = useHistoryStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  return selectHistory(ctx, state);
}
