// §7.6 去重候选 scope 语义（修复：空 scope fail-closed + 与 recall 一致的并集语义）

import type { SessionId, TodoItem, TodoStatus } from '@shanhai/contracts';
import { newMemoryId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { MemoryRepository, WorkingMemoryRepository } from './memory-repository.ts';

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

// P0-1 / P0-3：todo 覆盖式写入 —— 保留已完成历史 + 单事务
describe('WorkingMemoryRepository.replaceTodos', () => {
  const SID = 's1' as SessionId;

  function bootTodos() {
    const db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    // working_memory.session_id 有外键，先建 session 行
    db.exec(
      `INSERT INTO session (id, title, workspace_root, project_key, profile_id, status,
         created_at, updated_at, last_event_seq, budget_json, totals_json, tags_json)
       VALUES ('s1', 't', '/tmp', 'p', 'default', 'idle',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0, '{}', '{}', '[]')`,
    );
    return { db, repo: new WorkingMemoryRepository(db) };
  }

  function todo(id: string, status: TodoStatus, position: number): TodoItem {
    return {
      id,
      content: id,
      status,
      priority: 'medium',
      position,
      updatedAt: '2026-01-01T00:00:00.000Z' as TodoItem['updatedAt'],
    };
  }

  function ids(repo: WorkingMemoryRepository): string[] {
    return repo
      .listByComponent(SID, 'todo')
      .map((p) => (p.item as TodoItem).id)
      .sort();
  }

  it('默认只覆盖 pending / in_progress，done / cancelled 历史保留', () => {
    const { db, repo } = bootTodos();
    try {
      repo.replaceTodos(SID, [todo('t1', 'done', 0), todo('t2', 'pending', 1)]);
      repo.replaceTodos(SID, [todo('t2', 'pending', 0), todo('t3', 'in_progress', 1)]);
      expect(ids(repo)).toEqual(['t1', 't2', 't3']);
    } finally {
      closeDb(db);
    }
  });

  it('pruneCompleted=true 时连同历史一起清空', () => {
    const { db, repo } = bootTodos();
    try {
      repo.replaceTodos(SID, [todo('t1', 'done', 0), todo('t2', 'pending', 1)]);
      repo.replaceTodos(SID, [todo('t3', 'pending', 0)], { pruneCompleted: true });
      expect(ids(repo)).toEqual(['t3']);
    } finally {
      closeDb(db);
    }
  });

  it('空数组 + pruneCompleted 清空全部', () => {
    const { db, repo } = bootTodos();
    try {
      repo.replaceTodos(SID, [todo('t1', 'done', 0)]);
      repo.replaceTodos(SID, [], { pruneCompleted: true });
      expect(ids(repo)).toEqual([]);
    } finally {
      closeDb(db);
    }
  });
});
