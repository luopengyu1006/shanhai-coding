// SPEC §7.6 / §19 M3-13 — memory-dedup 单测
//   覆盖：
//     1) tokenJaccard: 相同 / 不同 / 空 / 中文
//     2) checkDuplicate: ≥ threshold 命中；< threshold 不命中
//     3) detectConflict: 互斥关键词（pnpm vs npm；tabs vs spaces；comments on/off）
//     4) detectConflict: negation prefix + 类似核心
//     5) resolveConflict: 高 confidence 覆盖；user_explicit 强覆盖
//     6) resolveConflict: ask_user 路径（diff < 0.2 且都非 user_explicit）
//     7) applySupersedes: 调 setSupersedes + archive
//     8) evaluateMemoryWrite: create/update/supersede/reject 四种 outcome

import type { IsoTimestamp, MemoryEntry, MemoryId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  applySupersedes,
  checkDuplicate,
  detectConflict,
  evaluateMemoryWrite,
  resolveConflict,
  tokenJaccard,
} from './memory-dedup.ts';

const NOW = '2026-09-23T12:00:00.000Z' as IsoTimestamp;
const id = (s: string): MemoryId => s as MemoryId;

let counter = 0;
function mkEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  counter++;
  return {
    id: overrides.id ?? id(`mem_${counter.toString().padStart(6, '0')}_test`),
    layer: 'longterm',
    kind: 'user_preference',
    content: 'always use pnpm',
    scope: { projectKey: 'p1' },
    status: 'active',
    confidence: 0.9,
    hitCount: 0,
    lastHitAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    source: { type: 'user_explicit', messageId: 'msg_x' as never },
    supersedes: null,
    embeddingKey: null,
    tags: [],
    ...overrides,
  };
}

describe('tokenJaccard', () => {
  it('identical strings → 1', () => {
    expect(tokenJaccard('hello world', 'hello world')).toBe(1);
  });

  it('completely different → near 0', () => {
    expect(tokenJaccard('aaa bbb ccc', 'xxx yyy zzz')).toBe(0);
  });

  it('partial overlap → between 0 and 1', () => {
    const sim = tokenJaccard('hello world', 'hello there');
    expect(sim).toBeGreaterThan(0);
    expect(sim).toBeLessThan(1);
  });

  it('empty strings → 1', () => {
    expect(tokenJaccard('', '')).toBe(1);
  });

  it('CJK mixed works', () => {
    const sim = tokenJaccard('使用 pnpm 不要 npm', '使用 pnpm 禁用 yarn');
    expect(sim).toBeGreaterThan(0);
  });
});

describe('checkDuplicate', () => {
  it('above threshold → duplicate', () => {
    const existing = [mkEntry({ content: 'always use pnpm for package management' })];
    const v = checkDuplicate({ content: 'always use pnpm for package management' }, existing, {
      threshold: 0.5,
    });
    expect(v.isDuplicate).toBe(true);
    expect(v.similarity).toBeGreaterThanOrEqual(0.5);
    expect(v.matchedId).toBeDefined();
  });

  it('below threshold → not duplicate', () => {
    const existing = [mkEntry({ content: 'hello world foo bar' })];
    const v = checkDuplicate({ content: 'completely different content here' }, existing, {
      threshold: 0.9,
    });
    expect(v.isDuplicate).toBe(false);
  });

  it('skips self match', () => {
    const self = mkEntry({ id: id('self'), content: 'identical text' });
    const v = checkDuplicate({ content: 'identical text', id: id('self') }, [self], {
      threshold: 0.1,
    });
    expect(v.isDuplicate).toBe(false);
  });

  it('default threshold is 0.92', () => {
    const v = checkDuplicate({ content: 'x' }, []);
    expect(v.threshold).toBe(0.92);
  });
});

describe('detectConflict', () => {
  it('pnpm vs npm → conflict (mutex)', () => {
    const a = mkEntry({ content: 'always use pnpm' });
    const b = mkEntry({ content: 'never use pnpm, use npm' });
    const v = detectConflict(a, b);
    expect(v.isConflict).toBe(true);
    expect(v.kind).toBe('mutex-keywords');
  });

  it('tabs vs spaces → conflict', () => {
    const a = mkEntry({ content: 'use tabs for indent' });
    const b = mkEntry({ content: 'use spaces for indent' });
    expect(detectConflict(a, b).isConflict).toBe(true);
  });

  it('comments on/off → conflict', () => {
    const a = mkEntry({ content: 'no comments in code' });
    const b = mkEntry({ content: 'add comments to every function' });
    expect(detectConflict(a, b).isConflict).toBe(true);
  });

  it('identical entries → not conflict', () => {
    const a = mkEntry({ content: 'always use pnpm' });
    const b = mkEntry({ content: 'always use pnpm' });
    expect(detectConflict(a, b).isConflict).toBe(false);
  });

  it('negation prefix + similar core → conflict', () => {
    const a = mkEntry({ content: 'use semicolons' });
    const b = mkEntry({ content: 'never use semicolons' });
    expect(detectConflict(a, b).isConflict).toBe(true);
  });

  it('negation without similar core → not conflict', () => {
    const a = mkEntry({ content: 'never use semicolons' });
    const b = mkEntry({ content: 'always write tests' });
    expect(detectConflict(a, b).isConflict).toBe(false);
  });
});

