/**
 * §C+.8 — Trace reducer + 投影单测
 *   - traceReducer 全部 8 action
 *   - applyStoreToProps trace 域：覆盖 / fallback / 不可变
 *   - selectTrace 双参形态
 */

import type { SpanView } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { SpanDetailView } from '../app/trace.tsx';
import type { AppProps } from '../main.tsx';
import { applyStoreToProps } from './store-to-props.ts';
import { initialTraceState, type TraceState, traceReducer } from './trace-store.ts';

function makeSpan(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'span-1',
    parentId: null,
    traceId: 'trace-1',
    name: 'bootstrap',
    kind: 'internal',
    startedAt: '2026-10-12T10:30:00.000Z',
    durationMs: 100,
    status: 'ok',
    tokens: null,
    costUsd: null,
    sessionId: null,
    runId: null,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<SpanDetailView> = {}): SpanDetailView {
  return {
    span: {
      id: 'span-1',
      parentId: null,
      traceId: 'trace-1',
      name: 'bootstrap',
      kind: 'internal',
      startedAt: '2026-10-12T10:30:00.000Z',
      durationMs: 100,
      status: 'ok',
      attrs: {},
      tokens: null,
      costUsd: null,
      events: [],
      sessionId: null,
      runId: null,
    },
    ...overrides,
  };
}

describe('traceReducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: TraceState = {
      ...initialTraceState,
      busy: true,
      runId: 'r1',
      spans: [makeSpan()],
    };
    const next = traceReducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.runId).toBe('');
    expect(next.spans.length).toBe(0);
    expect(next.lastAction).toBe('reset');
  });
});

describe('traceReducer — setRunId / spans/set / selectedSpanId', () => {
  it('setRunId 切 runId', () => {
    const s = traceReducer(initialTraceState, { type: 'setRunId', runId: 'r1' });
    expect(s.runId).toBe('r1');
  });

  it('spans/set 替换 spans', () => {
    const s = traceReducer(initialTraceState, {
      type: 'spans/set',
      spans: [makeSpan({ id: 's1' }), makeSpan({ id: 's2' })],
    });
    expect(s.spans.length).toBe(2);
    expect(s.lastAction).toBe('spans/set');
  });

  it('setSelectedSpanId 切 selected', () => {
    const s = traceReducer(initialTraceState, { type: 'setSelectedSpanId', id: 's1' });
    expect(s.selectedSpanId).toBe('s1');
  });

  it('setSelectedSpanId null 清', () => {
    const s1 = traceReducer(initialTraceState, { type: 'setSelectedSpanId', id: 's1' });
    const s2 = traceReducer(s1, { type: 'setSelectedSpanId', id: null });
    expect(s2.selectedSpanId).toBeNull();
  });
});

describe('traceReducer — setDetail / clearDetail / setBusy / setError', () => {
  it('setDetail 替换 detail', () => {
    const d = makeDetail();
    const s = traceReducer(initialTraceState, { type: 'setDetail', detail: d });
    expect(s.detail.span?.id).toBe('span-1');
  });

  it('clearDetail 还原 detail = { span: null }', () => {
    let s = traceReducer(initialTraceState, { type: 'setDetail', detail: makeDetail() });
    s = traceReducer(s, { type: 'clearDetail' });
    expect(s.detail.span).toBeNull();
  });

  it('setBusy / setError', () => {
    let s = traceReducer(initialTraceState, { type: 'setBusy', busy: true });
    s = traceReducer(s, { type: 'setError', error: 'fail' });
    expect(s.busy).toBe(true);
    expect(s.error).toBe('fail');
  });
});

describe('applyStoreToProps — trace 域', () => {
  function makeBaseProps(): AppProps {
    return {
      sessions: [],
      activeSessionId: null,
      busy: false,
      yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
      dashboard: {
        contextUsageRatio: 0,
        cachedRatio: 0,
        promptCost: 0,
        completionCost: 0,
        cachedCost: 0,
        totalCost: 0,
      },
      messages: [],
      tools: [],
      pendingPermission: null,
      traceRunId: 'seed-run',
      traceSpans: [makeSpan({ id: 'seed-1' })],
      traceSelectedSpanId: null,
      traceDetail: { span: null },
      traceBusy: false,
      traceError: null,
      onSend: () => undefined,
      onInterrupt: () => undefined,
      onDecidePermission: () => undefined,
      onSelectSession: () => undefined,
      onCreateSession: () => undefined,
    };
  }

  it('traceStore=null → trace 域保持 base（fallback）', () => {
    const base = makeBaseProps();
    const merged = applyStoreToProps(base, null, null, null, null, null, null, null, null);
    expect(merged.traceRunId).toBe('seed-run');
    expect(merged.traceSpans?.[0]?.id).toBe('seed-1');
  });

  it('traceStore 提供 spans → 覆盖 base.traceSpans', () => {
    const base = makeBaseProps();
    const ts: TraceState = {
      ...initialTraceState,
      runId: 'live-run',
      spans: [makeSpan({ id: 'live-1' })],
    };
    const merged = applyStoreToProps(base, null, null, null, null, null, null, null, ts);
    expect(merged.traceRunId).toBe('live-run');
    expect(merged.traceSpans?.[0]?.id).toBe('live-1');
  });

  it('traceStore.spans 为空 → 保留 base.spans（fallback）', () => {
    const base = makeBaseProps();
    const ts: TraceState = { ...initialTraceState, busy: true };
    const merged = applyStoreToProps(base, null, null, null, null, null, null, null, ts);
    expect(merged.traceSpans?.[0]?.id).toBe('seed-1');
    expect(merged.traceBusy).toBe(true);
  });

  it('traceStore 覆盖 selectedSpanId / detail / busy / error', () => {
    const base = makeBaseProps();
    const detailBase = makeDetail();
    if (!detailBase.span) throw new Error('detail base span null');
    const d = makeDetail({ span: { ...detailBase.span, id: 'live-detail' } });
    const ts: TraceState = {
      ...initialTraceState,
      runId: 'live',
      spans: [makeSpan({ id: 'live-span' })],
      selectedSpanId: 'live-span',
      detail: d,
      busy: true,
      error: 'fail',
    };
    const merged = applyStoreToProps(base, null, null, null, null, null, null, null, ts);
    expect(merged.traceRunId).toBe('live');
    expect(merged.traceSpans?.[0]?.id).toBe('live-span');
    expect(merged.traceSelectedSpanId).toBe('live-span');
    expect(merged.traceDetail?.span?.id).toBe('live-detail');
    expect(merged.traceBusy).toBe(true);
    expect(merged.traceError).toBe('fail');
  });

  it('不可变：原 props 不被修改', () => {
    const base = makeBaseProps();
    const snapshot = JSON.stringify(base);
    const ts: TraceState = {
      ...initialTraceState,
      spans: [makeSpan()],
      busy: true,
    };
    applyStoreToProps(base, null, null, null, null, null, null, null, ts);
    expect(JSON.stringify(base)).toBe(snapshot);
  });
});
