import type {
  EventId,
  IsoTimestamp,
  RunId,
  SessionEvent,
  SessionId,
  SessionState,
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
      return seq;
    })();

    return nextSeq;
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

  lastSeq(sessionId: SessionId): number {
    const row = this.db
      .prepare<[string], { seq: number }>(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM session_event WHERE session_id = ?',
      )
      .get(sessionId);
    return row?.seq ?? 0;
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
      if (row.type === 'session.created') status = 'running';
      if (row.type === 'run.completed' || row.type === 'run.interrupted') {
        status = 'idle';
      }
      if (row.type === 'permission.requested') status = 'awaiting_permission';
      if (row.type === 'permission.decided') status = 'running';
    }

    // fold 必须「相同事件流 → 相同状态」（SPEC §4.3 不变量 5、§12.3 纯函数要求），
    // 时间戳只能来自事件流本身，绝不在折叠过程中读挂钟（否则两次 fold 相差数毫秒，幂等被破坏）。
    const { createdAt, updatedAt } = this.resolveFoldTimestamps(sessionId, rows);

    return {
      session: {
        id: sessionId,
        title: '',
        workspaceRoot: '',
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
}

function rowToEvent(row: EventRow): SessionEvent {
  const payload = JSON.parse(row.payload) as SessionEvent;
  return payload;
}
