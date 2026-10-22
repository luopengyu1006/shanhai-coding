// P2 — PendingInputRepository（pending_input 表 CRUD）
//
//   职责：把「运行中排队等待发送」的用户消息在本地 SQLite 里做一次落盘，
//   让进程崩溃 / 用户主动重启后还能恢复。
//
//   §3.2 DI：与其它 repo 同型 —— 走 this.db 直接 prepare/run；
//   §0.1 hard rule 10：吞错由 caller 决定（本类不吞，抛给上层 best-effort 包裹）。

import type { IsoTimestamp, PendingInput, SessionId } from '@shanhai/contracts';
import { Repository } from './repository.ts';

interface PendingInputRow {
  id: string;
  session_id: string;
  text: string;
  created_at: string;
}

function rowToRecord(row: PendingInputRow): PendingInput {
  return {
    id: row.id,
    sessionId: row.session_id as SessionId,
    text: row.text,
    createdAt: row.created_at as IsoTimestamp,
  };
}

export interface StoredPendingInputs {
  sessionId: SessionId;
  items: PendingInput[];
}

export class PendingInputRepository extends Repository {
  /** 追加一条（入队）。同一 id 重复写按覆盖处理（幂等）。 */
  insert(item: PendingInput): void {
    this.run(
      `INSERT INTO pending_input (id, session_id, text, created_at)
       VALUES ($id, $sessionId, $text, $createdAt)
       ON CONFLICT(id) DO UPDATE SET text = excluded.text`,
      {
        id: item.id,
        sessionId: item.sessionId,
        text: item.text,
        createdAt: item.createdAt,
      },
    );
  }

  /** 删除单条（派发成功 / 用户取消）。返回是否命中。 */
  remove(id: string): boolean {
    return this.run('DELETE FROM pending_input WHERE id = $id', { id }).changes > 0;
  }

  /** 清空某会话的队列；返回删除条数。 */
  removeBySession(sessionId: SessionId): number {
    return this.run('DELETE FROM pending_input WHERE session_id = $sessionId', { sessionId })
      .changes;
  }

  /** 清空全部队列；返回删除条数。 */
  removeAll(): number {
    return this.run('DELETE FROM pending_input').changes;
  }

  /** 某会话的队列（FIFO：created_at + rowid）。 */
  listBySession(sessionId: SessionId): PendingInput[] {
    return this.all<PendingInputRow>(
      `SELECT id, session_id, text, created_at FROM pending_input
       WHERE session_id = $sessionId
       ORDER BY created_at ASC, rowid ASC`,
      { sessionId },
    ).map(rowToRecord);
  }

  /** 全量队列（启动恢复用）：按会话分组，组内 FIFO。 */
  listAll(): StoredPendingInputs[] {
    const rows = this.all<PendingInputRow>(
      `SELECT id, session_id, text, created_at FROM pending_input
       ORDER BY session_id ASC, created_at ASC, rowid ASC`,
    );
    const bySession = new Map<SessionId, PendingInput[]>();
    for (const row of rows) {
      const item = rowToRecord(row);
      const list = bySession.get(item.sessionId);
      if (list) list.push(item);
      else bySession.set(item.sessionId, [item]);
    }
    return [...bySession.entries()].map(([sessionId, items]) => ({ sessionId, items }));
  }

  /** 该会话是否有排队消息。 */
  has(sessionId: SessionId): boolean {
    return (
      (this.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM pending_input WHERE session_id = $sessionId',
        { sessionId },
      )?.n ?? 0) > 0
    );
  }

  count(): number {
    return this.get<{ n: number }>('SELECT COUNT(*) AS n FROM pending_input')?.n ?? 0;
  }
}
