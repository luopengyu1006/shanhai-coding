import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../util/logger.ts';
import { createState, recordTransition, upsertState } from './graph.ts';
import { MemoryStore } from './store.ts';
import { emptyMemory, type StateMachineMemory } from './types.ts';

function makeLogger() {
  return createLogger({ level: 'error', sink: () => undefined });
}

function seed(memory: StateMachineMemory): StateMachineMemory {
  const state = createState({
    urlPattern: '/home',
    fingerprint: 'abcdef1234567890',
    signature: ['i|button|OK|A'],
    title: 'Home',
    now: '2026-01-01T00:00:00.000Z',
  });
  state.operations.push({
    opId: 'button.ok',
    action: 'click',
    target: { role: 'button', name: 'OK', fallbackSelectors: ['#ok'] },
    preconditions: [],
  });
  upsertState(memory, state);
  const second = createState({
    urlPattern: '/next',
    fingerprint: '1234567890abcdef',
    signature: ['i|button|Back|A'],
    title: 'Next',
  });
  upsertState(memory, second);
  recordTransition(memory, state.id, 'button.ok', second.id);
  return memory;
}

describe('MemoryStore', () => {
  let dir: string;
  let store: MemoryStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codel-memory-'));
    store = new MemoryStore({ dir, keepVersions: 5, logger: makeLogger() });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes atomically, increments version and keeps a backup', async () => {
    const memory = seed(emptyMemory('https://app.example.com'));
    const first = await store.save(memory);
    expect(first.version).toBe(1);
    expect(first.backupPath).toBeNull();

    const second = await store.save(memory);
    expect(second.version).toBe(2);
    expect(second.backupPath).not.toBeNull();

    const loaded = await store.load('https://app.example.com');
    expect(loaded.memory?.version).toBe(2);
    expect(Object.keys(loaded.memory?.states ?? {})).toHaveLength(2);
    expect(loaded.memory?.transitions).toHaveLength(1);
    expect(loaded.warnings).toEqual([]);
  });

  it('falls back to the latest valid version when the primary file is corrupted', async () => {
    const memory = seed(emptyMemory('https://app.example.com'));
    await store.save(memory);
    await store.save(memory);
    await writeFile(store.pathFor('https://app.example.com'), '{not json', 'utf8');

    const loaded = await store.load('https://app.example.com');
    expect(loaded.memory?.version).toBe(1);
    expect(loaded.recoveredFrom).not.toBeNull();
    expect(loaded.warnings.some((warning) => warning.includes('MEMORY_CORRUPTED_FALLBACK'))).toBe(
      true,
    );
  });

  it('prunes old versions', async () => {
    const memory = seed(emptyMemory('https://app.example.com'));
    for (let index = 0; index < 5; index += 1) await store.save(memory);
    const pruned = new MemoryStore({ dir, keepVersions: 1, logger: makeLogger() });
    await pruned.save(memory);
    const versions = (await readdir(dir)).filter((entry) => /\.v\d+\.json$/u.test(entry));
    expect(versions).toHaveLength(1);
  });

  it('lists and clears origins', async () => {
    const memory = seed(emptyMemory('https://app.example.com'));
    await store.save(memory);
    const list = await store.listOrigins();
    expect(list).toHaveLength(1);
    expect(list[0]?.origin).toBe('https://app.example.com');

    const removed = await store.clear('https://app.example.com');
    expect(removed).toBeGreaterThan(0);
    expect(await store.listOrigins()).toEqual([]);
  });

  it('returns null for an unknown origin and rejects corrupt content', async () => {
    expect((await store.load('https://nothing.example.com')).memory).toBeNull();
    await writeFile(
      join(dir, `${store.keyFor('https://bad.example.com')}.json`),
      '{"a":1}',
      'utf8',
    );
    const loaded = await store.load('https://bad.example.com');
    expect(loaded.memory).toBeNull();
    expect(loaded.warnings.length).toBeGreaterThan(0);
    expect(
      await readFile(join(dir, `${store.keyFor('https://bad.example.com')}.json`), 'utf8'),
    ).toBe('{"a":1}');
  });
});
