import type {
  EventId,
  IsoTimestamp,
  ProjectKeyId,
  RunId,
  SessionEvent,
  SessionId,
  SessionState,
  SessionStatus,
} from '@shanhai/contracts';
import { canonicalStringify, EMPTY_RUN_USAGE, newEventId } from '@shanhai/contracts';
import { Repository } from './repository.ts';

// 无事件且无持久化 session 行时的确定性时间戳占位（避免折叠退化为读挂钟）
const EPOCH_ISO = '1970-01-01T00:00:00.000Z';

export interface EventRow {
  session_id: string;
  seq: number;
  event_id: string;
  type: string;
  run_id: string | null;
  at: string;
  payload: string;
}

export interface AppendOptions {
  eventId?: EventId;
  at?: IsoTimestamp;
}

export interface ReadOptions {
  fromSeq?: number;
  toSeq?: number;
  types?: string[];
  limit?: number;
}

export class EventStore extends Repository {
  append(sessionId: SessionId, event: SessionEvent, opts: AppendOptions = {}): number {
    const at = opts.at ?? (event as { at?: IsoTimestamp }).at ?? new Date().toISOString();
    const eventId = opts.eventId ?? newEventId();
    const runId = (event as { runId?: RunId }).runId ?? null;

    const nextSeq = this.db.transaction((): number => {
      const last = this.db
        .prepare<[string], { seq: number }>(
          'SELECT COALESCE(MAX(seq), 0) AS seq FROM session_event WHERE session_id = ?',
        )
        .get(sessionId);
      const seq = (last?.seq ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO session_event (session_id, seq, event_id, type, run_id, at, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(sessionId, seq, eventId, event.type, runId, at, canonicalStringify(event));
      this.projectEvent(sessionId, seq, at as IsoTimestamp, event);
      return seq;
    })();

    return nextSeq;
  }

  private projectEvent(
    sessionId: SessionId,
    seq: number,
    at: IsoTimestamp,
    event: SessionEvent,
  ): void {
    this.run(
      `UPDATE session
          SET last_event_seq = $seq,
              updated_at = CASE WHEN updated_at < $at THEN $at ELSE updated_at END,
              status = COALESCE($status, status)
        WHERE id = $id`,
      {
        $seq: seq,
        $at: at,
        $status: projectedSessionStatus(event),
        $id: sessionId,
      },
    );
  }

  appendBatch(sessionId: SessionId, events: SessionEvent[]): number[] {
    const seqs: number[] = [];
    this.db.transaction(() => {
      for (const ev of events) {
        seqs.push(this.append(sessionId, ev));
      }
    })();
    return seqs;
  }

  read(sessionId: SessionId, opts: ReadOptions = {}): SessionEvent[] {
    const fromSeq = opts.fromSeq ?? 0;
    const toSeq = opts.toSeq ?? Number.MAX_SAFE_INTEGER;
    const limit = opts.limit ?? Number.MAX_SAFE_INTEGER;

    const types = opts.types && opts.types.length > 0 ? opts.types : null;
    let rows: EventRow[];
    if (types) {
      const placeholders = types.map((_, i) => `$t${i}`).join(',');
      rows = this.all<EventRow>(
        `SELECT * FROM session_event
         WHERE session_id = $sid AND seq >= $from AND seq <= $to AND type IN (${placeholders})
         ORDER BY seq ASC LIMIT $limit`,
        {
          $sid: sessionId,
          $from: fromSeq,
          $to: toSeq,
          $limit: limit,
          ...Object.fromEntries(types.map((t, i) => [`$t${i}`, t])),
        },
      );
    } else {
      rows = this.all<EventRow>(
        `SELECT * FROM session_event
         WHERE session_id = $sid AND seq >= $from AND seq <= $to
         ORDER BY seq ASC LIMIT $limit`,
        {
          $sid: sessionId,
          $from: fromSeq,
          $to: toSeq,
          $limit: limit,
        },
      );
    }
    return rows.map(rowToEvent);
  }

  /**
   * §P2-C — 与 read() 等价的语义，但返回 render-friendly 形状（payload 已反序列化）。
   *   给 SessionHistoryService 用于按 sid 全量 / 增量拉 events（renderer 重启恢复 / 切到历史会话）。
   *   - fromSeq 缺省 0（与 read 一致）；语义为**排他边界**：只返回 seq > fromSeq
   *     （caller 传「已见过的最大 seq」，不能把边界事件再回放一次 —— 否则
   *     message.appended(user) 会在 renderer 侧重复追加成两条）
   *   - limit 缺省 1000；硬上限 5000（与 scanForSearch 同档）
   *   - 不递归 lastSeq：caller 用 events 数组末尾 .seq 自取
   */
  readEventsForSession(
    sessionId: SessionId,
    opts: { fromSeq?: number; limit?: number } = {},
  ): Array<{
    seq: number;
    type: string;
    payload: unknown;
    runId: string | null;
    at: string;
  }> {
    const fromSeq = opts.fromSeq ?? 0;
    const rawLimit = opts.limit ?? 1000;
    const limit = Math.min(Math.max(rawLimit, 1), 5000);
    const rows = this.db
      .prepare<[string, number, number], EventRow>(
        `SELECT session_id, seq, event_id, type, run_id, at, payload
         FROM session_event
         WHERE session_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(sessionId, fromSeq, limit);
    return rows.map((r) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(r.payload) as unknown;
      } catch {
        payload = null; // §0.1 hard rule 10：坏 payload 静默
      }
      return {
        seq: r.seq,
        type: r.type,
        payload,
        runId: r.run_id,
        at: r.at,
      };
    });
  }

  /**
   * 跨会话按时间倒序取最近的事件（设置页「最近审批」等轻量聚合用）。
   *   * types 为空 → 返回空数组（避免误扫全表）
   *   * limit 硬上限 500
   *   * 带上 session.title（LEFT JOIN），前端不用二次查询
   *   * 坏 payload 静默为 null（§0.1 hard rule 10）
   */
  listRecentEvents(opts: { types: readonly string[]; limit?: number }): Array<{
    sessionId: SessionId;
    sessionTitle: string | null;
    seq: number;
    type: string;
    runId: string | null;
    at: string;
    payload: unknown;
  }> {
    const types = opts.types.filter((t) => t.length > 0);
    if (types.length === 0) return [];
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 500);
    const placeholders = types.map((_, i) => `$t${i}`).join(',');
    const rows = this.all<{
      session_id: string;
      session_title: string | null;
      seq: number;
      type: string;
      run_id: string | null;
      at: string;
      payload: string;
    }>(
      `SELECT e.session_id AS session_id, s.title AS session_title, e.seq AS seq,
              e.type AS type, e.run_id AS run_id, e.at AS at, e.payload AS payload
         FROM session_event e
         LEFT JOIN session s ON s.id = e.session_id
         WHERE e.type IN (${placeholders})
         ORDER BY e.at DESC, e.seq DESC
         LIMIT $limit`,
      {
        ...Object.fromEntries(types.map((t, i) => [`$t${i}`, t])),
        $limit: limit,
      },
    );
    return rows.map((r) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(r.payload) as unknown;
      } catch {
        payload = null;
      }
      return {
        sessionId: r.session_id as SessionId,
        sessionTitle: r.session_title,
        seq: r.seq,
        type: r.type,
        runId: r.run_id,
        at: r.at,
        payload,
      };
    });
  }

  lastSeq(sessionId: SessionId): number {
    const row = this.db
      .prepare<[string], { seq: number }>(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM session_event WHERE session_id = ?',
      )
      .get(sessionId);
    return row?.seq ?? 0;
  }

  /**
   * §Run-process — 拉单个 run 的全部事件（按 run_id 列过滤）。
   *
   *   用途：用户点开「运行过程」时懒加载该 run 的明细（思考全文 + 工具结果）。
   *   走 idx_event_run (session_id, run_id, seq) 索引 → 与会话总长度无关。
   *
   *   兼容老数据：老版本落的 tool.call.completed **没有 runId** → run_id 列为 NULL
   *   → 按 run_id 查不到。因此这里额外做一次「本 run 的 tool.call.requested 里的
   *   toolCallId → 找 run_id IS NULL 的 tool.call.completed」的补查，
   *   让老会话的工具结果也能懒加载出来。
   */
  readEventsForRun(
    sessionId: SessionId,
    runId: string,
  ): Array<{
    seq: number;
    type: string;
    payload: unknown;
    runId: string | null;
    at: string;
  }> {
    const decode = (
      r: EventRow,
    ): {
      seq: number;
      type: string;
      payload: unknown;
      runId: string | null;
      at: string;
    } => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(r.payload) as unknown;
      } catch {
        payload = null; // §0.1 hard rule 10：坏 payload 静默
      }
      return { seq: r.seq, type: r.type, payload, runId: r.run_id, at: r.at };
    };

    const rows = this.db
      .prepare<[string, string], EventRow>(
        `SELECT session_id, seq, event_id, type, run_id, at, payload
         FROM session_event
         WHERE session_id = ? AND run_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId, runId);

    // 补查：老数据的 tool.call.completed（run_id IS NULL）——按 toolCallId 配对本 run。
    const toolCallIds = rows
      .filter((r) => r.type === 'tool.call.requested')
      .map((r) => {
        try {
          const p = JSON.parse(r.payload) as { toolCallId?: unknown };
          return typeof p.toolCallId === 'string' ? p.toolCallId : null;
        } catch {
          return null;
        }
      })
      .filter((v): v is string => v !== null);

    if (toolCallIds.length > 0) {
      const placeholders = toolCallIds.map(() => '?').join(',');
      const legacy = this.db
        .prepare<unknown[], EventRow>(
          `SELECT session_id, seq, event_id, type, run_id, at, payload
           FROM session_event
           WHERE session_id = ? AND type = 'tool.call.completed' AND run_id IS NULL
             AND json_extract(payload, '$.toolCallId') IN (${placeholders})
           ORDER BY seq ASC`,
        )
        .all(sessionId, ...toolCallIds);
      for (const r of legacy) {
        if (!rows.some((x) => x.seq === r.seq)) rows.push(r);
      }
      rows.sort((a, b) => a.seq - b.seq);
    }

    return rows.map(decode);
  }

  fold(sessionId: SessionId, toSeq?: number): SessionState {
    const seqs = toSeq ?? Number.MAX_SAFE_INTEGER;
    const rows = this.db
      .prepare<[string, number], EventRow>(
        `SELECT * FROM session_event WHERE session_id = ? AND seq <= ? ORDER BY seq ASC`,
      )
      .all(sessionId, seqs) as unknown as EventRow[];

    let foldedSeq = 0;
    let status: SessionState['status'] = 'idle';
    for (const row of rows) {
      foldedSeq = row.seq;
      const projected = projectedSessionStatusForType(row.type);
      if (projected !== null) status = projected;
    }

    // fold 必须「相同事件流 → 相同状态」（SPEC §4.3 不变量 5、§12.3 纯函数要求），
    // 时间戳只能来自事件流本身，绝不在折叠过程中读挂钟（否则两次 fold 相差数毫秒，幂等被破坏）。
    const { createdAt, updatedAt } = this.resolveFoldTimestamps(sessionId, rows);

    return {
      session: {
        id: sessionId,
        title: '',
        workspaceRoot: '',
        // [PROGRESS §84] / ADR-0066 — fold 是兜底路径；projectKey/activeSkill/activeModelId
        //   在纯事件流不可得，持久层有 session 行时 resolveSessionFallback 会
        //   再覆盖；此处先用空品牌占位，调用方必须在 finalize 前 patch
        projectKey: '' as ProjectKeyId,
        activeSkill: null,
        // §19 M5+ / v1.92+ Models-rescue：activeModelId 同上占位 null（被 fallback 覆盖）
        activeModelId: null,
        profileId: '',
        status,
        parentSessionId: null,
        createdAt,
        updatedAt,
        lastEventSeq: foldedSeq,
        budget: {
          maxTokensPerRun: null,
          maxCostUsdPerRun: null,
          maxTokensPerSession: null,
          maxCostUsdPerSession: null,
          maxToolCallsPerRun: null,
          maxWallClockMsPerRun: null,
          onExceed: 'warn',
        },
        totals: EMPTY_RUN_USAGE,
        tags: [],
      },
      foldedSeq,
      totals: EMPTY_RUN_USAGE,
      status,
    };
  }

  // 折叠时间戳解析：首/末事件的 at 即权威时间；事件流为空（或被 toSeq 截断到 0 条）时
  // 回退到已持久化的 session 行，仍缺失则用纪元占位，保证 fold 结果确定可复现。
  private resolveFoldTimestamps(
    sessionId: SessionId,
    rows: EventRow[],
  ): { createdAt: IsoTimestamp; updatedAt: IsoTimestamp } {
    const firstAt = rows[0]?.at ?? null;
    const lastAt = rows[rows.length - 1]?.at ?? null;
    if (firstAt !== null && lastAt !== null) {
      return { createdAt: firstAt as IsoTimestamp, updatedAt: lastAt as IsoTimestamp };
    }
    const persisted = this.get<{ created_at: string; updated_at: string }>(
      'SELECT created_at, updated_at FROM session WHERE id = $id',
      { $id: sessionId },
    );
    return {
      createdAt: (firstAt ?? persisted?.created_at ?? EPOCH_ISO) as IsoTimestamp,
      updatedAt: (lastAt ?? persisted?.updated_at ?? EPOCH_ISO) as IsoTimestamp,
    };
  }

  truncateAfter(sessionId: SessionId, seq: number): void {
    this.db
      .prepare('DELETE FROM session_event WHERE session_id = ? AND seq > ?')
      .run(sessionId, seq);
  }

  /**
   * §P2-D — 删除整个 session 的全部 events。返回被删行数。
   *   不带事务：caller 应在事务里调以保证 sessions 表 + events 表的原子性。
   */
  deleteAllForSession(sessionId: SessionId): number {
    const r = this.db.prepare('DELETE FROM session_event WHERE session_id = ?').run(sessionId);
    return r.changes;
  }

  /**
   * §P2-D — 批量删 events。ids 长度 0 → 全删（不推荐；只在「全清」场景用）。
   */
  deleteManyForSessions(opts: { ids?: readonly SessionId[]; all?: boolean }): number {
    if (opts.all === true) {
      return this.db.prepare('DELETE FROM session_event').run().changes;
    }
    if (opts.ids && opts.ids.length > 0) {
      const stmt = this.db.prepare('DELETE FROM session_event WHERE session_id = ?');
      let n = 0;
      const ids = opts.ids;
      const tx = this.db.transaction(() => {
        for (const id of ids) {
          n += stmt.run(id).changes;
        }
      });
      tx();
      return n;
    }
    return 0;
  }

  /**
   * §19 M5-09 / ADR-0046：扫描 events 用于全文搜索。
   *   * 按 type 前缀过滤（如 'message.' → message.created / message.delta / …）
   *   * 可选 projectKey（走 JOIN session 取 session.project_key）
   *   * payloadText = session_event.payload 列（canonicalStringify 形态），
   *     由 service 层做 RegExp 二次过滤 + snippet 抽取
   *   * limit 硬上限 5000（service 层同样有 cap 守门）
   *   * 使用位置参数（不用 $ 占位）—— better-sqlite3 直接支持，
   *     且与该类其它方法一致（read/lastSeq/fold 都走 prepare(...).all(...)）。
   */
  scanForSearch(opts: { projectKey?: string; typePrefix?: string; limit?: number }): Array<{
    sessionId: SessionId;
    seq: number;
    type: string;
    runId: string | null;
    at: string;
    payloadText: string;
  }> {
    const limit = Math.min(opts.limit ?? 5000, 5000);
    const where: string[] = [];
    const positional: unknown[] = [];
    if (opts.typePrefix && opts.typePrefix.length > 0) {
      where.push('e.type LIKE ?');
      positional.push(`${opts.typePrefix}%`);
    }
    if (opts.projectKey) {
      where.push('s.project_key = ?');
      positional.push(opts.projectKey);
    }
    const whereSql = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;
    positional.push(limit);
    const rows = this.db
      .prepare(
        `SELECT e.session_id AS session_id, e.seq AS seq, e.type AS type,
                e.run_id AS run_id, e.at AS at, e.payload AS payload
         FROM session_event e
         INNER JOIN session s ON s.id = e.session_id
         ${whereSql}
         ORDER BY e.session_id ASC, e.seq ASC
         LIMIT ?`,
      )
      .all(...positional) as unknown as Array<{
      session_id: string;
      seq: number;
      type: string;
      run_id: string | null;
      at: string;
      payload: string;
    }>;
    return rows.map((r) => ({
      sessionId: r.session_id as SessionId,
      seq: r.seq,
      type: r.type,
      runId: r.run_id,
      at: r.at,
      payloadText: r.payload,
    }));
  }
}

function rowToEvent(row: EventRow): SessionEvent {
  const payload = JSON.parse(row.payload) as SessionEvent;
  return payload;
}

function projectedSessionStatus(event: SessionEvent): SessionStatus | null {
  return projectedSessionStatusForType(event.type);
}

function projectedSessionStatusForType(type: string): SessionStatus | null {
  switch (type) {
    case 'session.created':
      return 'running';
    case 'run.completed':
      return 'idle';
    case 'run.interrupted':
      return 'interrupted';
    case 'permission.requested':
      return 'awaiting_permission';
    case 'permission.decided':
      return 'running';
    default:
      return null;
  }
}
