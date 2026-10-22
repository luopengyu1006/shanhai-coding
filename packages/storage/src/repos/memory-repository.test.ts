// §7.6 去重候选 scope 语义（修复：空 scope fail-closed + 与 recall 一致的并集语义）
import { newMemoryId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { MemoryRepository } from './memory-repository.ts';

function boot() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  return { db, repo: new MemoryRepository(db) };
}

function seed(
  repo: MemoryRepository,
  content: string,
  scope: Record<string, string>,
  kind: 'workflow' | 'user_preference' = 'workflow',
) {
  return repo.create({
    id: newMemoryId(),
    layer: 'longterm',
    kind,
    content,
    scope,
    status: 'active',
    confidence: 0.8,
    source: { type: 'user_explicit', messageId: 'm1' as never },
    tags: [],
  });
}

describe('MemoryRepository.findCandidatesForDedupe — scope', () => {
  it('空 scope → 返回空（fail-closed）', () => {
    const { db, repo } = boot();
    try {
      seed(repo, '任意记忆', { userId: 'u1' });
      expect(repo.findCandidatesForDedupe({ kind: 'workflow', scope: {} })).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('项目 + 用户：包含本项目条目与本人用户级条目，不串到其他项目/用户', () => {
    const { db, repo } = boot();
    try {
      const mine = seed(repo, '项目 A 的约定', { projectKey: 'proj-A', userId: 'u1' });
      const userLevel = seed(repo, '用户级偏好', { userId: 'u1' }, 'user_preference');
      const otherProject = seed(repo, '项目 B 的约定', { projectKey: 'proj-B', userId: 'u1' });
      const otherUser = seed(repo, '别人的偏好', { userId: 'u2' }, 'user_preference');

      const workflowIds = repo
        .findCandidatesForDedupe({
          kind: 'workflow',
          scope: { projectKey: 'proj-A', userId: 'u1' },
        })
        .map((e) => e.id);
      expect(workflowIds).toEqual([mine.id]);
      expect(workflowIds).not.toContain(otherProject.id);

      const prefIds = repo
        .findCandidatesForDedupe({
          kind: 'user_preference',
          scope: { projectKey: 'proj-A', userId: 'u1' },
        })
        .map((e) => e.id);
      expect(prefIds).toEqual([userLevel.id]);
      expect(prefIds).not.toContain(otherUser.id);
    } finally {
      closeDb(db);
    }
  });

  it('仅项目 / 仅用户 的 scope 语义与 recall 一致', () => {
    const { db, repo } = boot();
    try {
      const project = seed(repo, '项目 A 约定', { projectKey: 'proj-A', userId: 'u1' });
      seed(repo, '项目 B 约定', { projectKey: 'proj-B', userId: 'u1' });
      const userLevel = seed(repo, '用户级约定', { userId: 'u1' });

      expect(
        repo
          .findCandidatesForDedupe({ kind: 'workflow', scope: { projectKey: 'proj-A' } })
          .map((e) => e.id),
      ).toEqual([project.id]);

      expect(
        repo
          .findCandidatesForDedupe({ kind: 'workflow', scope: { userId: 'u1' } })
          .map((e) => e.id),
      ).toEqual([userLevel.id]);
    } finally {
      closeDb(db);
    }
  });
});
