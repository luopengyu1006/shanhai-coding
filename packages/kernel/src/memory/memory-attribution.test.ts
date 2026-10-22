// P3 — 归因与 utility 单测
//   覆盖：显式反馈、run 成功、用户纠正、降级/晋升、pinned 保护、模型弱信号。

import { type MemoryStatus, newMemoryId } from '@shanhai/contracts';
import {
  closeDb,
  MemoryRepository,
  MemorySearchRepository,
  openDb,
  runMigrations,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { MemoryAttributionService } from './memory-attribution.ts';

const SCOPE = { projectKey: 'p1', userId: 'u1' };

function setup() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const repo = new MemoryRepository(db);
  const index = new MemorySearchRepository(db);
  const svc = new MemoryAttributionService({ repo, index });
  return { db, repo, index, svc };
}

function seed(repo: MemoryRepository, status: MemoryStatus = 'active', confidence = 0.9) {
  return repo.create({
    id: newMemoryId(),
    layer: 'longterm',
    kind: 'user_preference',
    content: '用 pnpm 管理依赖',
    scope: SCOPE,
    status,
    confidence,
    source: { type: 'user_explicit', messageId: 'm1' as never },
    tags: [],
  });
}

describe('MemoryAttributionService', () => {
  it('👍 useful：utility / confidence / confirmations 上升', () => {
    const { db, repo, svc } = setup();
    try {
      const e = seed(repo);
      const r = svc.feedback({ id: e.id, signal: 'useful', sessionId: 's1' as never });
      expect(r.updated).toHaveLength(1);
      const after = repo.getById(e.id);
      expect(after?.utility).toBeCloseTo(0.6, 3);
      expect(after?.confirmations).toBe(1);
      expect(after?.confidence).toBeGreaterThanOrEqual(e.confidence);
    } finally {
      closeDb(db);
    }
  });

  it('👎 not_useful：utility 下降；连续两次 → active 降级为 candidate', () => {
    const { db, repo, svc } = setup();
    try {
      const e = seed(repo);
      svc.feedback({ id: e.id, signal: 'not_useful', sessionId: 's1' as never });
      expect(repo.getById(e.id)?.utility).toBeCloseTo(0.4, 3);
      svc.feedback({ id: e.id, signal: 'not_useful', sessionId: 's1' as never });
      const after = repo.getById(e.id);
      expect(after?.utility).toBeCloseTo(0.32, 3);
      expect(after?.contradictions).toBe(2);
      expect(after?.status).toBe('candidate');
    } finally {
      closeDb(db);
    }
  });

  it('candidate + 3 次确认 + utility ≥0.7 → 晋升 active', () => {
    const { db, repo, svc } = setup();
    try {
      const e = seed(repo, 'candidate', 0.6);
      for (let i = 0; i < 3; i += 1) {
        svc.feedback({ id: e.id, signal: 'useful', sessionId: 's1' as never });
      }
      const after = repo.getById(e.id);
      expect(after?.confirmations).toBe(3);
      expect(after?.utility ?? 0).toBeGreaterThanOrEqual(0.7);
      expect(after?.status).toBe('active');
    } finally {
      closeDb(db);
    }
  });

  it('pinned 永不自动降级', () => {
    const { db, repo, svc } = setup();
    try {
      const e = seed(repo, 'pinned');
      for (let i = 0; i < 3; i += 1) {
        svc.feedback({ id: e.id, signal: 'not_useful', sessionId: 's1' as never });
      }
      expect(repo.getById(e.id)?.status).toBe('pinned');
    } finally {
      closeDb(db);
    }
  });

  it('run 成功：只给该 run 曝光过的条目加分', () => {
    const { db, repo, index, svc } = setup();
    try {
      const exposed = seed(repo);
      const untouched = seed(repo);
      index.logExposures([
        {
          runId: 'r1',
          sessionId: 's1',
          entryId: exposed.id,
          turnIndex: 1,
          zone: 'volatile',
          rank: 1,
          score: 0.5,
          channels: { fts: 0.3, vector: 0.1, prior: 0.1 },
          tokens: 10,
          injected: true,
        },
      ]);
      const result = svc.recordRunSuccess({ runId: 'r1', sessionId: 's1' as never });
      expect(result.updated.map((e) => e.id)).toEqual([exposed.id]);
      expect(repo.getById(exposed.id)?.utility).toBeGreaterThan(0.5);
      expect(repo.getById(untouched.id)?.utility).toBe(0.5);
    } finally {
      closeDb(db);
    }
  });

  it('影子召回（injected=false）不参与归因', () => {
    const { db, repo, index, svc } = setup();
    try {
      const e = seed(repo);
      index.logExposures([
        {
          runId: 'r-shadow',
          sessionId: 's1',
          entryId: e.id,
          turnIndex: 1,
          zone: 'volatile',
          rank: 1,
          score: 0.5,
          channels: { fts: 0.3, vector: 0.1, prior: 0.1 },
          tokens: 10,
          injected: false,
        },
      ]);
      const r = svc.recordRunSuccess({ runId: 'r-shadow', sessionId: 's1' as never });
      expect(r.updated).toHaveLength(0);
      expect(repo.getById(e.id)?.utility).toBe(0.5);
    } finally {
      closeDb(db);
    }
  });

  it('用户纠正：惩罚「上一 run」曝光过的条目（排除当前 run）', () => {
    const { db, repo, index, svc } = setup();
    try {
      const prev = seed(repo);
      index.logExposures([
        {
          runId: 'r-prev',
          sessionId: 's1',
          entryId: prev.id,
          turnIndex: 1,
          zone: 'volatile',
          rank: 1,
          score: 0.5,
          channels: { fts: 0.3, vector: 0.1, prior: 0.1 },
          tokens: 10,
          injected: true,
        },
      ]);
      svc.attributeUserMessage({
        sessionId: 's1' as never,
        currentRunId: 'r-current',
        text: '不对，应该用 yarn 管理依赖',
      });
      const after = repo.getById(prev.id);
      expect(after?.contradictions).toBe(1);
      expect(after?.utility ?? 1).toBeLessThan(0.5);
    } finally {
      closeDb(db);
    }
  });

  it('普通追问不触发负反馈', () => {
    const { db, repo, index, svc } = setup();
    try {
      const e = seed(repo);
      index.logExposures([
        {
          runId: 'r-prev',
          sessionId: 's1',
          entryId: e.id,
          turnIndex: 1,
          zone: 'volatile',
          rank: 1,
          score: 0.5,
          channels: { fts: 0.3, vector: 0.1, prior: 0.1 },
          tokens: 10,
          injected: true,
        },
      ]);
      const r = svc.attributeUserMessage({
        sessionId: 's1' as never,
        currentRunId: 'r-current',
        text: '继续把测试补完',
      });
      expect(r.updated).toHaveLength(0);
      expect(repo.getById(e.id)?.utility).toBe(0.5);
    } finally {
      closeDb(db);
    }
  });

  it('模型自述只是弱信号（α=0.1）', () => {
    const { db, repo, svc } = setup();
    try {
      const e = seed(repo);
      svc.applySignal({
        signal: 'model_reported_useful',
        sessionId: 's1' as never,
        entryId: e.id,
      });
      const after = repo.getById(e.id);
      expect(after?.utility ?? 0).toBeGreaterThan(0.5);
      expect(after?.utility ?? 0).toBeLessThan(0.55);
    } finally {
      closeDb(db);
    }
  });
});
