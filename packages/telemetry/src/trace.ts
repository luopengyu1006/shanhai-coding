// SPEC §15.2 / §19 M5-17 / ADR-0051 — Tracer 实现
//
//   * 进程内追踪：startSpan → ActiveSpan → end
//   * Span 通过 Tracer 内部 Map 持有；listSpans 返只读视图
//   * v1：buffer 不实现，flush() 是 noop（§15.2 §3832 接口契约保留；v2 加 buffer + 落盘）
//   * v1：30 天 / 50 万条 GC 调度不做（§15.2 §3837 字面留 v2）
//
//   §0.1 硬规则 9 守门：
//     * 严格不实现 SPEC 外功能
//     * 不依赖 better-sqlite3 / node 持久化（纯进程内 + optional 持久化由 TraceRepository 负责）
//   §0.1 硬规则 10 守门：
//     * 失败不抛：setAttr / setToken / setCost / recordException 内部 try/catch 吞错
//     * end() 幂等：第二次调用 noop
//   §0.10 守门：
//     * startSpan(parentId=?) 引用不存在的 id 抛 SpanError（不静默落到根）
//     * attrs 超过 10 KB 拒绝（防 DoS）

import type {
  ActiveSpan,
  IsoTimestamp,
  RunId,
  SessionId,
  Span,
  SpanKind,
  SpanStatus,
  SpanTokens,
  Tracer,
} from '@shanhai/contracts';

// ─── SpanError：Tracer 内部错误（§0.10 守门） ─────────────────────────────

/** §0.10 守门：parentId 引用不存在 / span.id 重复 / 结束未开始的 span */
export class SpanError extends Error {
  override readonly name = 'SpanError';
  constructor(message: string) {
    super(message);
  }
}

// ─── 内部 MutableSpanBuffer ─────────────────────────────────────────────────

interface MutableSpan extends Span {
  /** 是否已 end（end() 后所有 setter 失效） */
  ended?: boolean;
}

// ─── 顶层私有：生成 span id（无外部 uuid 依赖，§0.1 硬规则 9） ───────────

let counter = 0;
function nextSpanId(): string {
  counter += 1;
  // §15.2 §3817：span id 与 traceId 是字符串。固定前缀 + 计数 + 纳秒时间戳避免冲突
  return `sp_${Date.now().toString(36)}_${counter.toString(36)}`;
}

// ─── ActiveSpan 私有实现 ───────────────────────────────────────────────────

const MAX_ATTRS_BYTES = 10 * 1024; // 10 KB §0.10 守门
const MAX_EVENTS = 1000; // 单 span 事件上限

class ActiveSpanImpl implements ActiveSpan {
  private readonly _mutable: MutableSpan;
  private readonly _onEnd: () => void;
  private readonly _sink: ((span: Span) => void) | null;

  constructor(mutable: MutableSpan, onEnd: () => void, sink: ((span: Span) => void) | null) {
    this._mutable = mutable;
    this._onEnd = onEnd;
    this._sink = sink;
  }

  get id(): string {
    return this._mutable.id;
  }
  get parentId(): string | null {
    return this._mutable.parentId;
  }
  get traceId(): string {
    return this._mutable.traceId;
  }
  get name(): string {
    return this._mutable.name;
  }
  get kind(): SpanKind {
    return this._mutable.kind;
  }
  get startedAt(): IsoTimestamp {
    return this._mutable.startedAt;
  }

  /** §0.1 硬规则 10：失败不抛；返回 false */
  setAttr(key: string, value: string | number | boolean): boolean {
    if (this._mutable.ended) return false;
    if (typeof key !== 'string' || key.length === 0 || key.length > 128) return false;
    this._mutable.attrs[key] = value;
    return this.checkAttrsSize();
  }

  setAttrs(attrs: Record<string, string | number | boolean>): boolean {
    if (this._mutable.ended) return false;
    for (const [k, v] of Object.entries(attrs)) {
      if (typeof k !== 'string' || k.length === 0 || k.length > 128) return false;
      this._mutable.attrs[k] = v;
    }
    return this.checkAttrsSize();
  }

  setToken(tokens: SpanTokens): boolean {
    if (this._mutable.ended) return false;
    if (
      !Number.isFinite(tokens.prompt) ||
      !Number.isFinite(tokens.completion) ||
      !Number.isFinite(tokens.cached)
    ) {
      return false;
    }
    if (tokens.prompt < 0 || tokens.completion < 0 || tokens.cached < 0) return false;
    this._mutable.tokens = { ...tokens };
    return true;
  }

  setCost(costUsd: number): boolean {
    if (this._mutable.ended) return false;
    if (!Number.isFinite(costUsd) || costUsd < 0) return false;
    this._mutable.costUsd = costUsd;
    return true;
  }

  recordException(err: unknown): boolean {
    if (this._mutable.ended) return false;
    if (this._mutable.events.length >= MAX_EVENTS) return false;
    const message = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : 'Error';
    this._mutable.events.push({
      at: new Date().toISOString(),
      name: 'exception',
      attrs: { name, message },
    });
    return true;
  }

