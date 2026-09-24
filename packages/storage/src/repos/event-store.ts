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
      rows = this.db
        .prepare(
          `SELECT * FROM session_event
           WHERE session_id = $sid AND seq >= $from AND seq <= $to AND type IN (${placeholders})
           ORDER BY seq ASC LIMIT $limit`,
        )
        .all({
          $sid: sessionId,
          $from: fromSeq,
          $to: toSeq,
          $limit: limit,
          ...Object.fromEntries(types.map((t, i) => [`$t${i}`, t])),
        }) as unknown as EventRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM session_event
           WHERE session_id = $sid AND seq >= $from AND seq <= $to
           ORDER BY seq ASC LIMIT $limit`,
        )
        .all({
          $sid: sessionId,
          $from: fromSeq,
          $to: toSeq,
          $limit: limit,
        }) as unknown as EventRow[];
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

    return {
      session: {
        id: sessionId,
        title: '',
        workspaceRoot: '',
        profileId: '',
        status,
        parentSessionId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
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
