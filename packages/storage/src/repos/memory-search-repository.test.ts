// P0/P1 — MemorySearchRepository 单测
//   覆盖：FTS 分词/检索、scope 语义（项目隔离 + 用户级可见）、向量 BLOB、曝光日志。

import { newMemoryId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { MemoryRepository } from './memory-repository.ts';
import {
  decodeVector,
  encodeVector,
  MemorySearchRepository,
  tokenizeForMemoryFts,
  tokenizeForMemoryFtsQuery,
} from './memory-search-repository.ts';

function boot(): {
  db: ReturnType<typeof openDb>;
  repo: MemoryRepository;
  search: MemorySearchRepository;
} {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  return { db, repo: new MemoryRepository(db), search: new MemorySearchRepository(db) };
}

function seed(
  repo: MemoryRepository,
  search: MemorySearchRepository,
  content: string,
  scope: Record<string, string>,
) {
  const entry = repo.create({
    id: newMemoryId(),
    layer: 'longterm',
    kind: 'project_convention',
    content,
    scope,
    status: 'active',
    confidence: 0.9,
    source: { type: 'user_explicit', messageId: 'm1' as never },
    tags: [],
  });
  search.upsert(entry);
  return entry;
}

describe('tokenizeForMemoryFts', () => {
  it('中文按 bigram、英文按词切分', () => {
    expect(tokenizeForMemoryFts('用 pnpm 管理依赖')).toEqual([
      '用',
      'pnpm',
      '管理',
      '理依',
      '依赖',
    ]);
  });

  it('单字中文保留、单字母英文丢弃', () => {
    expect(tokenizeForMemoryFts('a 好')).toEqual(['好']);
  });
});

describe('MemorySearchRepository — FTS', () => {
  it('中文 query 能命中（bigram 预分词）', () => {
    const { db, repo, search } = boot();
    try {
      const a = seed(repo, search, '本项目统一用 pnpm 管理依赖', {
        projectKey: 'proj-A',
        userId: 'u1',
      });
      seed(repo, search, '项目 B 使用 yarn', { projectKey: 'proj-B', userId: 'u1' });

      const hits = search.searchFts('pnpm 依赖', {
        scope: { projectKey: 'proj-A', userId: 'u1' },
        limit: 10,
      });
      expect(hits.map((h) => h.id)).toEqual([a.id]);
    } finally {
      closeDb(db);
    }
  });

  it('ensureFtsIndexed 对账：直接 repo.create 未 upsert 时自动重建', () => {
    const { db, repo, search } = boot();
    try {
      const entry = repo.create({
        id: newMemoryId(),
        layer: 'longterm',
        kind: 'pitfall',
        content: '不要用 git add -A',
        scope: { userId: 'u1' },
        status: 'active',
        confidence: 1,
        source: { type: 'user_explicit', messageId: 'm2' as never },
        tags: [],
      });
      const rebuilt = search.ensureFtsIndexed();
      expect(rebuilt.rebuilt).toBe(true);

      const hits = search.searchFts('git add', {
        scope: { userId: 'u1' },
        limit: 10,
      });
      expect(hits.map((h) => h.id)).toEqual([entry.id]);
    } finally {
      closeDb(db);
    }
  });

  it('删除条目后 FTS 同步移除', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, '永远不要提交 .env', { userId: 'u1' });
      repo.remove(entry.id);
      search.remove(entry.id);
      expect(search.searchFts('提交', { scope: { userId: 'u1' }, limit: 10 })).toHaveLength(0);
    } finally {
      closeDb(db);
    }
  });
});

describe('MemorySearchRepository — scope 语义', () => {
  it('项目条目严格隔离；无 projectKey 的用户级条目在项目会话可见', () => {
    const { db, repo, search } = boot();
    try {
      const a = seed(repo, search, '项目 A 用 pnpm', { projectKey: 'proj-A', userId: 'u1' });
      const b = seed(repo, search, '项目 B 用 yarn', { projectKey: 'proj-B', userId: 'u1' });
      const userLevel = seed(repo, search, '用户偏好中文回复', { userId: 'u1' });

      const inA = search.listCandidates({
        layers: ['longterm'],
        scope: { projectKey: 'proj-A', userId: 'u1' },
        limit: 10,
      });
      const ids = inA.map((e) => e.id);
      expect(ids).toContain(a.id);
      expect(ids).toContain(userLevel.id);
      expect(ids).not.toContain(b.id);

      const userOnly = search.listCandidates({
        layers: ['longterm'],
        scope: { userId: 'u1' },
        limit: 10,
      });
      expect(userOnly.map((e) => e.id)).toEqual([userLevel.id]);
    } finally {
      closeDb(db);
    }
  });

  it('空 scope → fail closed 返回空', () => {
    const { db, repo, search } = boot();
    try {
      seed(repo, search, '任意记忆', { userId: 'u1' });
      expect(search.listCandidates({ layers: ['longterm'], scope: {}, limit: 10 })).toHaveLength(0);
      expect(search.searchFts('记忆', { scope: {}, limit: 10 })).toHaveLength(0);
    } finally {
      closeDb(db);
    }
  });
});

