// SPEC §7.4 / §19 M3-15 — memory-decay 单测
//   覆盖：
//     1. score 公式：confidence*0.4 + recency*0.3 + hitCount_norm*0.3
//     2. recency 用 lastHitAt，无则 updatedAt
//     3. planDecay: 超限 → 选最低分；archiveRatio 决定数量
//     4. planDecay: 不超限 → toArchive 仍按比例但 candidateCount 不溢出
//     5. planDecay: 不含 pinned（planDecay 只看 status='active'）
//     6. applyDecay: 实际 archive + 同步 Markdown
//     7. applyDecay: dryRun 不修改
//     8. DecayGovernor: 防抖；forceRun 忽略防抖
//     9. 同输入两次 score 一致（确定性）

import type { IsoTimestamp, MemoryEntry, MemoryId } from '@shanhai/contracts';
import type { CreateMemoryInput, MemoryRepository, MemoryRow } from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import {
  applyDecay,
  createDecayGovernor,
  DECAY_WEIGHTS,
  DecayGovernor,
  planDecay,
  planToEvent,
  scoreForDecay,
} from './memory-decay.ts';
import type { MemoryStore } from './memory-store.ts';

const NOW = '2026-09-23T12:00:00.000Z' as IsoTimestamp;
const id = (s: string): MemoryId => s as MemoryId;

function mkEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: overrides.id ?? id('mem_x'),
    layer: 'longterm',
    kind: 'user_preference',
    content: 'use pnpm',
    scope: {},
    status: 'active',
    confidence: 0.5,
    hitCount: 0,
    lastHitAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    source: { type: 'user_explicit', messageId: 'm' as never },
    supersedes: null,
    embeddingKey: null,
    tags: [],
    ...overrides,
  };
}

function rowToMemoryEntry(row: MemoryRow): MemoryEntry {
  return {
    id: row.id as MemoryId,
    layer: row.layer,
    kind: row.kind,
    content: row.content,
    ...(row.detail !== null ? { detail: row.detail } : {}),
    scope: JSON.parse(row.scope_json),
    status: row.status,
    confidence: row.confidence,
    hitCount: row.hit_count,
    lastHitAt: row.last_hit_at as IsoTimestamp | null,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
    source: JSON.parse(row.source_json),
    supersedes: (row.supersedes as MemoryId | null) ?? null,
    embeddingKey: null,
    tags: JSON.parse(row.tags_json),
  };
}

class StubRepo implements Pick<MemoryRepository, keyof MemoryRepository> {
  rows = new Map<string, MemoryRow>();
  listCalls = 0;
  archiveCalls = 0;
  db: never = undefined as never;
  all(): never {
    return undefined as never;
  }
  get(): never {
    return undefined as never;
  }
  run(): never {
    return undefined as never;
  }
  exec(): never {
    return undefined as never;
  }
  create(input: CreateMemoryInput): MemoryEntry {
    const row: MemoryRow = {
      id: input.id,
      layer: input.layer,
      kind: input.kind,
      content: input.content,
      detail: input.detail ?? null,
      scope_json: JSON.stringify(input.scope),
      status: input.status,
      confidence: input.confidence,
      hit_count: 0,
      last_hit_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      source_json: JSON.stringify(input.source),
      supersedes: input.supersedes ?? null,
      file_path: input.filePath ?? null,
      tags_json: JSON.stringify(input.tags),
    };
    this.rows.set(input.id, row);
    return rowToMemoryEntry(row);
  }
  getById(mid: MemoryId): MemoryEntry | null {
    const row = this.rows.get(mid);
    return row ? rowToMemoryEntry(row) : null;
  }
  list(opts: Parameters<MemoryRepository['list']>[0] = {}): MemoryEntry[] {
    this.listCalls++;
    let result = [...this.rows.values()].map(rowToMemoryEntry);
    if (opts.layer?.length) result = result.filter((e) => opts.layer?.includes(e.layer));
    if (opts.status?.length) result = result.filter((e) => opts.status?.includes(e.status));
    if (opts.scope?.projectKey)
      result = result.filter((e) => e.scope.projectKey === opts.scope?.projectKey);
    if (opts.scope?.userId) result = result.filter((e) => e.scope.userId === opts.scope?.userId);
    return result;
  }
  findCandidatesForDedupe(): MemoryEntry[] {
    return [];
  }
  recallByLayer(): MemoryEntry[] {
    return [];
  }
  archive(mid: MemoryId): void {
    this.archiveCalls++;
    const row = this.rows.get(mid);
    if (row) {
      row.status = 'archived';
      row.updated_at = new Date().toISOString();
    }
  }
  // M2 archiveStale（v1.87）— stub：decay 测试不验证批量归档
  archiveStale(): never[] {
    return [];
  }
  promote(): void {}
  reject(): void {}
  pin(): void {}
  patch(): void {}
  setSupersedes(): void {}
  remove(): void {}
  recordHit(): void {}
  updateUtility(): void {}
  listWithTriggers(): MemoryEntry[] {
    return [];
  }
  countActive(): number {
    return 0;
  }
  listForDecay(): MemoryEntry[] {
    return [];
  }
}

