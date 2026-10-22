// P2 — MemoryPackRepository 单测：发布 / 旧版本退役 / 历史 / 下线

import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { MemoryPackRepository } from './memory-pack-repository.ts';

function boot() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  return { db, repo: new MemoryPackRepository(db) };
}

function input(version: number, contentHash: string, text: string) {
  return {
    id: `pack-${version}`,
    scopeKey: 'proj-1',
    version,
    contentHash,
    entries: [{ id: 'mem-1', contentHash: 'h1' }],
    renderedText: text,
    tokens: 10,
    publishedSessionId: 's1',
    compiledAt: '2026-10-22T00:00:00.000Z' as never,
    publishedAt: '2026-10-22T00:00:00.000Z' as never,
  };
}

describe('MemoryPackRepository', () => {
  it('publish → getPublished / list / nextVersion', () => {
    const { db, repo } = boot();
    try {
      expect(repo.getPublished('proj-1')).toBeNull();
      expect(repo.nextVersion('proj-1')).toBe(1);

      const v1 = repo.publish(input(1, 'h1', '<memory_pack>v1</memory_pack>'));
      expect(v1.status).toBe('published');
      expect(v1.entryCount).toBe(1);
      expect(repo.getPublished('proj-1')?.id).toBe('pack-1');
      expect(repo.nextVersion('proj-1')).toBe(2);

      const v2 = repo.publish(input(2, 'h2', '<memory_pack>v2</memory_pack>'));
      expect(v2.version).toBe(2);
      expect(repo.getPublished('proj-1')?.id).toBe('pack-2');
      // 旧版本保留为 retired
      const all = repo.list('proj-1');
      expect(all.map((p) => p.version)).toEqual([2, 1]);
      expect(all[1]?.status).toBe('retired');
    } finally {
      closeDb(db);
    }
  });

  it('retirePublished：下线后 getPublished 为空，历史仍可查', () => {
    const { db, repo } = boot();
    try {
      repo.publish(input(1, 'h1', '<memory_pack>v1</memory_pack>'));
      expect(repo.retirePublished('proj-1')).toBe(true);
      expect(repo.getPublished('proj-1')).toBeNull();
      expect(repo.list('proj-1')).toHaveLength(1);
      expect(repo.retirePublished('proj-1')).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it('scope 隔离：不同 project 的 published pack 互不影响', () => {
    const { db, repo } = boot();
    try {
      repo.publish(input(1, 'h1', '<memory_pack>p1</memory_pack>'));
      repo.publish({
        ...input(1, 'h2', '<memory_pack>p2</memory_pack>'),
        id: 'pack-p2',
        scopeKey: 'proj-2',
      });
      expect(repo.getPublished('proj-1')?.scopeKey).toBe('proj-1');
      expect(repo.getPublished('proj-2')?.scopeKey).toBe('proj-2');
      expect(repo.nextVersion('proj-2')).toBe(2);
    } finally {
      closeDb(db);
    }
  });

  it('activate：回滚到历史版本，当前版本转 retired', () => {
    const { db, repo } = boot();
    try {
      repo.publish(input(1, 'h1', '<memory_pack>v1</memory_pack>'));
      repo.publish(input(2, 'h2', '<memory_pack>v2</memory_pack>'));
      expect(repo.getPublished('proj-1')?.version).toBe(2);

      const back = repo.activate('proj-1', 1);
      expect(back?.version).toBe(1);
      expect(back?.status).toBe('published');
      expect(back?.pinned).toBe(true);
      expect(repo.getPublished('proj-1')?.version).toBe(1);
      expect(repo.getPublished('proj-1')?.pinned).toBe(true);
      expect(repo.getById('pack-2')?.status).toBe('retired');
      expect(repo.getById('pack-2')?.pinned).toBe(false);
      expect(repo.activate('proj-1', 99)).toBeNull();

      // 新发布解除锁定
      repo.publish(input(3, 'h3', '<memory_pack>v3</memory_pack>'));
      expect(repo.getPublished('proj-1')?.pinned).toBe(false);
    } finally {
      closeDb(db);
    }
  });
});
