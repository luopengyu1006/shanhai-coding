// P0/P1 集成测试 — MemoryService hybrid recall + 曝光日志
//   用真实 SQLite（:memory:）+ InMemoryFileSystem，验证：
//     1) write 后 FTS/向量索引可用
//     2) recall(text) 走 hybrid 并返回相关条目
//     3) exposure 落表（去重：同 run/turn 只记一次）
//     4) update 内容后 FTS 同步更新

import type { MemoryScope, MemorySource } from '@shanhai/contracts';
import {
  closeDb,
  MemoryRepository,
  MemorySearchRepository,
  openDb,
  runMigrations,
  WorkingMemoryRepository,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { DefaultMarkdownWriter, InMemoryFileSystem } from './markdown-serializer.ts';
import type { MemoryEmbeddingPort } from './memory-recall-engine.ts';
import { MemoryService } from './memory-service.ts';
import { MemoryStore } from './memory-store.ts';
import { WorkingMemoryService } from './working-memory.ts';

function makeSource(): MemorySource {
  return { type: 'user_explicit', messageId: 'msg_test' as never };
}

const scope: MemoryScope = { projectKey: 'p1', userId: 'u1' };

function setup() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const repo = new MemoryRepository(db);
  const search = new MemorySearchRepository(db);
  const writer = new DefaultMarkdownWriter(new InMemoryFileSystem());
  const store = new MemoryStore(repo, writer, { root: '/userData', fts: search });
  const working = new WorkingMemoryService(new WorkingMemoryRepository(db));
  const embedding: MemoryEmbeddingPort = {
    model: 'fake-e5',
    dimensions: 2,
    async embed(text, purpose) {
      // query 与 memory 用同一映射：含 pnpm → [1,0]；含 yarn → [0,1]
      if (text.includes('pnpm')) return [1, 0];
      if (text.includes('yarn')) return [0, 1];
      return purpose === 'query' ? [0.5, 0.5] : [0, 0];
    },
  };
  const svc = new MemoryService({ store, repo, working, search, embedding });
  return { db, svc };
}

describe('MemoryService hybrid recall (P1)', () => {
  it('写入后能按 query 召回，并记录曝光', async () => {
    const { db, svc } = setup();
    try {
      const w = await svc.write({
        layer: 'longterm',
        kind: 'user_preference',
        content: '用 pnpm 管理依赖',
        scope,
        source: makeSource(),
      });
      expect(w.ok).toBe(true);

      const r = await svc.recall(
        {
          text: 'pnpm 依赖',
          scope,
          limit: 30,
          minConfidence: 0,
          strategy: 'hybrid',
        },
        {
          topK: 5,
          exposure: {
            sessionId: 's1' as never,
            runId: 'r1' as never,
            turnIndex: 1,
            injected: true,
          },
        },
      );

      expect(r.entries.map((e) => e.content)).toContain('用 pnpm 管理依赖');
      expect(r.hits?.[0]?.channels.fts).toBeGreaterThan(0);

      const rows = db.prepare('SELECT * FROM memory_exposure').all();
      expect(rows).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  it('同一 run + turn 的重复 assemble 不重复记曝光 / 不重复累加 hit', async () => {
    const { db, svc } = setup();
    try {
      await svc.write({
        layer: 'longterm',
        kind: 'user_preference',
        content: '用 pnpm 管理依赖',
        scope,
        source: makeSource(),
      });
      const q = {
        text: 'pnpm',
        scope,
        limit: 30,
        minConfidence: 0,
        strategy: 'hybrid' as const,
      };
      const exposure = {
        sessionId: 's1' as never,
        runId: 'r1' as never,
        turnIndex: 1,
        injected: true,
      };
      const first = await svc.recall(q, { topK: 5, exposure });
      await svc.recall(q, { topK: 5, exposure });

      expect(first.entries).toHaveLength(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM memory_exposure').get()).toEqual({ n: 1 });
      const row = db.prepare('SELECT hit_count FROM memory').get() as { hit_count: number };
      expect(row.hit_count).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it('update 内容后 FTS 同步（旧词不再命中，新词命中）', async () => {
    const { db, svc } = setup();
    try {
      const w = await svc.write({
        layer: 'longterm',
        kind: 'user_preference',
        content: '用 pnpm 管理依赖',
        scope,
        source: makeSource(),
      });
      if (!w.ok) throw new Error('write failed');
      await svc.update(w.value.entry.id, { content: '用 yarn 管理依赖' });

      const oldHit = await svc.recall(
        { text: 'pnpm', scope, limit: 30, minConfidence: 0, strategy: 'hybrid' },
        { topK: 5 },
      );
      const newHit = await svc.recall(
        { text: 'yarn', scope, limit: 30, minConfidence: 0, strategy: 'hybrid' },
        { topK: 5 },
      );
      expect(oldHit.entries.map((e) => e.id)).toContain(w.value.entry.id);
      // 旧词：FTS 通道为 0（只靠先验兜底返回）；新词：FTS 通道 > 0
      expect(oldHit.hits?.[0]?.channels.fts ?? 0).toBe(0);
      expect(newHit.hits?.[0]?.channels.fts ?? 0).toBeGreaterThan(0);
    } finally {
      closeDb(db);
    }
  });

  it('P3：曝光 → why / feedback / run 成功 → utility 闭环', async () => {
    const { db, svc } = setup();
    try {
      const w = await svc.write({
        layer: 'longterm',
        kind: 'user_preference',
        content: '用 pnpm 管理依赖',
        scope,
        source: makeSource(),
      });
      if (!w.ok) throw new Error('write failed');
      const entryId = w.value.entry.id;

      await svc.recall(
        { text: 'pnpm', scope, limit: 30, minConfidence: 0, strategy: 'hybrid' },
        {
          topK: 5,
          exposure: {
            sessionId: 's1' as never,
            runId: 'r1' as never,
            turnIndex: 1,
            injected: true,
          },
        },
      );

      const why = svc.why(entryId);
      expect(why).toHaveLength(1);
      expect(why[0]?.injected).toBe(true);

      const fb = await svc.feedback({ id: entryId, signal: 'useful' });
      expect(fb.ok).toBe(true);
      if (fb.ok) expect(fb.value.utility ?? 0).toBeGreaterThan(0.5);

      await svc.recordRunOutcome({
        runId: 'r1' as never,
        sessionId: 's1' as never,
        success: true,
      });
      const after = await svc.getById(entryId);
      expect(after?.utility ?? 0).toBeGreaterThan(0.6);
    } finally {
      closeDb(db);
    }
  });
});
