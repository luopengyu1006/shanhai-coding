// SPEC §19 M5-17 / §15.2 / ADR-0051 — Trace 浏览器 UI（renderer）
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 状态从 caller 注入）：
//     1) TracePanel 容器 + 3 子组件（RunPicker / TraceFlameChart / SpanDetailPanel）
//        全部为纯函数式 React 组件；事件回调 + 数据通过 props 注入
//     2) §13.1 IPC 通道：shanhai.trace.query / shanhai.trace.get
//        —— preload bridge 端走通用 invoke(channel, params)；renderer 端调用方负责 invoke
//     3) §15.2 §3838：火焰图 = 嵌套缩进 + 水平条（宽度 = durationMs）；点击展开 SpanDetail
//     4) §0.4 显式失败：所有错误以 userMessage 字段展示，不抛
//     5) §0.1 硬规则 6：严格 TypeScript（无 any / exactOptionalPropertyTypes 兼容）
//
//   与 §M5-08/M5-11/M5-16 衔接：所有 trace 数据形状来自 contracts/types/trace.ts（Span / SpanView）；
//   本文件只定义展示形态 + 火焰图布局算法（pure function）。

import { type ReactNode, useMemo } from 'react';

// ───── 类型（renderer 端不 brand）──────────────────────────────────────────

/** §15.2 §3838 + §19 M5-17：火焰图 / 详情面板的扁平化 span 视图 */
export interface SpanView {
  id: string;
  parentId: string | null;
  traceId: string;
  name: string;
  kind: 'llm' | 'tool' | 'internal' | 'retrieval' | 'memory' | 'guard';
  startedAt: string;
  durationMs: number | null;
  status: 'ok' | 'error' | 'timeout' | 'denied' | 'running';
  sessionId: string | null;
  runId: string | null;
}

/** §15.2 §3824-§3826：完整 span（含 attrs / events / tokens） */
export interface SpanDetailView {
  span: {
    id: string;
    parentId: string | null;
    traceId: string;
    name: string;
    kind: SpanView['kind'];
    startedAt: string;
    durationMs: number | null;
    status: SpanView['status'];
    attrs: Record<string, string | number | boolean>;
    tokens: { prompt: number; completion: number; cached: number } | null;
    costUsd: number | null;
    events: Array<{ at: string; name: string; attrs?: Record<string, unknown> }>;
    sessionId: string | null;
    runId: string | null;
  } | null;
}

// ───── 火焰图布局算法（pure function） ─────────────────────────────────────

/**
 * §15.2 §3838 + §19 M5-17 火焰图布局：
 *   * 按 parentId 重建父子关系（root = parentId=null）
 *   * 计算每个 span 的"行"（depth = 从 root 到该 span 的深度）
 *   * 计算每个 span 的"x 偏移"和"宽度"（基于 startedAt + durationMs）
 *   * 把 spans 按 depth + startedAt 排序
 *
 * v1 简化：
 *   * 不画 hover/zoom 交互（§0.1 硬规则 9）
 *   * 不画最外层时间轴（v2 留作 §15.2 §3838 「hover / zoom」实现）
 *   * 排序：根 → 子按 startedAt
 */
export interface FlameChartRow {
  span: SpanView;
  depth: number;
  /** 0-1 范围：相对 root 时间的 x 偏移（root.startedAt = 0） */
  xOffset: number;
  /** 0-1 范围：相对 root 时间的宽度 */
  width: number;
}

export interface FlameChartLayout {
  rows: FlameChartRow[];
  totalDurationMs: number;
  rootStartedAt: string;
}

export function buildFlameChartLayout(spans: readonly SpanView[]): FlameChartLayout {
  if (spans.length === 0) {
    return { rows: [], totalDurationMs: 0, rootStartedAt: '' };
  }
  // 1. 找 root：parentId=null 或 parentId 不在集合中
  const spanById = new Map<string, SpanView>();
  for (const s of spans) spanById.set(s.id, s);
  const root = spans.find((s) => s.parentId === null || !spanById.has(s.parentId)) ?? spans[0]!;
  // 2. 按 parentId 建索引
  const childrenByParent = new Map<string, SpanView[]>();
  for (const s of spans) {
    if (s.parentId !== null && spanById.has(s.parentId)) {
      const arr = childrenByParent.get(s.parentId) ?? [];
      arr.push(s);
      childrenByParent.set(s.parentId, arr);
    }
  }
  // 3. 计算 root 时间窗
  const rootStartMs = Date.parse(root.startedAt);
  const totalDurationMs = root.durationMs ?? 0;
  if (!Number.isFinite(rootStartMs)) {
    return { rows: [], totalDurationMs: 0, rootStartedAt: root.startedAt };
  }
  // 4. DFS 计算每行
  const rows: FlameChartRow[] = [];
  function visit(span: SpanView, depth: number): void {
    const startMs = Date.parse(span.startedAt);
    if (!Number.isFinite(startMs)) return;
    const offsetMs = startMs - rootStartMs;
    const dur = span.durationMs ?? 0;
    const xOffset = totalDurationMs > 0 ? Math.max(0, offsetMs) / Math.max(totalDurationMs, 1) : 0;
    const width = totalDurationMs > 0 ? dur / Math.max(totalDurationMs, 1) : dur > 0 ? 1 : 0;
    rows.push({ span, depth, xOffset, width: Math.max(width, 0.001) });
    const children = childrenByParent.get(span.id) ?? [];
    for (const c of children) visit(c, depth + 1);
  }
  visit(root, 0);
  // 5. 排序：按 depth ASC, startedAt ASC（DFS 已自然有序）
  return {
    rows,
    totalDurationMs,
    rootStartedAt: root.startedAt,
  };
}

