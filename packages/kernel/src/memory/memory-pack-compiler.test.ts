// P2 — MemoryPackService 单测
//   覆盖：首次发布、run 内冻结、delta 门槛、手动刷新、内容变更、清空下线、预算上限。

import { type MemoryKind, type MemoryStatus, newMemoryId } from '@shanhai/contracts';
import {
  closeDb,
  MemoryPackRepository,
  MemoryRepository,
  MemorySearchRepository,
  openDb,
  runMigrations,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { type MemoryPackConfig, MemoryPackService } from './memory-pack-compiler.ts';

const SCOPE = { projectKey: 'p1', userId: 'u1' };

function setup(config?: Partial<MemoryPackConfig>) {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const memoryRepo = new MemoryRepository(db);
  const search = new MemorySearchRepository(db);
  const packRepo = new MemoryPackRepository(db);
  let nowMs = Date.parse('2026-10-22T00:00:00.000Z');
  const svc = new MemoryPackService({
    repo: packRepo,
    search,
    now: () => new Date(nowMs),
    ...(config ? { config } : {}),
  });
  return {
    db,
    memoryRepo,
    search,
    packRepo,
    svc,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

function seed(
  memoryRepo: MemoryRepository,
  search: MemorySearchRepository,
  content: string,
  opts: {
    kind?: MemoryKind;
    status?: MemoryStatus;
    confidence?: number;
  } = {},
) {
  const entry = memoryRepo.create({
    id: newMemoryId(),
    layer: 'longterm',
    kind: opts.kind ?? 'user_preference',
    content,
    scope: SCOPE,
    status: opts.status ?? 'active',
    confidence: opts.confidence ?? 0.9,
    source: { type: 'user_explicit', messageId: 'm1' as never },
    tags: [],
  });
  search.upsert(entry);
  return entry;
}

describe('MemoryPackService', () => {
  it('首次 ensurePack 发布 v1；同一 run 复用同一份字节', () => {
    const { db, memoryRepo, search, svc, packRepo } = setup();
    try {
      seed(memoryRepo, search, '用 pnpm 管理依赖');
      const a = svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      expect(a).not.toBeNull();
      expect(a?.version).toBe(1);
      expect(a?.renderedBlock).toContain('<memory_pack>');
      expect(a?.renderedBlock).toContain('pnpm');

      const b = svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      expect(b?.id).toBe(a?.id);
      expect(b?.renderedBlock).toBe(a?.renderedBlock);
      expect(packRepo.list('p1')).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  it('非 epoch 的新增记忆不进 pack（留给 Volatile Slice）', () => {
    const { db, memoryRepo, search, svc, packRepo } = setup({ maxRunsBetweenPublish: 10 });
    try {
      seed(memoryRepo, search, '用 pnpm 管理依赖');
      svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      seed(memoryRepo, search, '优先使用中文回复');

      const nextRun = svc.ensurePack({
        scopeKey: 'p1',
        scope: SCOPE,
        sessionId: 's1',
        runId: 'r2',
      });
      expect(nextRun?.version).toBe(1);
      expect(nextRun?.renderedBlock).not.toContain('中文回复');
      expect(packRepo.list('p1')).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  it('手动 refresh 忽略 delta 门槛并发布 v2', () => {
    const { db, memoryRepo, search, svc } = setup();
    try {
      seed(memoryRepo, search, '用 pnpm 管理依赖');
      svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      seed(memoryRepo, search, '优先使用中文回复');

      const refreshed = svc.refresh({
        scopeKey: 'p1',
        scope: SCOPE,
        sessionId: 's1',
        runId: 'manual',
      });
      expect(refreshed?.version).toBe(2);
      expect(refreshed?.renderedBlock).toContain('中文回复');
    } finally {
      closeDb(db);
    }
  });

  it('内容变更在 epoch 检查时立即发布（changed > 0）', () => {
    const { db, memoryRepo, search, svc } = setup({ maxRunsBetweenPublish: 1 });
    try {
      const entry = seed(memoryRepo, search, '用 pnpm 管理依赖');
      svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      memoryRepo.patch(entry.id, { content: '用 yarn 管理依赖' });

      const after = svc.ensurePack({
        scopeKey: 'p1',
        scope: SCOPE,
        sessionId: 's1',
        runId: 'r2',
      });
      expect(after?.version).toBe(2);
      expect(after?.renderedBlock).toContain('yarn');
      expect(after?.renderedBlock).not.toContain('pnpm');
    } finally {
      closeDb(db);
    }
  });

  it('条目全部归档 → 下线当前 pack', () => {
    const { db, memoryRepo, search, svc, packRepo } = setup();
    try {
      const entry = seed(memoryRepo, search, '临时约定');
      svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      expect(packRepo.getPublished('p1')).not.toBeNull();

      memoryRepo.archive(entry.id);
      const after = svc.refresh({
        scopeKey: 'p1',
        scope: SCOPE,
        sessionId: 's1',
        runId: 'manual',
      });
      expect(after).toBeNull();
      expect(packRepo.getPublished('p1')).toBeNull();

      // 下线后再出现新记忆：版本号必须继续递增（retired v1 占用唯一索引）
      seed(memoryRepo, search, '新的约定');
      const revived = svc.refresh({
        scopeKey: 'p1',
        scope: SCOPE,
        sessionId: 's1',
        runId: 'manual-2',
      });
      expect(revived?.version).toBe(2);
      expect(packRepo.getPublished('p1')?.id).toBe(revived?.id);
    } finally {
      closeDb(db);
    }
  });

  it('预算上限：maxEntries 生效', () => {
    const { db, memoryRepo, search, svc } = setup({ maxEntries: 2, maxTokens: 10_000 });
    try {
      for (let i = 0; i < 5; i += 1) {
        seed(memoryRepo, search, `约定 ${i}`, { confidence: 0.9 });
      }
      const pack = svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      expect(pack?.entryIds).toHaveLength(2);
    } finally {
      closeDb(db);
    }
  });

  it('同内容重复 ensure 不 bump version / 不改渲染', () => {
    const { db, memoryRepo, search, svc, packRepo } = setup({ maxRunsBetweenPublish: 1 });
    try {
      seed(memoryRepo, search, '用 pnpm 管理依赖');
      const v1 = svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      const v2 = svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r2' });
      expect(v2?.id).toBe(v1?.id);
      expect(v2?.renderedBlock).toBe(v1?.renderedBlock);
      expect(packRepo.list('p1')).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  // P4 修复：pinned 无条件进入 Pack（即使 confidence 还是默认 0.5）
  it('pinned 低置信度记忆也会进入 Pack', () => {
    const { db, memoryRepo, search, svc } = setup();
    try {
      seed(memoryRepo, search, '用户钉住的关键约定', { status: 'pinned', confidence: 0.5 });
      const pack = svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      expect(pack?.entryIds).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  // P4 修复：回滚必须持久，不能被下一次 session / 重启后的自动 epoch 覆盖
  it('回滚后自动 epoch 不覆盖；refresh 才解除锁定', () => {
    const { db, memoryRepo, search, svc, packRepo } = setup();
    try {
      seed(memoryRepo, search, '约定 A');
      const v1 = svc.ensurePack({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r1' });
      expect(v1?.version).toBe(1);

      seed(memoryRepo, search, '约定 B');
      const v2 = svc.refresh({ scopeKey: 'p1', scope: SCOPE, sessionId: 's1', runId: 'r2' });
      expect(v2?.version).toBe(2);

      const back = svc.rollback('p1', 1);
      expect(back?.version).toBe(1);
      expect(back?.pinned).toBe(true);

      // 模拟应用重启 + 新 session：状态被清空，自动 epoch 会触发
      const restarted = new MemoryPackService({
        repo: packRepo,
        search,
        now: () => new Date('2030-01-01T00:00:00.000Z'),
      });
      const kept = restarted.ensurePack({
        scopeKey: 'p1',
        scope: SCOPE,
        sessionId: 's9',
        runId: 'r9',
      });
      expect(kept?.version).toBe(1);
      expect(kept?.pinned).toBe(true);

      // 显式刷新 → 解除锁定并发布新版本
      seed(memoryRepo, search, '约定 C');
      const refreshed = restarted.refresh({
        scopeKey: 'p1',
        scope: SCOPE,
        sessionId: 's9',
        runId: 'manual',
      });
      expect(refreshed?.version).toBe(3);
      expect(refreshed?.pinned).toBe(false);
      expect(packRepo.getPublished('p1')?.version).toBe(3);
    } finally {
      closeDb(db);
    }
  });
});
