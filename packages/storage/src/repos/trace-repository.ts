// SPEC §12.1 / §15.2 / §19 M5-17 / ADR-0051 — TraceRepository
//
//   职责：
//     1) 把 telemetry/trace.ts Tracer 进程内的 Span 落 §12.1 trace 表
//     2) 提供按 runId 列表 / 按 id 单查 —— 供 renderer IPC `shanhai.trace.{query, get}`
//
//   §12.1 表结构（migration 001 + 004）：
//     id, session_id, run_id, parent_id, name, kind, started_at, duration_ms,
//     status, attrs_json, trace_id, events_json, tokens_json, cost_usd
//
//   §0.1 硬规则 5 守门：所有读函数走精确 SELECT 字段名（不 SELECT *），避免
//   SQLite nullable 字段（如 trace_id）漂移导致下游类型断言失败。
//   §0.1 硬规则 10 守门：append 失败不抛（吞错回 false）；getById 不存在返 null
//     不抛。

import type {
  IsoTimestamp,
  RunId,
  SessionId,
  Span,
  SpanKind,
  SpanStatus,
  SpanTokens,
} from '@shanhai/contracts';
import { Repository } from './repository.ts';

/** §12.1 trace 表行（read 时用） */
export interface TraceRow {
  id: string;
  session_id: string | null;
  run_id: string | null;
  parent_id: string | null;
  trace_id: string | null;
  name: string;
  kind: string;
  started_at: string;
  duration_ms: number | null;
  status: string;
  attrs_json: string;
  events_json: string;
  tokens_json: string | null;
  cost_usd: number | null;
}

/** §19 M5-17 / ADR-0051：append 入参 = 完整 Span（含 status / durationMs 等 end 后状态） */
export interface AppendTraceInput {
  id: string;
  parentId: string | null;
  traceId: string;
  name: string;
  kind: SpanKind;
  startedAt: IsoTimestamp;
  durationMs: number | null;
  status: SpanStatus;
  attrs: Record<string, string | number | boolean>;
  tokens?: SpanTokens;
  costUsd?: number;
  events: { at: IsoTimestamp; name: string; attrs?: Record<string, unknown> }[];
  sessionId: SessionId | null;
  runId: RunId | null;
}

/** §19 M5-17 / §15.2 §3841：列表视图（renderer 火焰图用） */
export interface TraceSpanSummary {
  id: string;
  parentId: string | null;
  traceId: string | null;
  name: string;
  kind: SpanKind;
  startedAt: IsoTimestamp;
  durationMs: number | null;
  status: SpanStatus;
  sessionId: SessionId | null;
  runId: RunId | null;
}

interface TraceListRow extends Record<string, unknown> {
  id: string;
  parent_id: string | null;
  trace_id: string | null;
  name: string;
  kind: string;
  started_at: string;
  duration_ms: number | null;
  status: string;
  session_id: string | null;
  run_id: string | null;
}

interface TraceDetailRow extends TraceListRow {
  attrs_json: string;
  events_json: string;
  tokens_json: string | null;
  cost_usd: number | null;
}

const MAX_ATTRS_BYTES = 10 * 1024; // §0.10 守门：与 telemetry/trace.ts MAX_ATTRS_BYTES 对齐
const MAX_EVENTS = 1000;

