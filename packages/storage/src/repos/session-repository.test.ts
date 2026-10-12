import { asProviderId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from './../db/connection.ts';
import { runMigrations } from './../db/migration-runner.ts';
import { SessionRepository } from './session-repository.ts';

// §19 M5-09 / ADR-0046：history 相关 repo 方法（listSummaries / setTags /
//   setArchived / exportEventsJson）单测覆盖；create / getById / list 在
//   既有调用点（orchestrator 等）已有覆盖，本卡不重复。

const BUDGET = {
  maxTokensPerRun: null,
  maxCostUsdPerRun: null,
  maxTokensPerSession: null,
  maxCostUsdPerSession: null,
  maxToolCallsPerRun: null,
  maxWallClockMsPerRun: null,
  onExceed: 'warn' as const,
};

function setup() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const repo = new SessionRepository(db);
  return { db, repo };
}

function mkSession(
  repo: SessionRepository,
  id: string,
  opts: {
    title?: string;
    projectKey?: string;
    parentSessionId?: ReturnType<typeof asSessionId> | null;
  } = {},
) {
  repo.create({
    id: asSessionId(id),
    workspaceRoot: '/tmp',
    projectKey: opts.projectKey ?? 'default',
    profileId: asProviderId('default'),
    budget: BUDGET,
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
  });
}

describe('SessionRepository — M5-09 history methods', () => {
  describe('listSummaries', () => {
    it('excludes archived by default', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'foo' });
        mkSession(repo, 's2', { title: 'bar' });
        repo.setArchived(asSessionId('s2'), true);
        const list = repo.listSummaries();
        expect(list.map((s) => s.id)).toEqual(['s1']);
        expect(list[0]?.title).toBe('foo');
      } finally {
        closeDb(db);
      }
    });

    it('includes archived when includeArchived=true', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        mkSession(repo, 's2');
        repo.setArchived(asSessionId('s2'), true);
        const list = repo.listSummaries({ includeArchived: true });
        expect(list.map((s) => s.id).sort()).toEqual(['s1', 's2']);
        expect(list.find((s) => s.id === 's2')?.status).toBe('archived');
      } finally {
        closeDb(db);
      }
    });

    it('filters by projectKey', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { projectKey: 'A' });
        mkSession(repo, 's2', { projectKey: 'B' });
        const list = repo.listSummaries({ projectKey: 'A' });
        expect(list.map((s) => s.id)).toEqual(['s1']);
      } finally {
        closeDb(db);
      }
    });

    it('filters by titleContains (LIKE)', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'auth flow' });
        mkSession(repo, 's2', { title: 'billing refactor' });
        mkSession(repo, 's3', { title: 'random' });
        const list = repo.listSummaries({ titleContains: 'auth' });
        expect(list.map((s) => s.id)).toEqual(['s1']);
      } finally {
        closeDb(db);
      }
    });

    it('respects limit', () => {
      const { db, repo } = setup();
      try {
        for (let i = 0; i < 5; i++) mkSession(repo, `s${i}`);
        const list = repo.listSummaries({ limit: 3 });
        expect(list).toHaveLength(3);
      } finally {
        closeDb(db);
      }
    });

    it('returns summary fields (no events payload, only meta)', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'x' });
        const list = repo.listSummaries();
        const s = list[0];
        expect(s).toBeTruthy();
        expect(s).toMatchObject({
          id: 's1',
          title: 'x',
          projectKey: 'default',
          status: 'idle',
          tags: [],
          parentSessionId: null,
        });
        expect(s).toHaveProperty('createdAt');
        expect(s).toHaveProperty('updatedAt');
      } finally {
        closeDb(db);
      }
    });
  });

  describe('setTags', () => {
    it('writes tags, dedupes + sorts + trims', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        const result = repo.setTags(asSessionId('s1'), ['  foo  ', 'bar', 'foo', '', 'baz']);
        expect(result).toEqual(['bar', 'baz', 'foo']);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.tags).toEqual(['bar', 'baz', 'foo']);
      } finally {
        closeDb(db);
      }
    });

    it('throws when session not found', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.setTags(asSessionId('missing'), ['x'])).toThrow(/session not found/);
      } finally {
        closeDb(db);
      }
    });

    it('updates updatedAt', async () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        const before = repo.getById(asSessionId('s1'))?.updatedAt;
        // 等 5ms 以确保 ISO 时间戳能反映出差别
        await new Promise<void>((r) => setTimeout(r, 5));
        repo.setTags(asSessionId('s1'), ['x']);
        const after = repo.getById(asSessionId('s1'))?.updatedAt;
        expect(after).not.toBe(before);
      } finally {
        closeDb(db);
      }
    });
  });

  describe('setArchived', () => {
    it('archive flips status to archived', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setArchived(asSessionId('s1'), true);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.status).toBe('archived');
      } finally {
        closeDb(db);
      }
    });

    it('unarchive flips status back to idle', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1');
        repo.setArchived(asSessionId('s1'), true);
        repo.setArchived(asSessionId('s1'), false);
        const got = repo.getById(asSessionId('s1'));
        expect(got?.status).toBe('idle');
      } finally {
        closeDb(db);
      }
    });

    it('throws when session not found', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.setArchived(asSessionId('missing'), true)).toThrow(/session not found/);
      } finally {
        closeDb(db);
      }
    });
  });

  describe('exportEventsJson', () => {
    it('returns json with meta + events + version=1', () => {
      const { db, repo } = setup();
      try {
        mkSession(repo, 's1', { title: 'exportable' });
        const r = repo.exportEventsJson(asSessionId('s1'));
        expect(r.eventCount).toBe(0);
        expect(r.byteSize).toBeGreaterThan(0);
        const parsed = JSON.parse(r.json) as {
          version: number;
          exportedAt: string;
          meta: { id: string; title: string; tags: string[] };
          events: unknown[];
        };
        expect(parsed.version).toBe(1);
        expect(parsed.meta.id).toBe('s1');
        expect(parsed.meta.title).toBe('exportable');
        expect(parsed.meta.tags).toEqual([]);
        expect(parsed.events).toEqual([]);
      } finally {
        closeDb(db);
      }
    });

    it('throws when session not found', () => {
      const { db, repo } = setup();
      try {
        expect(() => repo.exportEventsJson(asSessionId('missing'))).toThrow(/session not found/);
      } finally {
        closeDb(db);
      }
    });
  });
});
