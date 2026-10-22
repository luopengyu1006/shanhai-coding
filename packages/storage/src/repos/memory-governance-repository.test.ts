// P4 — MemoryGovernanceRepository 单测：待确认队列去重 / 裁决 / 固化记录
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { MemoryGovernanceRepository } from './memory-governance-repository.ts';

function boot() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  return { db, repo: new MemoryGovernanceRepository(db) };
}

describe('MemoryGovernanceRepository', () => {
  it('同一组 entry 的 pending 冲突不重复入队', () => {
    const { db, repo } = boot();
    try {
      const first = repo.enqueueReview({
        scopeKey: 'project:p1',
        kind: 'user_preference',
        reason: 'conflict',
        entryIds: ['a' as never, 'b' as never],
        suggestedAction: 'keep_a',
        summary: '冲突',
      });
      expect(first).not.toBeNull();

      const dup = repo.enqueueReview({
        scopeKey: 'project:p1',
        kind: 'user_preference',
        reason: 'conflict',
        entryIds: ['b' as never, 'a' as never],
        suggestedAction: 'keep_a',
        summary: '同一条冲突换个顺序',
      });
      expect(dup).toBeNull();
      expect(repo.listReviews('project:p1')).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  it('resolveReview 只影响 pending 项', () => {
    const { db, repo } = boot();
    try {
      const item = repo.enqueueReview({
        scopeKey: 'project:p1',
        kind: 'decision',
        reason: 'conflict',
        entryIds: ['a' as never],
        suggestedAction: 'keep_a',
        summary: 'x',
      });
      expect(item).not.toBeNull();
      const resolved = repo.resolveReview(item?.id as string, 'approved');
      expect(resolved?.status).toBe('approved');
      expect(resolved?.resolvedAt).not.toBeNull();
      expect(repo.listReviews('project:p1')).toHaveLength(0);
    } finally {
      closeDb(db);
    }
  });

  it('固化记录可查询并标记回滚', () => {
    const { db, repo } = boot();
    try {
      const rec = repo.recordConsolidation({
        scopeKey: 'project:p1',
        canonicalId: 'new' as never,
        sourceIds: ['a' as never, 'b' as never],
        sourceStatuses: { a: 'active', b: 'candidate' },
        strategy: 'merge',
      });
      expect(rec.sourceIds).toHaveLength(2);
      expect(rec.sourceStatuses?.['a']).toBe('active');
      expect(repo.listConsolidations('project:p1')).toHaveLength(1);

      repo.markReverted(rec.id);
      expect(repo.getConsolidation(rec.id)?.revertedAt).not.toBeNull();
    } finally {
      closeDb(db);
    }
  });

  // P4 修复：跨进程租约锁
  it('job lock：同 owner 可重入，其他 owner 被拒，释放后可获取', () => {
    const { db, repo } = boot();
    try {
      expect(repo.tryAcquireJobLock('consolidate:p1', 'owner-a')).toBe(true);
      expect(repo.tryAcquireJobLock('consolidate:p1', 'owner-a')).toBe(true);
      expect(repo.tryAcquireJobLock('consolidate:p1', 'owner-b')).toBe(false);

      repo.releaseJobLock('consolidate:p1', 'owner-a');
      expect(repo.tryAcquireJobLock('consolidate:p1', 'owner-b')).toBe(true);
    } finally {
      closeDb(db);
    }
  });
});
