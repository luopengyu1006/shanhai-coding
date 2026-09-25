import type { IsoTimestamp, Milliseconds, RunId, SessionId } from '@shanhai/contracts';

export interface TraceSpan {
  id: string;
  parentId: string | null;
  name: string;
  kind: string;
  startedAt: IsoTimestamp;
  durationMs: Milliseconds | null;
  status: 'running' | 'ok' | 'error';
  attrs: Record<string, unknown>;
  tokens: number | null;
  costUsd: number | null;
  sessionId: SessionId | null;
  runId: RunId | null;
}

export class Tracer {
  private readonly spans: TraceSpan[] = [];

  start(input: {
    id: string;
    name: string;
    kind: string;
    parentId?: string | null;
    sessionId?: SessionId | null;
    runId?: RunId | null;
    attrs?: Record<string, unknown>;
  }): TraceSpan {
    const span: TraceSpan = {
      id: input.id,
      parentId: input.parentId ?? null,
      name: input.name,
      kind: input.kind,
      startedAt: new Date().toISOString(),
      durationMs: null,
      status: 'running',
      attrs: input.attrs ?? {},
      tokens: null,
      costUsd: null,
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
    };
    this.spans.push(span);
    // 返回快照副本：调用方持有的 span 是「开始时刻」的视图，
    // 不得随后续 finish() 对内部记录的改写而漂移（避免内部可变引用外泄）。
    // 需要观察最新状态请调用 list()。
    return { ...span, attrs: { ...span.attrs } };
  }

  finish(
    id: string,
    status: 'ok' | 'error',
    extra?: { tokens?: number; costUsd?: number; attrs?: Record<string, unknown> },
  ): void {
    const span = this.spans.find((s) => s.id === id);
    if (!span) return;
    const startMs = Date.parse(span.startedAt);
    span.durationMs = Number.isNaN(startMs) ? 0 : Date.now() - startMs;
    span.status = status;
    if (extra?.tokens != null) span.tokens = extra.tokens;
    if (extra?.costUsd != null) span.costUsd = extra.costUsd;
    if (extra?.attrs) Object.assign(span.attrs, extra.attrs);
  }

  list(): readonly TraceSpan[] {
    return this.spans;
  }
}