describe('resolveConflict', () => {
  it('higher confidence → new_supersedes', () => {
    const existing = mkEntry({ confidence: 0.5 });
    const r = resolveConflict(
      {
        content: 'new',
        confidence: 0.9,
        source: { type: 'user_explicit', messageId: 'm' as never },
      },
      existing,
    );
    expect(r.strategy).toBe('new_supersedes');
  });

  it('user_explicit always overrides', () => {
    const existing = mkEntry({
      confidence: 0.95,
      source: { type: 'user_explicit', messageId: 'm' as never },
    });
    const r = resolveConflict(
      {
        content: 'new',
        confidence: 0.5,
        source: { type: 'agent_reflection', runId: 'r' as never },
      },
      existing,
    );
    expect(r.strategy).toBe('new_supersedes');
  });

  it('similar confidence both non-explicit → ask_user', () => {
    const existing = mkEntry({
      confidence: 0.7,
      source: { type: 'agent_reflection', runId: 'r' as never },
    });
    const r = resolveConflict(
      {
        content: 'new',
        confidence: 0.72,
        source: { type: 'agent_reflection', runId: 'r' as never },
      },
      existing,
    );
    expect(r.strategy).toBe('ask_user');
    if (r.strategy === 'ask_user') {
      expect(r.diff).toBeLessThan(0.2);
    }
  });

  it('both non-explicit but diff ≥ threshold → new_supersedes (§7.6 守则 2 默认)', () => {
    const existing = mkEntry({
      confidence: 0.95,
      source: { type: 'agent_reflection', runId: 'r_old' as never },
    });
    const r = resolveConflict(
      {
        content: 'new',
        confidence: 0.5,
        source: { type: 'agent_reflection', runId: 'r' as never },
      },
      existing,
    );
    // SPEC §7.6 守则 2：语义矛盾默认「新条目 supersedes 旧条目」；
    //   ask_user 仅适用于 confidence 差 < 0.2 且来源都非 user_explicit
    expect(r.strategy).toBe('new_supersedes');
  });
});

describe('applySupersedes', () => {
  it('calls setSupersedes + archive', () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const applier = {
      setSupersedes(newId: MemoryId, oldId: MemoryId) {
        calls.push({ method: 'setSupersedes', args: [newId, oldId] });
      },
      archive(id: MemoryId) {
        calls.push({ method: 'archive', args: [id] });
      },
    };
    applySupersedes(applier, id('new'), id('old'));
    expect(calls).toEqual([
      { method: 'setSupersedes', args: [id('new'), id('old')] },
      { method: 'archive', args: [id('old')] },
    ]);
  });
});

describe('evaluateMemoryWrite', () => {
  it('no duplicate, no conflict → create', () => {
    const v = evaluateMemoryWrite(
      {
        content: 'use vitest',
        confidence: 0.8,
        source: { type: 'user_explicit', messageId: 'm' as never },
      },
      [mkEntry({ content: 'totally unrelated stuff' })],
    );
    expect(v.outcome).toBe('create');
  });

  it('high similarity + no conflict → update', () => {
    const existing = mkEntry({ id: id('match'), content: 'use pnpm for package management' });
    const v = evaluateMemoryWrite(
      {
        content: 'use pnpm for package management',
        confidence: 0.8,
        source: { type: 'user_explicit', messageId: 'm' as never },
      },
      [existing],
      { threshold: 0.5 },
    );
    expect(v.outcome).toBe('update');
    expect(v.matchedId).toBe(id('match'));
  });

  it('duplicate + mutex conflict → supersede', () => {
    const existing = mkEntry({ content: 'never use pnpm' });
    const v = evaluateMemoryWrite(
      {
        content: 'never use pnpm',
        confidence: 0.8,
        source: { type: 'user_explicit', messageId: 'm' as never },
      },
      [existing],
      { threshold: 0.1 },
    );
    expect(v.outcome).toBe('supersede');
  });

  it('conflict + ask_user path → reject + needsUserConfirmation', () => {
    const existing = mkEntry({
      content: 'never use semicolons',
      confidence: 0.7,
      source: { type: 'agent_reflection', runId: 'r' as never },
    });
    const v = evaluateMemoryWrite(
      {
        content: 'always use semicolons',
        confidence: 0.72,
        source: { type: 'agent_reflection', runId: 'r' as never },
      },
      [existing],
    );
    expect(v.outcome).toBe('reject');
    expect(v.needsUserConfirmation).toBe(true);
  });
});