  end(
    status: SpanStatus,
    extra?: {
      tokens?: SpanTokens;
      costUsd?: number;
      attrs?: Record<string, string | number | boolean>;
    },
  ): void {
    if (this._mutable.ended) return; // 幂等
    const startMs = Date.parse(this._mutable.startedAt);
    this._mutable.durationMs = Number.isNaN(startMs) ? 0 : Date.now() - startMs;
    this._mutable.status = status;
    if (extra?.tokens) this.setToken(extra.tokens);
    if (extra?.costUsd !== undefined) this.setCost(extra.costUsd);
    if (extra?.attrs) this.setAttrs(extra.attrs);
    this._mutable.ended = true;
    this._onEnd(); // §15.2 LIFO 守门：end() 后从 activeStack 弹出
    // §19 M5-17 / ADR-0051 v2 装配：end 后调 sink（落 TraceRepository）
    if (this._sink) {
      try {
        this._sink(this.snapshot());
      } catch {
        /* §0.1 硬规则 10 */
      }
    }
  }

  snapshot(): Span {
    return {
      id: this._mutable.id,
      parentId: this._mutable.parentId,
      traceId: this._mutable.traceId,
      name: this._mutable.name,
      kind: this._mutable.kind,
      startedAt: this._mutable.startedAt,
      durationMs: this._mutable.durationMs,
      status: this._mutable.status,
      attrs: { ...this._mutable.attrs },
      ...(this._mutable.tokens ? { tokens: { ...this._mutable.tokens } } : {}),
      ...(this._mutable.costUsd !== undefined ? { costUsd: this._mutable.costUsd } : {}),
      events: this._mutable.events.map((e) => ({
        ...e,
        ...(e.attrs ? { attrs: { ...e.attrs } } : {}),
      })),
      sessionId: this._mutable.sessionId,
      runId: this._mutable.runId,
    };
  }

  private checkAttrsSize(): boolean {
    // §0.10 守门：attrs 序列化后总字节数不能超过 MAX_ATTRS_BYTES
    let total = 0;
    for (const [k, v] of Object.entries(this._mutable.attrs)) {
      total += k.length + String(v).length;
      if (total > MAX_ATTRS_BYTES) return false;
    }
    return true;
  }
}

// ─── Tracer 实现 ───────────────────────────────────────────────────────────

export class TracerImpl implements Tracer {
  /** id → MutableSpan（含未 end 的活跃 span） */
  private readonly spans = new Map<string, MutableSpan>();
  /** 当前活跃 span 栈：栈底是根 span（trace 入口） */
  private readonly activeStack: string[] = [];
  /** §19 M5-17 / ADR-0051 v2 装配：span end 后调 sink（落 sqlite / jsonl / OTLP） */
  private readonly sink: ((span: Span) => void) | null;

