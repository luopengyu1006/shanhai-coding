// SPEC §7.6 + §10.5 + §19 M3-12 — ReflectCoordinator 单测
import type { MemoryEntry, ReflectContext } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createReflectCoordinator,
  ReflectCoordinator,
  type ReflectCoordinatorDeps,
  type ReflectCoordinatorMemoryPort,
} from './reflect-coordinator.ts';

interface StubMemory extends ReflectCoordinatorMemoryPort {
  written: ReflectContext[];
  entries: Map<string, MemoryEntry>;
  /** 模拟 promote：返回的 entries 会被附加到 list['active'] */
  autoPromote?: boolean;
}

function _mkEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: `m_${Math.random().toString(36).slice(2, 8)}` as MemoryEntry['id'],
    layer: 'longterm',
    kind: 'user_preference',
    content: 'default',
    scope: {},
    status: 'candidate',
    confidence: 0.5,
    source: { type: 'user_explicit', messageId: 'msg_x' as never },
    tags: [],
    createdAt: '2026-09-24T10:00:00.000Z' as MemoryEntry['createdAt'],
    updatedAt: '2026-09-24T10:00:00.000Z' as MemoryEntry['updatedAt'],
    hitCount: 0,
    lastHitAt: null,
    supersedes: null,
    embeddingKey: null,
    ...overrides,
  };
}

function mkMemory(autoPromote = false): StubMemory {
  const entries = new Map<string, MemoryEntry>();
  return {
    written: [],
    entries,
    autoPromote,
    async reflect(ctx: ReflectContext) {
      this.written.push(ctx);
      const out: MemoryEntry[] = [];
      for (const cand of ctx.candidates) {
        const id = `mem_${this.entries.size + 1}` as MemoryEntry['id'];
        const status = autoPromote ? ('active' as const) : (cand.status ?? ('candidate' as const));
        const entry: MemoryEntry = {
          id,
          layer: cand.layer,
          kind: cand.kind,
          content: cand.content,
          scope: cand.scope,
          status,
          confidence: cand.confidence ?? 0.5,
          source: cand.source,
          tags: cand.tags ?? [],
          createdAt: '2026-09-24T10:00:00.000Z' as MemoryEntry['createdAt'],
          updatedAt: '2026-09-24T10:00:00.000Z' as MemoryEntry['updatedAt'],
          hitCount: 0,
          lastHitAt: null,
          supersedes: null,
          embeddingKey: null,
        };
        this.entries.set(String(id), entry);
        out.push(entry);
      }
      return out;
    },
    list(filter: { layer?: MemoryEntry['layer'][]; status?: string[] }) {
      const all = [...this.entries.values()];
      return all.filter((e) => {
        if (filter.layer && !filter.layer.includes(e.layer)) return false;
        if (filter.status && !filter.status.includes(e.status)) return false;
        return true;
      });
    },
  };
}

function mkDeps(
  memory: StubMemory,
  overrides: Partial<ReflectCoordinatorDeps> = {},
): ReflectCoordinatorDeps {
  const events: Array<{ kind: string; [k: string]: unknown }> = [];
  return {
    memory,
    maxMessagesToScan: 20,
    timeoutMs: 1000,
    emit: (e) => events.push(e as unknown as { kind: string }),
    now: (
      () => () =>
        '2026-09-24T10:00:00.000Z'
    )(),
    ...overrides,
  };
}