describe('MemorySearchRepository — 曝光读取 / 归因日志（P3）', () => {
  it('listExposuresByEntry / latestRunForSession', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, '用 pnpm', { userId: 'u1' });
      for (const [runId, rank] of [
        ['r1', 2],
        ['r2', 1],
      ] as const) {
        search.logExposures([
          {
            runId,
            sessionId: 's1',
            entryId: entry.id,
            turnIndex: 1,
            zone: 'volatile',
            rank,
            score: 0.5,
            channels: { fts: 0.3, vector: 0.1, prior: 0.1 },
            tokens: 8,
            injected: true,
          },
        ]);
      }
      const rows = search.listExposuresByEntry(entry.id, 10);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.rank).toBe(1); // created_at DESC：后写入的 r2 在前
      expect(rows[0]?.channels.fts).toBe(0.3);
      expect(rows[0]?.injected).toBe(true);

      expect(search.latestRunForSession('s1')).toBe('r2');
      expect(search.latestRunForSession('s1', 'r2')).toBe('r1');
      expect(search.listRunExposureEntryIds('r1')).toEqual([entry.id]);
    } finally {
      closeDb(db);
    }
  });

  it('logOutcomes 落 memory_outcome', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, '偏好中文', { userId: 'u1' });
      search.logOutcomes([
        {
          runId: 'r1',
          sessionId: 's1',
          entryId: entry.id,
          signal: 'run_success',
          reward: 0.4,
          weight: 0.5,
          evidence: { before: { utility: 0.5 } },
        },
        {
          sessionId: 's1',
          entryId: entry.id,
          signal: 'explicit_useful',
          reward: 1,
          weight: 1,
        },
      ]);
      const rows = db
        .prepare('SELECT signal, reward, weight, evidence_json FROM memory_outcome ORDER BY signal')
        .all() as Array<{
        signal: string;
        reward: number;
        weight: number;
        evidence_json: string | null;
      }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.signal).toBe('explicit_useful');
      expect(rows[1]?.signal).toBe('run_success');
      expect(rows[1]?.evidence_json).toContain('utility');
    } finally {
      closeDb(db);
    }
  });
});

describe('MemorySearchRepository — 向量 / 曝光', () => {
  it('Float32 BLOB 往返一致', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, '向量测试', { userId: 'u1' });
      const vec = [0.1, 0.2, 0.3, 0.4];
      search.upsertVector(entry.id, 'e5-small', 4, vec);
      const got = search.getVectors([entry.id]).get(entry.id);
      expect(got).toBeDefined();
      expect(Array.from(got ?? [])).toEqual(vec.map((v) => Math.fround(v)));
      expect(search.hasVector(entry.id)).toBe(true);
      expect(decodeVector(encodeVector(vec))).toHaveLength(4);
    } finally {
      closeDb(db);
    }
  });

  it('曝光日志落表（含 rank / channels / injected）', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, '曝光测试', { userId: 'u1' });
      search.logExposures([
        {
          runId: 'r1',
          sessionId: 's1',
          entryId: entry.id,
          turnIndex: 2,
          zone: 'volatile',
          rank: 1,
          score: 0.42,
          channels: { fts: 0.3, vector: 0.1, prior: 0.02 },
          tokens: 12,
          injected: true,
        },
        {
          sessionId: 's1',
          entryId: entry.id,
          turnIndex: 2,
          zone: 'volatile',
          rank: 1,
          score: 0.42,
          channels: { fts: 0.3, vector: 0.1, prior: 0.02 },
          tokens: 12,
          injected: false,
        },
      ]);
      const rows = db
        .prepare(
          'SELECT run_id, injected, channels_json, rank FROM memory_exposure ORDER BY injected DESC',
        )
        .all() as Array<{
        run_id: string | null;
        injected: number;
        channels_json: string;
        rank: number;
      }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.injected).toBe(1);
      expect(rows[0]?.run_id).toBe('r1');
      expect(JSON.parse(rows[0]?.channels_json ?? '{}')).toEqual({
        fts: 0.3,
        vector: 0.1,
        prior: 0.02,
      });
      expect(rows[1]?.injected).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  // P4：触发器落库 / 归档影子召回 / 曝光计数
  it('trigger_json 往返，listWithTriggers 只返回带触发条件的条目', () => {
    const { db, repo, search } = boot();
    try {
      const entry = repo.create({
        id: newMemoryId(),
        layer: 'longterm',
        kind: 'workflow',
        content: '跑测试前先编译',
        scope: { projectKey: 'p1', userId: 'u1' },
        status: 'active',
        confidence: 0.8,
        source: { type: 'user_explicit', messageId: 'm1' as never },
        tags: [],
        trigger: { type: 'command', command: 'pnpm test' },
      });
      search.upsert(entry);
      expect(repo.getById(entry.id)?.trigger).toEqual({ type: 'command', command: 'pnpm test' });
      const withTriggers = repo.listWithTriggers({ projectKey: 'p1', userId: 'u1' });
      expect(withTriggers.map((e) => e.id)).toEqual([entry.id]);
    } finally {
      closeDb(db);
    }
  });

  it('searchFts 可放宽到 archived（归档影子召回）', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, 'pnpm 依赖锁定', { projectKey: 'p1', userId: 'u1' });
      repo.archive(entry.id);
      expect(
        search.searchFts('pnpm', {
          scope: { projectKey: 'p1', userId: 'u1' },
          limit: 5,
        }),
      ).toEqual([]);
      const archived = search.searchFts('pnpm', {
        scope: { projectKey: 'p1', userId: 'u1' },
        limit: 5,
        statuses: ['archived'],
      });
      expect(archived.map((h) => h.id)).toEqual([entry.id]);
    } finally {
      closeDb(db);
    }
  });

  it('countExposuresSince 按 entry + zone 统计', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, '复活测试', { userId: 'u1' });
      search.logExposures([
        {
          sessionId: 's1',
          entryId: entry.id,
          turnIndex: 1,
          zone: 'archived_probe',
          rank: 1,
          score: 0,
          channels: { fts: 1, vector: 0, prior: 0 },
          tokens: 1,
          injected: false,
        },
        {
          sessionId: 's1',
          entryId: entry.id,
          turnIndex: 2,
          zone: 'archived_probe',
          rank: 1,
          score: 0,
          channels: { fts: 1, vector: 0, prior: 0 },
          tokens: 1,
          injected: false,
        },
      ]);
      expect(search.countExposuresSince(entry.id, '2000-01-01T00:00:00.000Z')).toBe(2);
      expect(search.countExposuresSince(entry.id, '2000-01-01T00:00:00.000Z', 'volatile')).toBe(0);
    } finally {
      closeDb(db);
    }
  });
});

