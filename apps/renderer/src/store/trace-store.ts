/**
 * §C+.8 — Trace domain store + reducer
 *
 *  数据源：shanhai.trace.query / get 2 channel（§19 M5-17 / ADR-0051）
 *  reducer 行为：
 *    - 'setRunId': 切 runId（query 时携带）
 *    - 'spans/set': 替换 spans 列表（query 返回）
 *    - 'setSelectedSpanId' / 'clearSelectedSpanId': 详情面板
 *    - 'setDetail' / 'clearDetail': 详情内容
 *    - 'setBusy' / 'setError'
 *    - 'reset'
 *
 *  与 task / mcp / permission / history / skills / dashboardV2 store 同型：
 *  基于 createDomainStore 范式。trace 数据扁平：runId + spans + selectedSpanId + detail。
 */
import type { SpanView } from '@shanhai/contracts';
import type { SpanDetailView } from '../app/trace.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface TraceState {
  runId: string;
  spans: readonly SpanView[];
  selectedSpanId: string | null;
  detail: SpanDetailView;
  busy: boolean;
  error: string | null;
  lastAction: string | null;
}

export const initialTraceState: TraceState = {
  runId: '',
  spans: [],
  selectedSpanId: null,
  detail: { span: null },
  busy: false,
  error: null,
  lastAction: null,
};

export type TraceAction =
  | { type: 'setRunId'; runId: string }
  | { type: 'spans/set'; spans: readonly SpanView[] }
  | { type: 'setSelectedSpanId'; id: string | null }
  | { type: 'setDetail'; detail: SpanDetailView }
  | { type: 'clearDetail' }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'reset' };

export function traceReducer(state: TraceState, action: TraceAction): TraceState {
  switch (action.type) {
    case 'reset':
      return { ...initialTraceState, lastAction: 'reset' };
    case 'setRunId':
      return { ...state, runId: action.runId, lastAction: 'setRunId' };
    case 'spans/set':
      return { ...state, spans: action.spans, lastAction: 'spans/set' };
    case 'setSelectedSpanId':
      return { ...state, selectedSpanId: action.id, lastAction: 'setSelectedSpanId' };
    case 'setDetail':
      return { ...state, detail: action.detail, lastAction: 'setDetail' };
    case 'clearDetail':
      return { ...state, detail: { span: null }, lastAction: 'clearDetail' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
  }
}

export function createTraceStore(
  reducer: (state: TraceState, action: TraceAction) => TraceState = traceReducer,
  initial: TraceState = initialTraceState,
): DomainStore<TraceState, TraceAction> {
  return createDomainStore(reducer, initial);
}
