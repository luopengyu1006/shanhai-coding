/**
 * useTracePanelProps — 阶段 C+.8 / §P1 升级（ADR-0082）
 *
 *  阶段 C+.8：trace 域（runId / spans / selectedSpanId / detail / busy / error）走 trace store
 *    投影；actions 仍走 AppProps。
 *
 *  §P1 / ADR-0082：
 *    - nullable context + nullable store；store=null 退化到 props-only 投影。
 *    - actions 不强制 NOOP 兜底（caller 必传，selector.actions 透传）
 *
 *  投影字段：visible / runId / spans / detail / selectedSpanId / busy / error
 *    + 4 个 action（onRunIdChange / onRefresh / onSelectSpan / onCloseDetail）
 */
import { useSyncExternalStore } from 'react';
import type { AppProps } from '../../main.tsx';
import { useTraceStoreHandle } from '../../store/use-trace-store.tsx';
import { useAppContext } from '../context.tsx';
import { selectTrace } from '../selectors.ts';

export function useTracePanelProps(props: AppProps) {
  const ctx = useAppContext();
  const store = useTraceStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, error, actions } = selectTrace(ctx ?? props, state);
  return {
    visible: props.onRefreshTrace !== undefined,
    runId: data.runId,
    spans: data.spans,
    detail: data.detail,
    selectedSpanId: data.selectedSpanId,
    busy,
    error,
    onRunIdChange: (value: string) => actions.onRunIdChange?.(value),
    onRefresh: () => actions.onRefresh?.(),
    onSelectSpan: (id: string | null) => actions.onSelectSpan?.(id),
    onCloseDetail: () => actions.onCloseDetail?.(),
  };
}