export class TraceRepository extends Repository {
  /**
   * §19 M5-17 / §12.1：把 Span 落 trace 表。
   *   * id 重复时 INSERT OR REPLACE（idempotent；kernel 重试语义友好）
   *   * §0.1 硬规则 10：失败不抛，返 false
   *   * §0.10 守门：attrs 序列化后 > 10 KB 拒绝
   *   * §0.10 守门：events 数量 > 1000 拒绝
   */
  append(span: AppendTraceInput): boolean {
    try {
      // §0.10 守门：attrs 体积
      let attrsBytes = 0;
      for (const [k, v] of Object.entries(span.attrs)) {
        attrsBytes += k.length + String(v).length;
        if (attrsBytes > MAX_ATTRS_BYTES) return false;
      }
      // §0.10 守门：events 数量
      if (span.events.length > MAX_EVENTS) return false;

      const attrsJson = JSON.stringify(span.attrs);
      const eventsJson = JSON.stringify(span.events);
      const tokensJson = span.tokens ? JSON.stringify(span.tokens) : null;

      this.run(
        `INSERT OR REPLACE INTO trace
          (id, session_id, run_id, parent_id, trace_id, name, kind,
           started_at, duration_ms, status, attrs_json, events_json, tokens_json, cost_usd)
         VALUES
          ($id, $session_id, $run_id, $parent_id, $trace_id, $name, $kind,
           $started_at, $duration_ms, $status, $attrs_json, $events_json, $tokens_json, $cost_usd)`,
        {
          $id: span.id,
          $session_id: span.sessionId,
          $run_id: span.runId,
          $parent_id: span.parentId,
          $trace_id: span.traceId,
          $name: span.name,
          $kind: span.kind,
          $started_at: span.startedAt,
          $duration_ms: span.durationMs,
          $status: span.status,
          $attrs_json: attrsJson,
          $events_json: eventsJson,
          $tokens_json: tokensJson,
          $cost_usd: span.costUsd ?? null,
        },
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * §19 M5-17 / §15.2 §3841：按 runId 列表（不含 attrs/events 完整 JSON，详情走 getById）
   *   limit 缺省 500 / 硬上限 5000（§0.10 守门）
   *   排序：started_at ASC（与 §12.1 idx_trace_run 一致 + 火焰图按时间排）
   */
  queryByRun(
    runId: RunId,
    opts: { limit?: number; sessionId?: SessionId } = {},
  ): TraceSpanSummary[] {
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
    const rows = this.all<TraceListRow>(
      `SELECT id, parent_id, trace_id, name, kind, started_at,
              duration_ms, status, session_id, run_id
       FROM trace
       WHERE run_id = $runId
         AND ($sessionId IS NULL OR session_id = $sessionId)
       ORDER BY started_at ASC
       LIMIT $limit`,
      {
        $runId: runId,
        $sessionId: opts.sessionId ?? null,
        $limit: limit,
      },
    );
    return rows.map(rowToSummary);
  }

  /** §19 M5-17：按 traceId 列表 */
  queryByTraceId(traceId: string, opts: { limit?: number } = {}): TraceSpanSummary[] {
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
    const rows = this.all<TraceListRow>(
      `SELECT id, parent_id, trace_id, name, kind, started_at,
              duration_ms, status, session_id, run_id
       FROM trace
       WHERE trace_id = $traceId
       ORDER BY started_at ASC
       LIMIT $limit`,
      { $traceId: traceId, $limit: limit },
    );
    return rows.map(rowToSummary);
  }

  /** §19 M5-17：按 id 拉单条 span 完整（含 attrs / events / tokens） */
  getById(id: string): Span | null {
    const row = this.get<TraceDetailRow>(
      `SELECT id, parent_id, trace_id, name, kind, started_at, duration_ms, status,
              attrs_json, events_json, tokens_json, cost_usd, session_id, run_id
       FROM trace
       WHERE id = $id`,
      { $id: id },
    );
    if (!row) return null;
    return rowToSpan(row);
  }
}

// ─── 私有 row → Span / Summary 投影 ───────────────────────────────────────

function rowToSummary(row: TraceListRow): TraceSpanSummary {
  return {
    id: row.id,
    parentId: row.parent_id,
    traceId: row.trace_id,
    name: row.name,
    kind: row.kind as SpanKind,
    startedAt: row.started_at as IsoTimestamp,
    durationMs: row.duration_ms,
    status: row.status as SpanStatus,
    sessionId: row.session_id ? (row.session_id as SessionId) : null,
    runId: row.run_id ? (row.run_id as RunId) : null,
  };
}

function rowToSpan(row: TraceDetailRow): Span {
  const tokens = row.tokens_json ? (JSON.parse(row.tokens_json) as SpanTokens) : undefined;
  const events = JSON.parse(row.events_json) as Span['events'];
  return {
    id: row.id,
    parentId: row.parent_id,
    traceId: row.trace_id ?? row.id,
    name: row.name,
    kind: row.kind as SpanKind,
    startedAt: row.started_at as IsoTimestamp,
    durationMs: row.duration_ms,
    status: row.status as SpanStatus,
    attrs: JSON.parse(row.attrs_json) as Span['attrs'],
    ...(tokens ? { tokens } : {}),
    ...(row.cost_usd !== null ? { costUsd: row.cost_usd } : {}),
    events,
    sessionId: row.session_id ? (row.session_id as SessionId) : null,
    runId: row.run_id ? (row.run_id as RunId) : null,
  };
}
