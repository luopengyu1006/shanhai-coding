// SPEC §15.2 / §19 M5-17 — Trace 模型
//   * 6 类 span（'llm' / 'tool' / 'internal' / 'retrieval' / 'memory' / 'guard'）
//     全部 span 在 §15.2 字面 §3818-3819
//   * 存储：§12.1 `trace` 表 + `logs/trace-<date>.jsonl`（jsonl 留 §15.2 字面 v2 落地）
//   * UI：§19 M5-17 Trace 浏览器（火焰图 + span 下钻 + 关联消息/工具）——
//     火焰图和详情面板在 renderer /apps/renderer/src/app/trace.tsx 落地
//   * 可选导出为 OpenTelemetry JSON 格式（§15.2 / ADR-0051）—— 留 v2
//   * v1 范围（ADR-0051 §3）：只落 `trace` 表 + IPC query/get；jsonl 导出 / 火焰图 hover-zoom
//     / 自动 GC 调度（30 天 / 50 万条上限）全部留 v2

import type { IsoTimestamp, Milliseconds, RunId, SessionId } from './ids.ts';

// ─── Span 分类枚举 ────────────────────────────────────────────────────────

/** §15.2 §3819 强制：6 类 span（与 §3818 name 取值范围一致） */
export type SpanKind = 'llm' | 'tool' | 'internal' | 'retrieval' | 'memory' | 'guard';

/** §15.2 §3822 强制：4 种终态 + v1 实施增加 'running' 内部状态（end 之前） */
export type SpanStatus = 'ok' | 'error' | 'timeout' | 'denied' | 'running';

// ─── Span 数据形状（与 telemetry/trace.ts Tracer 内部 TraceSpan 对齐 + 扩展） ─

/** §15.2 §3826 单条 span 内部事件（span 生命周期内的离散子事件） */
export interface SpanEvent {
  at: IsoTimestamp;
  name: string;
  /** §15.2 §3826 attrs 类型 = Record<string, unknown>（与 span.attrs 同型） */
  attrs?: Record<string, unknown>;
}

/** §15.2 §3824 tokens 块：3 类计数。`cached` 单独可空（API 通道可能不返） */
export interface SpanTokens {
  prompt: number;
  completion: number;
  cached: number;
}

/** §15.2 §3814 完整 Span 形状 —— §12.1 trace 表与 renderer 视图共享 */
export interface Span {
  id: string;
  parentId: string | null;
  traceId: string;
  /** §15.2 §3818：'llm.call' / 'tool.exec' / 'context.compact' / 'memory.recall'
   *  / 'retrieval.search' / 'prompt.build' 等自由字符串；kind 决定归类 */
  name: string;
  kind: SpanKind;
  startedAt: IsoTimestamp;
  /** §15.2 §3821：运行中 = null；finished 才有值 */
  durationMs: Milliseconds | null;
  status: SpanStatus;
  /** §15.2 §3823：attrs = Record<string, string | number | boolean>（SPEC 字面）
   *  本表 attrs_json 存为 JSON 字符串，反序列化后保持原类型 */
  attrs: Record<string, string | number | boolean>;
  /** §15.2 §3824：LLM / tool span 通常有 token；其它可空 */
  tokens?: SpanTokens;
  /** §15.2 §3825：costUsd 通常与 tokens 配对；可空 */
  costUsd?: number;
  /** §15.2 §3826：span 生命周期内的事件序列（如 llm.call 的 'first_token' / 'stream_end'） */
  events: SpanEvent[];
  /** run 关联：v1 §15.2 字面未列，但 §12.1 trace 表有 run_id 列，renderer 关联消息/工具需要 */
  sessionId: SessionId | null;
  runId: RunId | null;
}

// ─── ActiveSpan：span 活跃期间的可变句柄（Tracer.startSpan 返回） ─────────

/**
 * 活跃 span 句柄 —— §15.2 §3830「startSpan(name, opts) → ActiveSpan」字面契约。
 *
 * 与 Span 区别：ActiveSpan 是「可变的 builder」—— 调用方在 span 生命周期内
 * 可调 setAttr / setToken / setCost / recordException，最后必须调 end() 收尾。
 * end() 完成后对象冻结（再次调 setter 抛错或 noop）。
 *
 * 设计要点（§0.1 硬规则 9 守门）：
 *   * `id` / `parentId` / `traceId` 由 Tracer 在 startSpan 时分配，ActiveSpan 只读
 *   * end() 幂等：第二次调 noop（避免 try/finally 重复调出错）
 *   * 错误吞咽：end(status='error') 即使 attrs 设置过程抛错也不阻塞主流程（§0.1 硬规则 10）
 */