class StubStore {
  patches: Array<{ id: MemoryId; patch: unknown }> = [];
  async patch(id: MemoryId, patch: unknown): Promise<unknown> {
    this.patches.push({ id, patch });
    return patch;
  }
  async write(): Promise<unknown> {
    return null;
  }
  async remove(): Promise<void> {}
  async reconcileFromMarkdown(): Promise<{ scanned: number; added: number; errors: number }> {
    return { scanned: 0, added: 0, errors: 0 };
  }
  detectSecret(): boolean {
    return false;
  }
}

function makeRepoWith(entries: MemoryEntry[]): MemoryRepository {
  const repo = new StubRepo();
  for (const e of entries) {
    repo.create({
      id: e.id,
      layer: e.layer,
      kind: e.kind,
      content: e.content,
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
      scope: e.scope,
      status: e.status,
      confidence: e.confidence,
      source: e.source,
      tags: e.tags,
    });
  }
  return repo as unknown as MemoryRepository;
}

describe('DECAY_WEIGHTS (§7.4 normative)', () => {
  it('confidence=0.4, recency=0.3, hit=0.3', () => {
    expect(DECAY_WEIGHTS.confidence).toBe(0.4);
    expect(DECAY_WEIGHTS.recency).toBe(0.3);
    expect(DECAY_WEIGHTS.hit).toBe(0.3);
  });
});

describe('scoreForDecay', () => {
  it('now == lastHitAt → recency = 1', () => {
    const e = mkEntry({ confidence: 0.8, hitCount: 5, lastHitAt: NOW });
    const s = scoreForDecay(e, { now: NOW, maxHit: 10 });
    expect(s.score).toBeGreaterThan(0.5);
    expect(s.byChannel.recency).toBe(1);
    expect(s.byChannel.hit).toBe(0.5);
  });

  it('30 天前 → recency ≈ 0.5', () => {
    const oldDate = '2026-08-24T12:00:00.000Z' as IsoTimestamp;
    const s = scoreForDecay(mkEntry({ lastHitAt: oldDate }), { now: NOW });
    expect(s.byChannel.recency).toBeCloseTo(0.5, 1);
  });

  it('no lastHitAt falls back to updatedAt', () => {
    const e = mkEntry({ lastHitAt: null, updatedAt: NOW });
    const s = scoreForDecay(e, { now: NOW });
    expect(s.byChannel.recency).toBe(1);
  });

  it('deterministic: same input → same output', () => {
    const e = mkEntry({ confidence: 0.7, hitCount: 5, lastHitAt: NOW });
    const a = scoreForDecay(e, { now: NOW, maxHit: 10 });
    const b = scoreForDecay(e, { now: NOW, maxHit: 10 });
    expect(a.score).toBe(b.score);
    expect(a.byChannel).toEqual(b.byChannel);
  });

  it('confidence 1.0 + recency 1.0 + hit 1.0 → score = 1.0', () => {
    const e = mkEntry({ confidence: 1.0, hitCount: 100, lastHitAt: NOW });
    const s = scoreForDecay(e, { now: NOW, maxHit: 100 });
    expect(s.score).toBeCloseTo(1.0, 5);
  });
});