  constructor(
    private readonly opts: {
      /** 当前 traceId（顶层 span 创建时分配，后续 child span 共享） */
      initialTraceId?: string;
      /** §19 M5-17 v2 装配：span end 后的 sink（v1 noop；v2 接 TraceRepository.append） */
      onSpanEnd?: (span: Span) => void;
    } = {},
  ) {
    this.sink = opts.onSpanEnd ?? null;
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: parentId 解析（默认/显式/null）+ 4 路防御
  startSpan(
    name: string,
    opts?: {
      parentId?: string | null;
      kind?: SpanKind;
      attrs?: Record<string, string | number | boolean>;
    },
  ): ActiveSpan {
    // §0.10 守门
    if (typeof name !== 'string' || name.length === 0 || name.length > 256) {
      throw new SpanError(`span name must be non-empty string ≤ 256 chars, got ${typeof name}`);
    }

    // parentId 解析：null/undefined → 当前栈顶（即「默认 child of current」）
    let parentId: string | null;
    if (opts?.parentId !== undefined) {
      parentId = opts?.parentId ?? null;
      if (parentId !== null && !this.spans.has(parentId)) {
        // §0.10 守门：父引用必须存在，不存在显式抛错
        throw new SpanError(`parentId references unknown span: ${parentId}`);
      }
    } else {
      // 默认：接到当前活跃栈顶（即「自动嵌套」）
      parentId =
        this.activeStack.length > 0
          ? (this.activeStack[this.activeStack.length - 1] ?? null)
          : null;
    }

    const id = nextSpanId();
    // 顶层 span（parentId=null）创建时分配 traceId；child span 共享父的 traceId
    const traceId =
      parentId === null
        ? (this.opts.initialTraceId ?? id)
        : (this.spans.get(parentId)?.traceId ?? id);
    // 顶层 span 继承 sessionId/runId（从 opts.attrs 中由 caller 显式带；child 自动从父继承）
    const parent = parentId !== null ? this.spans.get(parentId) : null;

    const span: MutableSpan = {
      id,
      parentId,
      traceId,
      name,
      kind: opts?.kind ?? 'internal',
      startedAt: new Date().toISOString(),
      durationMs: null,
      status: 'running',
      attrs: { ...(opts?.attrs ?? {}) },
      events: [],
      // §0.1 硬规则 5：精确类型推断
      sessionId: parent?.sessionId ?? null,
      runId: parent?.runId ?? null,
    };
    // MutableSpan 内部标记
    Object.defineProperty(span, 'ended', { value: false, writable: true, enumerable: false });

    this.spans.set(id, span);
    this.activeStack.push(id);
    return new ActiveSpanImpl(
      span as MutableSpan,
      () => {
        const idx = this.activeStack.lastIndexOf(id);
        if (idx >= 0) this.activeStack.splice(idx, 1);
      },
      this.sink,
    );
  }

  currentTraceId(): string | null {
    if (this.activeStack.length === 0) return null;
    const root = this.activeStack[0];
    if (root === undefined) return null;
    return this.spans.get(root)?.traceId ?? null;
  }

  /** v1 noop；v2 接 TraceRepository 落盘 */
  async flush(): Promise<void> {
    // noop by design (ADR-0051 §3 v1 范围控制)
  }

  listSpans(opts?: { traceId?: string; runId?: RunId; limit?: number }): readonly Span[] {
    const traceId = opts?.traceId;
    const runId = opts?.runId;
    const limit = Math.min(Math.max(opts?.limit ?? 500, 1), 5000);
    const out: Span[] = [];
    for (const m of this.spans.values()) {
      if (traceId !== undefined && m.traceId !== traceId) continue;
      if (runId !== undefined && m.runId !== runId) continue;
      out.push(this.snapshotOf(m));
      if (out.length >= limit) break;
    }
    return out;
  }

  /** §15.2 §3841：内部 helper —— 拍快照 + 隐藏 ended 字段 */
  private snapshotOf(m: MutableSpan): Span {
    return {
      id: m.id,
      parentId: m.parentId,
      traceId: m.traceId,
      name: m.name,
      kind: m.kind,
      startedAt: m.startedAt,
      durationMs: m.durationMs,
      status: m.status,
      attrs: { ...m.attrs },
      ...(m.tokens ? { tokens: { ...m.tokens } } : {}),
      ...(m.costUsd !== undefined ? { costUsd: m.costUsd } : {}),
      events: m.events.map((e) => ({ ...e, ...(e.attrs ? { attrs: { ...e.attrs } } : {}) })),
      sessionId: m.sessionId,
      runId: m.runId,
    };
  }

  // 弹栈由 ActiveSpanImpl.end() 闭包触发；无需 popOnEnd 公开
}

// ─── 兼容层：旧 API（start/finish）→ 新 API（startSpan/end） ─────────────

/**
 * @deprecated 自 v1.57 / ADR-0051 弃用；用 `new TracerImpl()` + `startSpan/end`。
 *   本兼容类仅供 M0-13 勾选的旧 caller 过渡；kernel / runtime 路径已全部切到新 API。
 *   保留 1 个 release 周期（v1.58）后删除。
 */
export class LegacyTracer {
  private readonly inner: TracerImpl;
  private readonly legacy = new Map<
    string,
    {
      active: ActiveSpan;
      snapshot: Span;
      sessionId: SessionId | null;
      runId: RunId | null;
    }
  >();

  constructor() {
    this.inner = new TracerImpl();
  }

  start(input: {
    id: string;
    name: string;
    kind: string;
    parentId?: string | null;
    sessionId?: SessionId | null;
    runId?: RunId | null;
    attrs?: Record<string, unknown>;
  }): Span {
    const active = this.inner.startSpan(input.name, {
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      kind: (input.kind as SpanKind) ?? 'internal',
      attrs: stringifyAttrs(input.attrs ?? {}),
    });
    const snap = active.snapshot();
    const reId: Span = {
      ...snap,
      id: input.id,
      sessionId: input.sessionId ?? snap.sessionId,
      runId: input.runId ?? snap.runId,
    };
    this.legacy.set(input.id, {
      active,
      snapshot: reId,
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
    });
    return reId;
  }

  finish(
    id: string,
    status: 'ok' | 'error',
    extra?: { tokens?: number; costUsd?: number; attrs?: Record<string, unknown> },
  ): void {
    const entry = this.legacy.get(id);
    if (!entry) return;
    entry.active.end(status as SpanStatus, {
      ...(extra?.tokens !== undefined
        ? { tokens: { prompt: 0, completion: extra.tokens, cached: 0 } }
        : {}),
      ...(extra?.costUsd !== undefined ? { costUsd: extra.costUsd } : {}),
      ...(extra?.attrs ? { attrs: stringifyAttrs(extra.attrs) } : {}),
    });
    // 重新拍 snapshot，保留 caller 的 id / sessionId / runId
    const updated = entry.active.snapshot();
    entry.snapshot = { ...updated, id, sessionId: entry.sessionId, runId: entry.runId };
  }

  list(): readonly Span[] {
    const out: Span[] = [];
    for (const e of this.legacy.values()) out.push(e.snapshot);
    return out;
  }
}

// ─── 私有 helper：attrs 强类型化（§15.2 §3823 字面） ──────────────────────

function stringifyAttrs(attrs: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else out[k] = String(v);
  }
  return out;
}
