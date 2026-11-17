import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createState, upsertState } from '../memory/graph.ts';
import { emptyMemory, type StateMachineMemory } from '../memory/types.ts';
import { urlPatternOf } from '../util/hash.ts';
import { createLogger } from '../util/logger.ts';
import { ProgramCacheStore, resolveTaskCacheKey } from './cache.ts';
import type { Program } from './program.ts';

const ORIGIN = 'https://app.example.com';

function silentLogger() {
  return createLogger({ level: 'error', sink: () => undefined });
}

function buildMemory(): StateMachineMemory {
  const memory = emptyMemory(ORIGIN);
  const state = createState({
    urlPattern: urlPatternOf(`${ORIGIN}/app`),
    fingerprint: 'fp-1',
    signature: ['i|button|Go|A'],
    title: 'App',
  });
  state.operations.push({
    opId: 'button.go',
    action: 'click',
    target: { role: 'button', name: 'Go', fallbackSelectors: [] },
    preconditions: [],
  });
  upsertState(memory, state);
  return memory;
}

const program: Program = {
  programId: 'p1',
  origin: ORIGIN,
  steps: [{ op: 'invoke', opId: 'button.go' }],
};

describe('ProgramCacheStore', () => {
  let dir: string;
  let store: ProgramCacheStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codel-program-cache-'));
    store = new ProgramCacheStore({ dir, logger: silentLogger() });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('puts and gets a program, and persists across instances', async () => {
    await store.put(ORIGIN, { key: 'tasks.login', description: '登录并打开订单', program });
    const hit = await store.get(ORIGIN, 'tasks.login');
    expect(hit?.program.programId).toBe('p1');
    expect(hit?.runCount).toBe(0);

    const reopened = new ProgramCacheStore({ dir, logger: silentLogger() });
    const again = await reopened.get(ORIGIN, 'tasks.login');
    expect(again?.description).toBe('登录并打开订单');
  });

  it('validates entries against memory: missing opId and stateId are reported', async () => {
    const memory = buildMemory();
    const entry = await store.put(ORIGIN, {
      key: 'k1',
      description: 'x',
      program,
    });
    expect(store.validateEntry(entry, memory)).toEqual([]);

    const stale: Program = {
      programId: 'p2',
      origin: ORIGIN,
      steps: [
        { op: 'invoke', opId: 'button.gone' },
        { op: 'ensureState', targetState: 'state:missing' },
      ],
    };
    const staleEntry = await store.put(ORIGIN, { key: 'k2', description: 'y', program: stale });
    const problems = store.validateEntry(staleEntry, memory);
    expect(problems.length).toBe(2);
    expect(problems[0]).toContain('button.gone');
    expect(problems[1]).toContain('state:missing');
  });

  it('invalidates after two consecutive repair-class failures', async () => {
    await store.put(ORIGIN, { key: 'k1', description: 'x', program });
    expect(await store.recordResult(ORIGIN, 'k1', { ok: false, repair: true })).toBe('kept');
    expect(await store.recordResult(ORIGIN, 'k1', { ok: false, repair: true })).toBe('invalidated');
    expect(await store.get(ORIGIN, 'k1')).toBeNull();
  });

  it('resets the failure streak on success and ignores non-repair failures', async () => {
    await store.put(ORIGIN, { key: 'k1', description: 'x', program });
    await store.recordResult(ORIGIN, 'k1', { ok: false, repair: true });
    await store.recordResult(ORIGIN, 'k1', { ok: false, repair: false });
    await store.recordResult(ORIGIN, 'k1', { ok: true, repair: false });
    const entry = await store.get(ORIGIN, 'k1');
    expect(entry?.failStreak).toBe(0);
    expect(entry?.runCount).toBe(1);
    expect(entry?.okCount).toBe(1);
    expect(await store.recordResult(ORIGIN, 'k1', { ok: false, repair: true })).toBe('kept');
  });

  it('clears all entries for an origin', async () => {
    await store.put(ORIGIN, { key: 'k1', description: 'x', program });
    await store.put(ORIGIN, { key: 'k2', description: 'y', program });
    expect(await store.count(ORIGIN)).toBe(2);
    expect(await store.clear(ORIGIN)).toBe(2);
    expect(await store.count(ORIGIN)).toBe(0);
  });

  it('evicts the oldest entry beyond maxEntries', async () => {
    const small = new ProgramCacheStore({ dir, logger: silentLogger(), maxEntries: 2 });
    await small.put(ORIGIN, { key: 'a', description: 'a', program });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await small.put(ORIGIN, { key: 'b', description: 'b', program });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await small.put(ORIGIN, { key: 'c', description: 'c', program });
    expect(await small.get(ORIGIN, 'a')).toBeNull();
    expect(await small.get(ORIGIN, 'b')).not.toBeNull();
    expect(await small.get(ORIGIN, 'c')).not.toBeNull();
  });

  it('resolveTaskCacheKey prefers explicit taskKey and then a stable signature', () => {
    expect(resolveTaskCacheKey({ taskKey: 'tasks.login', task: '登录' })).toBe('tasks.login');
    const a = resolveTaskCacheKey({ task: '打开订单 12345 并导出' });
    const b = resolveTaskCacheKey({ task: '打开订单 67890 并导出' });
    expect(a).toMatch(/^sig:/u);
    expect(a).toBe(b);
    expect(resolveTaskCacheKey({})).toBeNull();
  });
});
