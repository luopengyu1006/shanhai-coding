// P4 — 待确认队列 + 固化记录
//
//   * memory_review_item   : 自动裁决不确定时排队，由用户批准/拒绝
//   * memory_consolidation : canonical ← sources 的映射，供回滚
//
// 设计取舍：
//   - 待确认项只存引用与建议动作（不复制正文），避免与 memory 表双写漂移
//   - 固化记录只追加；回滚写 reverted_at，不物理删除审计线索
import { randomUUID } from 'node:crypto';
import type {
  IsoTimestamp,
  MemoryConsolidationRecord,
  MemoryId,
  MemoryKind,
  MemoryReviewAction,
  MemoryReviewItem,
  MemoryReviewReason,
  MemoryReviewStatus,
  MemoryStatus,
} from '@shanhai/contracts';
import type { DbHandle } from '../db/connection.ts';
import { Repository } from './repository.ts';

interface ReviewRow {
  id: string;
  scope_key: string;
  kind: string;
  reason: string;
  entry_ids_json: string;
  suggested_action: string;
  summary: string;
  status: string;
  created_at: string;
  resolved_at: string | null;
}

function rowToReview(row: ReviewRow): MemoryReviewItem {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    kind: row.kind as MemoryKind,
    reason: row.reason as MemoryReviewReason,
    entryIds: JSON.parse(row.entry_ids_json) as MemoryId[],
    suggestedAction: row.suggested_action as MemoryReviewAction,
    summary: row.summary,
    status: row.status as MemoryReviewStatus,
    createdAt: row.created_at as IsoTimestamp,
    resolvedAt: (row.resolved_at as IsoTimestamp | null) ?? null,
  };
}

export interface EnqueueReviewInput {
  scopeKey: string;
  kind: MemoryKind;
  reason: MemoryReviewReason;
  entryIds: readonly MemoryId[];
  suggestedAction: MemoryReviewAction;
  summary: string;
}

export class MemoryGovernanceRepository extends Repository {
  constructor(db: DbHandle) {
    super(db);
  }

  // ─── 待确认队列 ──────────────────────────────────

  /**
   * 入队；同一 scope + 同一组 entry + 同一 reason 的 pending 项不重复插入。
   *   返回 null = 已存在（调用方不需要重复提示用户）。
   */
  enqueueReview(input: EnqueueReviewInput): MemoryReviewItem | null {
    const key = [...input.entryIds].sort().join(',');
    const pending = this.all<ReviewRow>(
      `SELECT * FROM memory_review_item
        WHERE scope_key = $scope AND reason = $reason AND status = 'pending'`,
      { $scope: input.scopeKey, $reason: input.reason },
    );
    for (const row of pending) {
      const existing = (JSON.parse(row.entry_ids_json) as string[]).sort().join(',');
      if (existing === key) return null;
    }
    const id = `rev_${randomUUID()}`;
    const now = new Date().toISOString();
    this.run(
      `INSERT INTO memory_review_item
        (id, scope_key, kind, reason, entry_ids_json, suggested_action, summary, status, created_at, resolved_at)
       VALUES ($id, $scope, $kind, $reason, $entries, $action, $summary, 'pending', $now, NULL)`,
      {
        $id: id,
        $scope: input.scopeKey,
        $kind: input.kind,
        $reason: input.reason,
        $entries: JSON.stringify(input.entryIds),
        $action: input.suggestedAction,
        $summary: input.summary,
        $now: now,
      },
    );
    return this.getReview(id);
  }

  getReview(id: string): MemoryReviewItem | null {
    const row = this.get<ReviewRow>('SELECT * FROM memory_review_item WHERE id = $id', { $id: id });
    return row ? rowToReview(row) : null;
  }

  listReviews(
    scopeKey: string,
    status: MemoryReviewStatus = 'pending',
    limit = 100,
  ): MemoryReviewItem[] {
    const rows = this.all<ReviewRow>(
      `SELECT * FROM memory_review_item
        WHERE scope_key = $scope AND status = $status
        ORDER BY created_at DESC LIMIT $limit`,
      { $scope: scopeKey, $status: status, $limit: limit },
    );
    return rows.map(rowToReview);
  }

  resolveReview(id: string, status: MemoryReviewStatus): MemoryReviewItem | null {
    this.run(`UPDATE memory_review_item SET status = $status, resolved_at = $now WHERE id = $id`, {
      $status: status,
      $now: new Date().toISOString(),
      $id: id,
    });
    return this.getReview(id);
  }

  // ─── 固化记录 ────────────────────────────────────