describe('ReflectCoordinator (M3-12)', () => {
  it('extracts user_explicit candidates and lands them as status=candidate', async () => {
    const memory = mkMemory();
    const coord = new ReflectCoordinator(
      mkDeps(memory, {
        maxMessagesToScan: 20,
      }),
    );
    const res = await coord.reflect({
      runId: 'r1' as never,
      sessionId: 's1' as never,
      messages: [
        { role: 'user', content: '以后都用 pnpm，不要用 npm' },
        { role: 'assistant', content: '收到' },
      ],
    });

    expect(res.degraded).toBe(false);
    expect(res.written.length).toBeGreaterThan(0);
    expect(memory.written.length).toBe(1);
    const ctx = memory.written[0];
    expect(ctx?.candidates.length).toBeGreaterThan(0);
    const hasPnpm = ctx?.candidates.some((c) => c.content.includes('pnpm'));
    expect(hasPnpm).toBe(true);
  });

  it('skips empty messages (no candidates → no reflect call)', async () => {
    const memory = mkMemory();
    const coord = new ReflectCoordinator(mkDeps(memory));
    const res = await coord.reflect({
      runId: 'r2' as never,
      sessionId: 's2' as never,
      messages: [{ role: 'assistant', content: '你好' }],
    });
    expect(res.written).toEqual([]);
    expect(memory.written.length).toBe(0);
  });

  it('dedupes within-batch (same content keeps only one candidate)', async () => {
    const memory = mkMemory();
    const coord = new ReflectCoordinator(mkDeps(memory));
    await coord.reflect({
      runId: 'r3' as never,
      sessionId: 's3' as never,
      messages: [
        { role: 'user', content: '以后都用 pnpm' },
        { role: 'user', content: '以后都用 pnpm' },
      ],
    });
    const ctx = memory.written[0];
    if (!ctx) throw new Error('expected reflect call');
    const pnpmCount = ctx.candidates.filter((c) => c.content.includes('pnpm')).length;
    expect(pnpmCount).toBe(1);
  });

  it('only scans last N messages (older irrelevant)', async () => {
    const memory = mkMemory();
    const coord = new ReflectCoordinator(mkDeps(memory, { maxMessagesToScan: 2 }));
    const messages: Array<{ role: 'user' | 'assistant' | 'system' | 'tool'; content: string }> = [];
    for (let i = 0; i < 10; i += 1) messages.push({ role: 'user', content: `general ${i}` });
    messages.push({ role: 'user', content: '以后都用 pnpm' });
    await coord.reflect({
      runId: 'r4' as never,
      sessionId: 's4' as never,
      messages,
    });
    expect(memory.written.length).toBe(1);
  });

  it('returns degraded=true when memory.reflect throws', async () => {
    const memory: StubMemory = {
      written: [],
      entries: new Map(),
      async reflect() {
        throw new Error('boom');
      },
      list() {
        return [];
      },
    };
    const coord = new ReflectCoordinator(mkDeps(memory));
    const res = await coord.reflect({
      runId: 'r5' as never,
      sessionId: 's5' as never,
      messages: [{ role: 'user', content: '以后都用 pnpm' }],
    });
    expect(res.degraded).toBe(true);
    expect(res.written).toEqual([]);
  });

  it('emits memory.reflected event with written/promoted/skipped', async () => {
    const memory = mkMemory(true); // auto-promote 模拟 pattern_mining
    const events: Array<{
      kind: string;
      written?: unknown[];
      promoted?: unknown[];
      skipped?: unknown[];
    }> = [];
    const coord = new ReflectCoordinator(
      mkDeps(memory, {
        emit: (e) => events.push(e as unknown as { kind: string }),
      }),
    );
    await coord.reflect({
      runId: 'r6' as never,
      sessionId: 's6' as never,
      messages: [{ role: 'user', content: '以后都用 pnpm' }],
    });
    const evt = events.find((e) => e.kind === 'memory.reflected');
    expect(evt).toBeTruthy();
    expect(evt?.written?.length).toBeGreaterThan(0);
    expect(typeof (evt as { durationMs?: number }).durationMs).toBe('number');
  });

  it('createReflectCoordinator factory returns a coordinator', () => {
    const memory = mkMemory();
    const coord = createReflectCoordinator(mkDeps(memory));
    expect(coord).toBeInstanceOf(ReflectCoordinator);
  });

  it('buildReflectContext returns ReflectContext shape with extracted items', () => {
    const memory = mkMemory();
    const coord = new ReflectCoordinator(mkDeps(memory));
    const ctx = coord.buildReflectContext({
      runId: 'r7' as never,
      sessionId: 's7' as never,
      messages: [{ role: 'user', content: '以后都用 pnpm' }],
    });
    expect(ctx.runId).toBe('r7');
    expect(ctx.sessionId).toBe('s7');
    expect(ctx.candidates.some((c) => c.content.includes('pnpm'))).toBe(true);
  });

  it('handles 中文 instruction "从现在起 / 永远不要"', async () => {
    const memory = mkMemory();
    const coord = new ReflectCoordinator(mkDeps(memory));
    await coord.reflect({
      runId: 'r8' as never,
      sessionId: 's8' as never,
      messages: [
        { role: 'user', content: '从现在起，所有 UI 文本都用中文' },
        { role: 'user', content: '永远不要用 any 类型' },
      ],
    });
    const ctx = memory.written[0];
    if (!ctx) throw new Error('expected reflect call');
    expect(ctx.candidates.some((c) => c.content.includes('中文'))).toBe(true);
    expect(ctx.candidates.some((c) => c.content.includes('any'))).toBe(true);
  });
});