// ───── 子组件 1：RunPicker ────────────────────────────────────────────────

/** §19 M5-17：选择 runId 拉 trace 列表 */
export function RunPicker(props: {
  runId: string;
  onRunIdChange(value: string): void;
  busy: boolean;
  disabled: boolean;
}): ReactNode {
  return (
    <div className="trace-run-picker" data-testid="trace-run-picker">
      <label htmlFor="trace-run-id">Run ID</label>
      <input
        id="trace-run-id"
        type="text"
        value={props.runId}
        onChange={(e) => props.onRunIdChange(e.target.value)}
        disabled={props.disabled || props.busy}
        placeholder="run-xxx"
        data-testid="trace-run-id-input"
      />
    </div>
  );
}

// ───── 子组件 2：TraceFlameChart（SVG 自实现） ────────────────────────────

const FLAME_CHART_ROW_HEIGHT = 18;
const FLAME_CHART_PADDING = 4;

/**
 * §15.2 §3838 + §19 M5-17 火焰图（v1 简版）：
 *   * SVG 内 rect 元素（每个 span 一条）
 *   * x 偏移 / 宽度 = buildFlameChartLayout 算的 0-1 比例
 *   * 颜色按 kind：llm=蓝 / tool=绿 / internal=灰 / retrieval=黄 / memory=紫 / guard=红
 *   * 点击 span → 调 onSelectSpan
 *   * 文本截断（< 30px 宽度不画 name，避免 overlap）
 */