describe('MemorySearchRepository — 性能与保留策略', () => {
  it('查询分词去重并限制 32 个 token', () => {
    expect(tokenizeForMemoryFtsQuery('pnpm pnpm 依赖')).toEqual(['pnpm', '依赖']);

    const long = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥东西南北上下左右前后内外大小多少';
    const tokens = tokenizeForMemoryFtsQuery(long);
    expect(long.length - 1).toBeGreaterThan(32);
    expect(tokens).toHaveLength(32);
    expect(new Set(tokens).size).toBe(32);
  });

  it('FTS 行数对账按 60 秒节流', () => {
    const { db, search } = boot();
    try {
      expect(search.maybeEnsureFtsIndexed(1_000)).not.toBeNull();
      expect(search.maybeEnsureFtsIndexed(2_000)).toBeNull();
      expect(search.maybeEnsureFtsIndexed(1_000 + 60_001)).not.toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it('pruneExposures / pruneOutcomes 只删除窗口外数据', () => {
    const { db, repo, search } = boot();
    try {
      const entry = seed(repo, search, '保留策略', { userId: 'u1' });
      for (const sessionId of ['s-old', 's-new']) {
        search.logExposures([
          {
            sessionId,
            entryId: entry.id,
            turnIndex: 1,
            zone: 'volatile',
            rank: 1,
            score: 0.5,
            channels: { fts: 0.3, vector: 0.1, prior: 0.1 },
            tokens: 4,
            injected: true,
          },
        ]);
        search.logOutcomes([
          { sessionId, entryId: entry.id, signal: 'run_success', reward: 0.4, weight: 0.5 },
        ]);
      }
      db.prepare(
        "UPDATE memory_exposure SET created_at = '2000-01-01T00:00:00.000Z' WHERE session_id = 's-old'",
      ).run();
      db.prepare(
        "UPDATE memory_outcome SET created_at = '2000-01-01T00:00:00.000Z' WHERE session_id = 's-old'",
      ).run();

      expect(search.pruneExposures('2020-01-01T00:00:00.000Z')).toBe(1);
      expect(search.pruneOutcomes('2020-01-01T00:00:00.000Z')).toBe(1);

      const exposureSessions = (
        db.prepare('SELECT session_id FROM memory_exposure').all() as Array<{
          session_id: string;
        }>
      ).map((r) => r.session_id);
      expect(exposureSessions).toEqual(['s-new']);
      const outcomeSessions = (
        db.prepare('SELECT session_id FROM memory_outcome').all() as Array<{
          session_id: string;
        }>
      ).map((r) => r.session_id);
      expect(outcomeSessions).toEqual(['s-new']);
    } finally {
      closeDb(db);
    }
  });
});