describe('planDecay', () => {
  it('under limit: still selects archiveRatio% (proactive decay)', () => {
    const repo = makeRepoWith(
      Array.from({ length: 100 }, (_, i) =>
        mkEntry({ id: id(`e${i}`), confidence: 0.5, hitCount: 0, lastHitAt: null }),
      ),
    );
    const r = planDecay(repo, { policy: { longtermMaxActive: 200, archiveRatio: 0.1 } });
    expect(r.candidateCount).toBe(100);
    expect(r.overflow).toBe(0);
    expect(r.toArchive.length).toBe(10);
  });

  it('over limit: selects at least overflow count', () => {
    const repo = makeRepoWith(
      Array.from({ length: 250 }, (_, i) =>
        mkEntry({ id: id(`e${i}`), confidence: 0.5, hitCount: 0 }),
      ),
    );
    const r = planDecay(repo, { policy: { longtermMaxActive: 200, archiveRatio: 0.1 } });
    expect(r.candidateCount).toBe(250);
    expect(r.overflow).toBe(50);
    expect(r.toArchive.length).toBeGreaterThanOrEqual(50);
  });

  it('excludes pinned (planDecay only lists status=active)', () => {
    const repo = makeRepoWith([
      mkEntry({ id: id('a'), status: 'pinned' }),
      mkEntry({ id: id('b'), status: 'active' }),
    ]);
    const r = planDecay(repo, { policy: { longtermMaxActive: 0, archiveRatio: 0.5 } });
    expect(r.toArchive.find((e) => e.id === id('a'))).toBeUndefined();
    expect(r.toArchive.find((e) => e.id === id('b'))).toBeDefined();
  });

  it('lowest scores selected first', () => {
    const entries = [
      mkEntry({ id: id('high'), confidence: 1.0, hitCount: 100, lastHitAt: NOW }),
      mkEntry({ id: id('mid'), confidence: 0.5, hitCount: 5 }),
      mkEntry({ id: id('low'), confidence: 0.1, hitCount: 0, lastHitAt: null }),
    ];
    const repo = makeRepoWith(entries);
    const r = planDecay(repo, { policy: { longtermMaxActive: 0, archiveRatio: 1.0 } });
    expect(r.toArchive.map((e) => e.id)).toEqual([id('low'), id('mid'), id('high')]);
  });

  it('filter by scope.projectKey', () => {
    const repo = new StubRepo();
    repo.create({
      id: id('a'),
      layer: 'longterm',
      kind: 'user_preference',
      content: 'x',
      scope: { projectKey: 'p1' },
      status: 'active',
      confidence: 0.5,
      source: { type: 'user_explicit', messageId: 'm' as never },
      tags: [],
    });
    repo.create({
      id: id('b'),
      layer: 'longterm',
      kind: 'user_preference',
      content: 'y',
      scope: { projectKey: 'p2' },
      status: 'active',
      confidence: 0.5,
      source: { type: 'user_explicit', messageId: 'm' as never },
      tags: [],
    });
    const r = planDecay(repo as unknown as MemoryRepository, {
      policy: { longtermMaxActive: 0, archiveRatio: 1.0 },
      scope: { projectKey: 'p1' },
    });
    expect(r.toArchive.map((e) => e.id)).toEqual([id('a')]);
  });
});

