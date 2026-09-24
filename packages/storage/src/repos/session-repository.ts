import type { Budget, IsoTimestamp, Session, SessionId, SessionStatus } from '@shanhai/contracts';
import { EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { Repository } from './repository.ts';

export interface SessionRow {
  id: string;
  parent_session_id: string | null;
  title: string;
  workspace_root: string;
  project_key: string;
  profile_id: string;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  last_event_seq: number;
  budget_json: string;
  totals_json: string;
  tags_json: string;
}

function rowToSession(row: SessionRow): Session {
  return {
    id: row.id as SessionId,
    title: row.title,
    workspaceRoot: row.workspace_root,
    profileId: row.profile_id,
    status: row.status,
    parentSessionId: row.parent_session_id ? (row.parent_session_id as SessionId) : null,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
    lastEventSeq: row.last_event_seq,
    budget: JSON.parse(row.budget_json) as Budget,
    totals: JSON.parse(row.totals_json) as Session['totals'],
    tags: JSON.parse(row.tags_json) as string[],
  };
}

export interface CreateSessionInput {
  id: SessionId;
  workspaceRoot: string;
  projectKey: string;
  profileId: string;
  budget: Budget;
  parentSessionId?: SessionId | null;
  title?: string;
}

export class SessionRepository extends Repository {
  create(input: CreateSessionInput): Session {
    const now = new Date().toISOString();
    this.run(
      `INSERT INTO session (
        id, parent_session_id, title, workspace_root, project_key, profile_id, status,
        created_at, updated_at, last_event_seq, budget_json, totals_json, tags_json
      ) VALUES ($id, $parent_session_id, $title, $workspace_root, $project_key, $profile_id,
        'idle', $created_at, $updated_at, 0, $budget_json, $totals_json, '[]')`,
      {
        $id: input.id,
        $parent_session_id: input.parentSessionId ?? null,
        $title: input.title ?? '',
        $workspace_root: input.workspaceRoot,
        $project_key: input.projectKey,
        $profile_id: input.profileId,
        $created_at: now,
        $updated_at: now,
        $budget_json: JSON.stringify(input.budget),
        $totals_json: JSON.stringify(EMPTY_RUN_USAGE),
      },
    );
    const created = this.getById(input.id);
    if (!created) throw new Error('session not found after insert');
    return created;
  }

  getById(id: SessionId): Session | null {
    const row = this.get<SessionRow>('SELECT * FROM session WHERE id = $id', { $id: id });
    return row ? rowToSession(row) : null;
  }

  list(limit = 100, status?: SessionStatus): Session[] {
    const rows = status
      ? this.all<SessionRow>(
          'SELECT * FROM session WHERE status = $status ORDER BY updated_at DESC LIMIT $limit',
          { $status: status, $limit: limit },
        )
      : this.all<SessionRow>('SELECT * FROM session ORDER BY updated_at DESC LIMIT $limit', {
          $limit: limit,
        });
    return rows.map(rowToSession);
  }

  setStatus(id: SessionId, status: SessionStatus): void {
    this.run('UPDATE session SET status = $status, updated_at = $now WHERE id = $id', {
      $status: status,
      $now: new Date().toISOString(),
      $id: id,
    });
  }

  updateLastEventSeq(id: SessionId, seq: number): void {
    this.run('UPDATE session SET last_event_seq = $seq, updated_at = $now WHERE id = $id', {
      $seq: seq,
      $now: new Date().toISOString(),
      $id: id,
    });
  }

  updateTotals(id: SessionId, totals: Session['totals']): void {
    this.run('UPDATE session SET totals_json = $totals, updated_at = $now WHERE id = $id', {
      $totals: JSON.stringify(totals),
      $now: new Date().toISOString(),
      $id: id,
    });
  }
}