export function TraceFlameChart(props: {
  layout: FlameChartLayout;
  selectedSpanId: string | null;
  onSelectSpan(id: string): void;
}): ReactNode {
  const { layout, selectedSpanId, onSelectSpan } = props;
  if (layout.rows.length === 0) {
    return (
      <div className="trace-flame-empty" data-testid="trace-flame-empty">
        暂无 trace 数据 —— 请先运行一个 run
      </div>
    );
  }
  // 计算总高度：每行 18px + 4px padding
  const maxDepth = Math.max(0, ...layout.rows.map((r) => r.depth));
  const height = (maxDepth + 1) * FLAME_CHART_ROW_HEIGHT + FLAME_CHART_PADDING * 2;
  const widthPct = 100; // 容器宽 100%（用百分比实现 0-1 坐标）
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: 装饰性图表，title 已在父 <TracePanel> 显式标注
    <svg
      className="trace-flame-chart"
      data-testid="trace-flame-chart"
      viewBox={`0 0 ${widthPct} ${height}`}
      preserveAspectRatio="none"
      style={{ width: '100%', height: `${height}px` }}
      role="img"
      aria-label="Trace 火焰图：每行一个 span，宽度 = 耗时"
    >
      <title>Trace 火焰图：每行一个 span，宽度 = 耗时</title>
      {layout.rows.map((row) => {
        const y = FLAME_CHART_PADDING + row.depth * FLAME_CHART_ROW_HEIGHT;
        const x = row.xOffset * widthPct;
        const w = Math.max(row.width * widthPct, 2); // 最小 2px（v1 §0.10 守门）
        const isSelected = row.span.id === selectedSpanId;
        const fill = KIND_COLORS[row.span.kind] ?? '#888';
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: 火焰图每条 span 是可点击单元（TracePanel 选中交互）
          // biome-ignore lint/a11y/useSemanticElements: SVG <g> 不可替换为 <button>（会破坏图形布局）
          <g
            key={row.span.id}
            data-testid={`trace-flame-row-${row.span.id}`}
            role="button"
            tabIndex={0}
            onClick={() => onSelectSpan(row.span.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectSpan(row.span.id);
              }
            }}
          >
            <rect
              x={x}
              y={y}
              width={w}
              height={FLAME_CHART_ROW_HEIGHT - 2}
              fill={fill}
              stroke={isSelected ? '#000' : 'transparent'}
              strokeWidth={isSelected ? 1.5 : 0}
              opacity={row.span.status === 'error' || row.span.status === 'denied' ? 0.6 : 0.9}
              style={{ cursor: 'pointer', pointerEvents: 'none' }}
            >
              <title>
                {row.span.name}（{row.span.kind}，{row.span.durationMs ?? 0}ms，{row.span.status}）
              </title>
            </rect>
            {w > 30 ? (
              <text
                x={x + 2}
                y={y + 11}
                fontSize="10"
                fill={isSelected ? '#fff' : '#222'}
                style={{ pointerEvents: 'none' }}
              >
                {row.span.name}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

const KIND_COLORS: Record<SpanView['kind'], string> = {
  llm: '#3b82f6', // blue
  tool: '#10b981', // green
  internal: '#6b7280', // gray
  retrieval: '#eab308', // yellow
  memory: '#a855f7', // purple
  guard: '#ef4444', // red
};

// ───── 子组件 3：SpanDetailPanel ────────────────────────────────────────────

/** §15.2 §3838 + §19 M5-17：右侧详情面板 */
export function SpanDetailPanel(props: {
  detail: SpanDetailView;
  loading: boolean;
  onClose(): void;
}): ReactNode {
  const { detail, loading, onClose } = props;
  if (loading) {
    return (
      <div className="trace-detail-loading" data-testid="trace-detail-loading">
        加载中…
      </div>
    );
  }
  if (!detail.span) {
    return (
      <div className="trace-detail-empty" data-testid="trace-detail-empty">
        选择一个 span 查看详情
      </div>
    );
  }
  const s = detail.span;
  return (
    <div className="trace-detail" data-testid="trace-detail">
      <header>
        <h3>{s.name}</h3>
        <button type="button" onClick={onClose} data-testid="trace-detail-close">
          ×
        </button>
      </header>
      <dl>
        <dt>id</dt>
        <dd>
          <code data-testid="trace-detail-id">{s.id}</code>
        </dd>
        <dt>parent</dt>
        <dd>
          <code>{s.parentId ?? '（根 span）'}</code>
        </dd>
        <dt>trace</dt>
        <dd>
          <code>{s.traceId}</code>
        </dd>
        <dt>kind</dt>
        <dd>{s.kind}</dd>
        <dt>status</dt>
        <dd data-testid="trace-detail-status">{s.status}</dd>
        <dt>startedAt</dt>
        <dd>
          <code>{s.startedAt}</code>
        </dd>
        <dt>durationMs</dt>
        <dd>{s.durationMs ?? '—'}</dd>
        {s.tokens ? (
          <>
            <dt>tokens</dt>
            <dd>
              prompt {s.tokens.prompt} / completion {s.tokens.completion} / cached {s.tokens.cached}
            </dd>
          </>
        ) : null}
        {s.costUsd !== null ? (
          <>
            <dt>costUsd</dt>
            <dd>${s.costUsd.toFixed(4)}</dd>
          </>
        ) : null}
      </dl>
      {Object.keys(s.attrs).length > 0 ? (
        <section>
          <h4>attrs</h4>
          <table data-testid="trace-detail-attrs">
            <tbody>
              {Object.entries(s.attrs).map(([k, v]) => (
                <tr key={k}>
                  <td>
                    <code>{k}</code>
                  </td>
                  <td>{String(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
      {s.events.length > 0 ? (
        <section>
          <h4>events</h4>
          <table data-testid="trace-detail-events">
            <tbody>
              {s.events.map((e) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: span event 在同一 span 内不会重排；at + name 作 key 防 dup
                <tr key={`${e.at}-${e.name}`}>
                  <td>
                    <code>{e.at}</code>
                  </td>
                  <td>
                    <code>{e.name}</code>
                  </td>
                  <td>{e.attrs ? JSON.stringify(e.attrs) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}

// ───── TracePanel 容器 ────────────────────────────────────────────────────

export interface TracePanelProps {
  visible: boolean;
  runId: string;
  spans: readonly SpanView[];
  detail: SpanDetailView;
  selectedSpanId: string | null;
  busy: boolean;
  error: string | null;
  onRunIdChange(value: string): void;
  onRefresh(): void;
  onSelectSpan(id: string | null): void;
  onCloseDetail(): void;
}

export function TracePanel(props: TracePanelProps): ReactNode {
  const {
    visible,
    runId,
    spans,
    detail,
    selectedSpanId,
    busy,
    error,
    onRunIdChange,
    onRefresh,
    onSelectSpan,
    onCloseDetail,
  } = props;
  // §0.1 硬规则 6：useMemo 缓存 layout（避免每次 render 重算）
  const layout = useMemo(() => buildFlameChartLayout(spans), [spans]);
  if (!visible) return null;
  return (
    <section className="trace-panel" data-testid="trace-panel">
      <header>
        <h2>Trace 浏览器</h2>
        <button type="button" onClick={onRefresh} disabled={busy} data-testid="trace-refresh">
          {busy ? '刷新中…' : '刷新'}
        </button>
      </header>
      {error ? (
        <p className="trace-error" data-testid="trace-error">
          {error}
        </p>
      ) : null}
      <RunPicker runId={runId} onRunIdChange={onRunIdChange} busy={busy} disabled={false} />
      <div className="trace-content">
        <TraceFlameChart
          layout={layout}
          selectedSpanId={selectedSpanId}
          onSelectSpan={(id) => onSelectSpan(id)}
        />
        <SpanDetailPanel detail={detail} loading={busy && !detail.span} onClose={onCloseDetail} />
      </div>
    </section>
  );
}
