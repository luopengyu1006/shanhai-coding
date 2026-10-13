// SPEC §19 M5-17 / §15.2 / ADR-0051 — Trace 浏览器 UI 测试
//
//   覆盖：
//     1) buildFlameChartLayout：parentId 重建树 + 0-1 比例计算
//     2) buildFlameChartLayout：空列表返空 rows
//     3) buildFlameChartLayout：parentId 指向不存在 → 当 root
//     4) TracePanel：visible=false 不渲染
//     5) TracePanel：visible=true 渲染 RunPicker + FlameChart
//     6) TracePanel：error 段渲染
//     7) TraceFlameChart：rows.length=0 → 渲染 empty 态
//     8) SpanDetailPanel：detail.span=null → 渲染 empty 态

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildFlameChartLayout,
  SpanDetailPanel,
  type SpanView,
  TraceFlameChart,
  TracePanel,
} from './trace.tsx';

const SPAN_ROOT: SpanView = {
  id: 'sp-root',
  parentId: null,
  traceId: 'trace-A',
  name: 'run',
  kind: 'internal',
  startedAt: '2026-10-12T00:00:00.000Z',
  durationMs: 1000,
  status: 'ok',
  sessionId: null,
  runId: 'run-1',
};

const SPAN_LLM: SpanView = {
  id: 'sp-llm',
  parentId: 'sp-root',
  traceId: 'trace-A',
  name: 'llm.call',
  kind: 'llm',
  startedAt: '2026-10-12T00:00:00.100Z',
  durationMs: 200,
  status: 'ok',
  sessionId: null,
  runId: 'run-1',
};

const SPAN_TOOL: SpanView = {
  id: 'sp-tool',
  parentId: 'sp-root',
  traceId: 'trace-A',
  name: 'tool.exec',
  kind: 'tool',
  startedAt: '2026-10-12T00:00:00.500Z',
  durationMs: 100,
  status: 'ok',
  sessionId: null,
  runId: 'run-1',
};

describe('buildFlameChartLayout — §15.2 §3838', () => {
  it('parentId 重建树 + 0-1 比例计算', () => {
    const layout = buildFlameChartLayout([SPAN_ROOT, SPAN_LLM, SPAN_TOOL]);
    expect(layout.rows).toHaveLength(3);
    const root = layout.rows.find((r) => r.span.id === 'sp-root');
    expect(root).toBeDefined();
    if (!root) return;
    expect(root.depth).toBe(0);
    expect(root.xOffset).toBe(0);
    expect(root.width).toBe(1); // 100% 相对 root
    const llm = layout.rows.find((r) => r.span.id === 'sp-llm');
    expect(llm).toBeDefined();
    if (!llm) return;
    expect(llm.depth).toBe(1);
    expect(llm.xOffset).toBeCloseTo(0.1, 2); // 100ms / 1000ms
    expect(llm.width).toBeCloseTo(0.2, 2); // 200ms / 1000ms
    const tool = layout.rows.find((r) => r.span.id === 'sp-tool');
    expect(tool).toBeDefined();
    if (!tool) return;
    expect(tool.depth).toBe(1);
    expect(tool.xOffset).toBeCloseTo(0.5, 2); // 500ms / 1000ms
    expect(tool.width).toBeCloseTo(0.1, 2);
  });

  it('空列表返空 rows', () => {
    const layout = buildFlameChartLayout([]);
    expect(layout.rows).toHaveLength(0);
    expect(layout.totalDurationMs).toBe(0);
  });

  it('parentId 指向不存在 → 当 root', () => {
    const orphan: SpanView = {
      ...SPAN_ROOT,
      id: 'sp-orphan',
      parentId: 'non-existent',
    };
    const layout = buildFlameChartLayout([orphan]);
    expect(layout.rows).toHaveLength(1);
    expect(layout.rows[0]?.depth).toBe(0);
  });
});

describe('TracePanel — §19 M5-17', () => {
  it('visible=false 不渲染', () => {
    const html = renderToStaticMarkup(
      <TracePanel
        visible={false}
        runId=""
        spans={[]}
        detail={{ span: null }}
        selectedSpanId={null}
        busy={false}
        error={null}
        onRunIdChange={() => undefined}
        onRefresh={() => undefined}
        onSelectSpan={() => undefined}
        onCloseDetail={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('visible=true 渲染 RunPicker + FlameChart', () => {
    const html = renderToStaticMarkup(
      <TracePanel
        visible
        runId="run-1"
        spans={[SPAN_ROOT, SPAN_LLM]}
        detail={{ span: null }}
        selectedSpanId={null}
        busy={false}
        error={null}
        onRunIdChange={() => undefined}
        onRefresh={() => undefined}
        onSelectSpan={() => undefined}
        onCloseDetail={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="trace-panel"');
    expect(html).toContain('data-testid="trace-run-picker"');
    expect(html).toContain('data-testid="trace-run-id-input"');
    expect(html).toContain('data-testid="trace-flame-chart"');
    expect(html).toContain('data-testid="trace-detail-empty"');
  });

  it('error 段渲染', () => {
    const html = renderToStaticMarkup(
      <TracePanel
        visible
        runId=""
        spans={[]}
        detail={{ span: null }}
        selectedSpanId={null}
        busy={false}
        error="trace query failed: E_NOT_READY"
        onRunIdChange={() => undefined}
        onRefresh={() => undefined}
        onSelectSpan={() => undefined}
        onCloseDetail={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="trace-error"');
    expect(html).toContain('E_NOT_READY');
  });
});

describe('TraceFlameChart — §19 M5-17', () => {
  it('rows.length=0 → 渲染 empty 态', () => {
    const html = renderToStaticMarkup(
      <TraceFlameChart
        layout={{ rows: [], totalDurationMs: 0, rootStartedAt: '' }}
        selectedSpanId={null}
        onSelectSpan={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="trace-flame-empty"');
  });
});

describe('SpanDetailPanel — §19 M5-17', () => {
  it('detail.span=null → 渲染 empty 态', () => {
    const html = renderToStaticMarkup(
      <SpanDetailPanel detail={{ span: null }} loading={false} onClose={() => undefined} />,
    );
    expect(html).toContain('data-testid="trace-detail-empty"');
  });
});
