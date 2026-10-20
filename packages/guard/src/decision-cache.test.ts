import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PermissionDetail } from '@shanhai/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DecisionCache, makeDecisionKey } from './decision-cache.ts';
import { WorkspaceBinder } from './workspace.ts';

describe('DecisionCache', () => {
  it('evicts least recently used entries', () => {
    const c = new DecisionCache<number>({ maxEntries: 2, ttlMs: 10_000 });
    c.set('a', 1);
    c.set('b', 2);
    expect(c.get('a')).toBe(1); // a 变成最近使用
    c.set('c', 3); // 淘汰 b
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBe(1);
    expect(c.get('c')).toBe(3);
    expect(c.stats().evictions).toBe(1);
  });

  it('expires entries after ttl', () => {
    let now = 0;
    const c = new DecisionCache<number>({ ttlMs: 100, now: () => now });
    c.set('a', 1);
    now = 99;
    expect(c.get('a')).toBe(1);
    now = 101;
    expect(c.get('a')).toBeUndefined();
    expect(c.stats().expirations).toBe(1);
  });

  it('reports hit rate', () => {
    const c = new DecisionCache<number>({ ttlMs: 10_000 });
    c.set('a', 1);
    expect(c.get('a')).toBe(1);
    expect(c.get('a')).toBe(1);
    expect(c.get('missing')).toBeUndefined();
    const s = c.stats();
    expect(s.hits).toBe(2);
    expect(s.misses).toBe(1);
    expect(s.hitRate).toBeCloseTo(2 / 3);
  });
});

describe('makeDecisionKey', () => {
  let root: string;
  let binder: WorkspaceBinder;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'shanhai-key-'));
    binder = new WorkspaceBinder({ root });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const detail = (args: Record<string, unknown>): PermissionDetail => ({
    toolName: 'read_file',
    tier: 'read',
    args,
  });

  it('collapses absolute / relative / backslash path spellings', () => {
    const abs = makeDecisionKey(detail({ path: join(root, 'src', 'a.ts') }), binder);
    const rel = makeDecisionKey(detail({ path: './src/a.ts' }), binder);
    const win = makeDecisionKey(detail({ path: 'src\\a.ts' }), binder);
    expect(rel).toBe(abs);
    expect(win).toBe(abs);
  });

  it('keeps different files apart', () => {
    const a = makeDecisionKey(detail({ path: 'src/a.ts' }), binder);
    const b = makeDecisionKey(detail({ path: 'src/b.ts' }), binder);
    expect(a).not.toBe(b);
  });

  it('normalizes whitespace and workspace prefix inside commands', () => {
    const a = makeDecisionKey(
      {
        toolName: 'run_command',
        tier: 'execute',
        args: { command: `node  ${resolve(root, 'a.js')}` },
      },
      binder,
    );
    const b = makeDecisionKey(
      {
        toolName: 'run_command',
        tier: 'execute',
        args: { command: `node ${resolve(root, 'a.js')}` },
      },
      binder,
    );
    expect(a).toBe(b);
    expect(a).toContain('<ws>');
  });

  it('keeps out-of-workspace absolute paths stable', () => {
    const outside = resolve(root, '..', 'other', 'x.ts');
    const a = makeDecisionKey(detail({ path: outside }), binder);
    const b = makeDecisionKey(detail({ path: outside }), binder);
    expect(a).toBe(b);
    expect(a).toContain('<abs>');
  });
});