describe('applyDecay', () => {
  it('archives selected entries + syncs Markdown', () => {
    const repo = makeRepoWith([
      mkEntry({ id: id('a'), confidence: 0.1, hitCount: 0 }),
      mkEntry({ id: id('b'), confidence: 0.9, hitCount: 100, lastHitAt: NOW }),
    ]);
    const store = new StubStore();
    const r = applyDecay(repo, store as unknown as MemoryStore, {
      policy: { longtermMaxActive: 0, archiveRatio: 1.0 },
    });
    expect(r.archived.length).toBe(2);
    expect(store.patches.length).toBe(2);
    expect(store.patches.every((p) => (p.patch as { status: string }).status === 'archived')).toBe(
      true,
    );
    expect((repo as unknown as { archiveCalls: number }).archiveCalls).toBe(2);
  });

  it('dryRun does not modify state', () => {
    const repo = makeRepoWith([mkEntry({ id: id('a') })]);
    const store = new StubStore();
    const r = applyDecay(repo, store as unknown as MemoryStore, {
      policy: { longtermMaxActive: 0, archiveRatio: 1.0 },
      dryRun: true,
    });
    expect(r.archived.length).toBe(1);
    expect((repo as unknown as { archiveCalls: number }).archiveCalls).toBe(0);
    expect(store.patches.length).toBe(0);
  });
});

describe('DecayGovernor', () => {
  it('debounce: triggers within debounceMs are skipped', () => {
    const repo = makeRepoWith([mkEntry({ id: id('a') })]);
    const store = new StubStore();
    const gov = new DecayGovernor(repo, store as unknown as MemoryStore);
    const r1 = gov.trigger({
      policy: { longtermMaxActive: 0, archiveRatio: 1.0 },
      debounceMs: 100,
    });
    const r2 = gov.trigger({
      policy: { longtermMaxActive: 0, archiveRatio: 1.0 },
      debounceMs: 100,
    });
    expect(r1).not.toBeNull();
    expect(r2).toBeNull();
  });

  it('forceRun ignores debounce', () => {
    const repo = makeRepoWith([mkEntry({ id: id('a') })]);
    const store = new StubStore();
    const gov = new DecayGovernor(repo, store as unknown as MemoryStore);
    // 第一次治理为 dry-run：执行并计入防抖计时，但不落档（条目仍是 active）
    gov.trigger({
      policy: { longtermMaxActive: 0, archiveRatio: 1.0 },
      debounceMs: 100,
      dryRun: true,
    });
    const r = gov.forceRun({
      policy: { longtermMaxActive: 0, archiveRatio: 1.0 },
      debounceMs: 100,
    });
    expect(r.archived.length).toBe(1);
  });

  it('plan() returns without mutating', () => {
    const repo = makeRepoWith([mkEntry({ id: id('a') })]);
    const store = new StubStore();
    const gov = new DecayGovernor(repo, store as unknown as MemoryStore);
    const r = gov.plan({ policy: { longtermMaxActive: 0, archiveRatio: 1.0 } });
    expect(r.toArchive.length).toBe(1);
    expect((repo as unknown as { archiveCalls: number }).archiveCalls).toBe(0);
  });
});

describe('createDecayGovernor', () => {
  it('returns a DecayGovernor instance', () => {
    const repo = makeRepoWith([]);
    const store = new StubStore();
    const g = createDecayGovernor({
      repo,
      store: store as unknown as MemoryStore,
    });
    expect(g).toBeInstanceOf(DecayGovernor);
  });
});

describe('planToEvent', () => {
  it('produces decay.planned event', () => {
    const r = planToEvent({
      toArchive: [mkEntry()],
      keptActive: 9,
      candidateCount: 10,
      overflow: 0,
    });
    expect(r.type).toBe('decay.planned');
    if (r.type === 'decay.planned') {
      expect(r.candidateCount).toBe(10);
      expect(r.toArchive).toBe(1);
      expect(r.overflow).toBe(0);
    }
  });
});