  recordConsolidation(input: {
    scopeKey: string;
    canonicalId: MemoryId;
    sourceIds: readonly MemoryId[];
    sourceStatuses?: Record<string, string>;
    strategy: 'merge' | 'conflict_resolve';
  }): MemoryConsolidationRecord {
    const id = `con_${randomUUID()}`;
    this.run(
      `INSERT INTO memory_consolidation
        (id, scope_key, canonical_id, source_ids_json, source_status_json, strategy, created_at, reverted_at)
       VALUES ($id, $scope, $canonical, $sources, $statuses, $strategy, $now, NULL)`,
      {
        $id: id,
        $scope: input.scopeKey,
        $canonical: input.canonicalId,
        $sources: JSON.stringify(input.sourceIds),
        $statuses: JSON.stringify(input.sourceStatuses ?? {}),
        $strategy: input.strategy,
        $now: new Date().toISOString(),
      },
    );
    const record = this.getConsolidation(id);
    if (!record) throw new Error(`consolidation record not found after insert: ${id}`);
    return record;
  }

  getConsolidation(id: string): MemoryConsolidationRecord | null {
    const row = this.get<{
      id: string;
      scope_key: string;
      canonical_id: string;
      source_ids_json: string;
      source_status_json: string | null;
      strategy: string;
      created_at: string;
      reverted_at: string | null;
    }>('SELECT * FROM memory_consolidation WHERE id = $id', { $id: id });
    if (!row) return null;
    return {
      id: row.id,
      scopeKey: row.scope_key,
      canonicalId: row.canonical_id as MemoryId,
      sourceIds: JSON.parse(row.source_ids_json) as MemoryId[],
      ...(row.source_status_json
        ? {
            sourceStatuses: JSON.parse(row.source_status_json) as Record<string, MemoryStatus>,
          }
        : {}),
      strategy: row.strategy as 'merge' | 'conflict_resolve',
      createdAt: row.created_at as IsoTimestamp,
      revertedAt: (row.reverted_at as IsoTimestamp | null) ?? null,
    };
  }

  listConsolidations(scopeKey: string, limit = 20): MemoryConsolidationRecord[] {
    const rows = this.all<{ id: string }>(
      `SELECT id FROM memory_consolidation WHERE scope_key = $scope
        ORDER BY created_at DESC LIMIT $limit`,
      { $scope: scopeKey, $limit: limit },
    );
    return rows
      .map((r) => this.getConsolidation(r.id))
      .filter((r): r is MemoryConsolidationRecord => r !== null);
  }

  markReverted(id: string): void {
    this.run(`UPDATE memory_consolidation SET reverted_at = $now WHERE id = $id`, {
      $now: new Date().toISOString(),
      $id: id,
    });
  }

  // ─── 固化租约锁（跨进程）─────────────────────────
  /**
   * 尝试获取命名任务锁。
   *   - 同 owner 重入 → 续租并返回 true
   *   - 锁已过期 → 抢占
   *   - 其他 owner 持有且未过期 → false
   * 租约而不是事务：固化过程有 embedding await，不能长期持有 SQLite 写事务。
   */
  tryAcquireJobLock(name: string, owner: string, ttlMs = 5 * 60_000): boolean {
    const now = new Date();
    const nowIso = now.toISOString();
    const expires = new Date(now.getTime() + Math.max(1000, ttlMs)).toISOString();
    const tx = this.db.transaction(() => {
      this.run(
        `INSERT OR IGNORE INTO memory_job_lock(name, owner, expires_at)
         VALUES ($name, $owner, $expires)`,
        { $name: name, $owner: owner, $expires: expires },
      );
      const row = this.get<{ owner: string; expires_at: string }>(
        'SELECT owner, expires_at FROM memory_job_lock WHERE name = $name',
        { $name: name },
      );
      if (!row) return false;
      if (row.owner === owner) {
        this.run(
          `UPDATE memory_job_lock SET expires_at = $expires
            WHERE name = $name AND owner = $owner`,
          { $name: name, $owner: owner, $expires: expires },
        );
        return true;
      }
      if (row.expires_at <= nowIso) {
        this.run(
          `UPDATE memory_job_lock SET owner = $owner, expires_at = $expires
            WHERE name = $name AND expires_at <= $now`,
          { $name: name, $owner: owner, $expires: expires, $now: nowIso },
        );
        return true;
      }
      return false;
    });
    return tx();
  }

  releaseJobLock(name: string, owner: string): void {
    this.run('DELETE FROM memory_job_lock WHERE name = $name AND owner = $owner', {
      $name: name,
      $owner: owner,
    });
  }
}
