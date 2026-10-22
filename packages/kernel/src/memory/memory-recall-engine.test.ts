// P1 — Hybrid Recall Engine 单测
//   覆盖：FTS 优先于先验、向量通道、MMR 去冗、确定性、无 embedding 降级。

import type { IsoTimestamp, MemoryEntry, MemoryKind, MemoryLayer } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  type MemoryEmbeddingPort,
  type MemoryRecallIndexPort,
  recallMemories,
} from './memory-recall-engine.ts';

const NOW = '2026-10-22T00:00:00.000Z';

function entry(
  id: string,
  content: string,
  overrides: Partial<MemoryEntry> & { kind?: MemoryKind } = {},
): MemoryEntry {
  return {
    id: id as never,
    layer: 'longterm' as MemoryLayer,
    kind: overrides.kind ?? 'user_preference',
    content,
    scope: { projectKey: 'p1', userId: 'u1' },
    status: 'active',
    confidence: 0.6,
    hitCount: 0,
    lastHitAt: null,
    createdAt: NOW as IsoTimestamp,
    updatedAt: NOW as IsoTimestamp,
    source: { type: 'user_explicit', messageId: 'm' as never },
    supersedes: null,
    embeddingKey: null,
    tags: [],
    ...overrides,
  };
}

class FakeIndex implements MemoryRecallIndexPort {
  constructor(
    private readonly entries: MemoryEntry[],
    private readonly fts: Array<{ id: string; rawScore: number }> = [],
    private readonly vectors: Map<string, Float32Array> = new Map(),
  ) {}

  listCandidates(): MemoryEntry[] {
    return this.entries;
  }

  searchFts(): Array<{ id: string; rawScore: number }> {
    return this.fts;
  }

  getVectors(): Map<string, Float32Array> {
    return this.vectors;
  }
}

const baseOpts = {
  layers: ['longterm'] as MemoryLayer[],
  scope: { projectKey: 'p1', userId: 'u1' },
  candidateLimit: 60,
  topK: 5,
  minConfidence: 0,
  now: () => NOW as IsoTimestamp,
};

describe('recallMemories', () => {
  it('FTS 命中优先于高 confidence 但无关的条目', async () => {
    const relevant = entry('a', '本项目统一用 pnpm 管理依赖', { confidence: 0.6 });
    const irrelevant = entry('b', '用户喜欢深色主题', { confidence: 1 });
    const index = new FakeIndex([relevant, irrelevant], [{ id: 'a', rawScore: -1 }]);

    const hits = await recallMemories(index, { ...baseOpts, text: 'pnpm 依赖' });
    expect(hits[0]?.entry.id).toBe('a');
  });

  it('无 FTS 命中时向量通道生效', async () => {
    const near = entry('c', '用 pnpm 安装依赖', { confidence: 0.5 });
    const far = entry('d', '部署到生产环境', { confidence: 1 });
    const vectors = new Map<string, Float32Array>([
      ['c', Float32Array.from([1, 0])],
      ['d', Float32Array.from([0, 1])],
    ]);
    const embedding: MemoryEmbeddingPort = {
      model: 'fake',
      dimensions: 2,
      async embed() {
        return [1, 0];
      },
    };
    const index = new FakeIndex([near, far], [], vectors);

    const hits = await recallMemories(index, { ...baseOpts, text: '装依赖', embedding });
    expect(hits[0]?.entry.id).toBe('c');
    expect(hits[0]?.channels.vector).toBeGreaterThan(0);
  });

  it('同 kind 超过 maxPerKind 时被 MMR 去冗', async () => {
    const e1 = entry('e1', '用 pnpm 管理依赖', { kind: 'user_preference' });
    const e2 = entry('e2', '用 pnpm 安装包', { kind: 'user_preference' });
    const e3 = entry('e3', '不要提交 .env', { kind: 'pitfall' });
    const index = new FakeIndex(
      [e1, e2, e3],
      [
        { id: 'e1', rawScore: -1 },
        { id: 'e2', rawScore: -0.9 },
        { id: 'e3', rawScore: -0.8 },
      ],
    );

    const hits = await recallMemories(index, {
      ...baseOpts,
      text: 'pnpm',
      topK: 2,
      maxPerKind: 1,
    });
    const ids = hits.map((h) => h.entry.id);
    expect(ids).toContain('e1');
    expect(ids).toContain('e3');
    expect(ids).not.toContain('e2');
  });

  it('同输入 → 同输出（确定性）', async () => {
    const index = new FakeIndex(
      [entry('x', 'a b c'), entry('y', 'd e f')],
      [
        { id: 'x', rawScore: -1 },
        { id: 'y', rawScore: -1 },
      ],
    );
    const opts = { ...baseOpts, text: 'a' };
    const r1 = await recallMemories(index, opts);
    const r2 = await recallMemories(index, opts);
    expect(r1.map((h) => h.entry.id)).toEqual(r2.map((h) => h.entry.id));
  });

  it('无 embedding / 无 FTS 时仍返回先验排序（不阻塞）', async () => {
    const index = new FakeIndex([entry('z', '任意内容', { confidence: 0.9 })]);
    const hits = await recallMemories(index, { ...baseOpts, text: '无匹配词' });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.entry.id).toBe('z');
  });
});