export interface ActiveSpan {
  readonly id: string;
  readonly parentId: string | null;
  readonly traceId: string;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startedAt: IsoTimestamp;
  /** §0.1 硬规则 10：失败不抛；Attrs 写坏（环引用 / 大小超限）吞掉返回 false */
  setAttr(key: string, value: string | number | boolean): boolean;
  setAttrs(attrs: Record<string, string | number | boolean>): boolean;
  setToken(tokens: SpanTokens): boolean;
  setCost(costUsd: number): boolean;
  recordException(err: unknown): boolean;
  /** §0.1 硬规则 10：end() 幂等；status 必填，attrs/tokens/cost 未设则不写 */
  end(
    status: SpanStatus,
    extra?: {
      tokens?: SpanTokens;
      costUsd?: number;
      attrs?: Record<string, string | number | boolean>;
    },
  ): void;
  /** §15.2 字面：end 之前可读取当前快照（用于上层在收尾前 dump 状态） */
  snapshot(): Span;
}

// ─── Tracer：进程内 trace 入口 ─────────────────────────────────────────────

/** §15.2 §3829 Tracer 接口 */
export interface Tracer {
  /**
   * 开始一个新 span。
   * §15.2 §3830：name 必填；opts.parentId 必填为已存在 span.id（顶层 span 传 null）
   * §0.10 守门：parentId 引用不存在的 span 抛错（不可静默落到根）
   */
  startSpan(
    name: string,
    opts?: {
      parentId?: string | null;
      kind?: SpanKind;
      attrs?: Record<string, string | number | boolean>;
    },
  ): ActiveSpan;
  /** §15.2 §3831：返回当前活跃 traceId（顶层 span.id），无则 null */
  currentTraceId(): string | null;
  /**
   * §15.2 §3832：把 buffer 中 span 落 sqlite 持久化（异步）。
   * Tracer 内部 buffer 满 / 周期 / 显式触发时调用。
   * v1：buffer 不实现，由 Tracer 内部每次 end() 同步 push（§0.1 hard rule 9 范围控制）。
   */
  flush(): Promise<void>;
  /** §15.2 §3841 + §15.5 隐私：列表只返 span 摘要（无 attrs）—— caller 自己取详情 */
  listSpans(opts?: { traceId?: string; runId?: RunId; limit?: number }): readonly Span[];
}

// ─── 视图层（renderer 用的轻量形状） ──────────────────────────────────────

/**
 * §19 M5-17 / §15.2 §3838：UI 火焰图 / 详情面板用 —— 字段扁平化，attrs/events
 * 不出现在视图中（按需通过 get 拉）。
 */
export interface SpanView {
  id: string;
  parentId: string | null;
  traceId: string;
  name: string;
  kind: SpanKind;
  startedAt: IsoTimestamp;
  durationMs: Milliseconds | null;
  status: SpanStatus;
  tokens: SpanTokens | null;
  costUsd: number | null;
  sessionId: SessionId | null;
  runId: RunId | null;
}

/** §19 M5-17 + §15.2 §3841：Span → SpanView 投影（仅可空字段 null 化） */
export function toSpanView(span: Span): SpanView {
  return {
    id: span.id,
    parentId: span.parentId,
    traceId: span.traceId,
    name: span.name,
    kind: span.kind,
    startedAt: span.startedAt,
    durationMs: span.durationMs,
    status: span.status,
    tokens: span.tokens ?? null,
    costUsd: span.costUsd ?? null,
    sessionId: span.sessionId,
    runId: span.runId,
  };
}

// ─── IPC envelope（§19 M5-17 / §13.5 shanhai.trace.* / ADR-0051 §4） ──────

/** shanhai.trace.query params：按 runId / sessionId / traceId 过滤 */
export interface TraceQueryParams {
  /** 按 runId 过滤（§19 M5-17 卡片核心：选 run → 看 trace） */
  runId?: RunId;
  /** 按 sessionId 过滤（备选） */
  sessionId?: SessionId;
  /** 按 traceId 精确过滤（备选） */
  traceId?: string;
  /** 返回上限；缺省 500；硬上限 5000（§0.10 守门） */
  limit?: number;
}

/** shanhai.trace.query result：span 视图列表（不含 attrs/events，按需 get 拉详情） */
export interface TraceListResult {
  spans: SpanView[];
  /** 是否被 limit 截断（true = 还有更多） */
  truncated: boolean;
}

/** shanhai.trace.get params：按 id 拉单条 span 完整（含 attrs / events） */
export interface TraceGetParams {
  id: string;
}

/** shanhai.trace.get result：含 attrs + events 的完整 span；null = 不存在 */
export interface TraceGetResult {
  span: Span | null;
}
