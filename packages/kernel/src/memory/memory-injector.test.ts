// SPEC §7.7 / §19 M3-10 — MemoryInjector 单测
//   覆盖：
//     1. 确定性排序（pinned > project > longterm > id 升序）
//     2. 同输入两次渲染字节完全相同（cache-friendly）
//     3. 预算裁剪：超 cap 时尾部进 omittedIds；omittedCount 与列表一致
//     4. pinned 无条件保留（受硬上限）
//     5. relevance 影响排序（高 relevance 排前面）
//     6. renderMemoryBlock 空数组 → '<memory></memory>'
//     7. 项目约定 + 用户偏好 标签分组正确

import type { IsoTimestamp, MemoryEntry, MemoryId, MemoryInjection } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createMemoryInjector,
  deriveOmittedEntries,
  estimateEntryTokens,
  MEMORY_INJECTION_CAP_RATIO_DEFAULT,
  MemoryInjector,
  pruneByBudget,
  renderMemoryBlock,
  sortForInjection,
} from './memory-injector.ts';

const NOW = '2026-09-23T12:00:00.000Z' as IsoTimestamp;
const id = (s: string): MemoryId => s as MemoryId;
let testCounter = 0;
type MkOverrides = Omit<Partial<MemoryEntry>, 'id'> & { id?: string };
function mkEntry(overrides: MkOverrides = {}): MemoryEntry {
  testCounter++;
  const baseId = id(`mem_${testCounter.toString().padStart(8, '0')}_test`);
  const out: MemoryEntry = {
    id: baseId,
    layer: 'longterm',
    kind: 'user_preference',
    content: '测试条目',
    scope: { projectKey: 'p1', userId: 'u1' },
    status: 'active',
    confidence: 0.5,
    hitCount: 0,
    lastHitAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    source: { type: 'user_explicit', messageId: 'msg_test' as never },
    supersedes: null,
    embeddingKey: null,
    tags: [],
  };
  const finalId = overrides.id !== undefined ? id(overrides.id) : baseId;
  const merged: MemoryEntry = { ...out, ...overrides, id: finalId } as MemoryEntry;
  return merged;
}

describe('sortForInjection', () => {
  it('pinned entries first', () => {
    const a = mkEntry({ id: 'a_longterm_active', layer: 'longterm' });
    const b = mkEntry({ id: 'b_project_active', layer: 'project' });
    const c = mkEntry({ id: 'c_pinned', status: 'pinned', layer: 'longterm' });
    const sorted = sortForInjection([a, b, c]);
    expect(sorted.map((e) => e.id)).toEqual(['c_pinned', 'b_project_active', 'a_longterm_active']);
  });

  it('project layer before longterm at same status', () => {
    const longterm = mkEntry({ id: 'l1', layer: 'longterm' });
    const project = mkEntry({ id: 'p1', layer: 'project' });
    const sorted = sortForInjection([longterm, project]);
    expect(sorted.map((e) => e.id)).toEqual(['p1', 'l1']);
  });

  it('id ascending within same layer+status', () => {
    const a = mkEntry({ id: 'z', layer: 'longterm' });
    const b = mkEntry({ id: 'a', layer: 'longterm' });
    const m = mkEntry({ id: 'm', layer: 'longterm' });
    const sorted = sortForInjection([a, b, m]);
    expect(sorted.map((e) => e.id)).toEqual(['a', 'm', 'z']);
  });

  it('full priority: pinned > project > longterm; within group id asc', () => {
    const lz = mkEntry({ id: 'lz', layer: 'longterm' });
    const la = mkEntry({ id: 'la', layer: 'longterm' });
    const pz = mkEntry({ id: 'pz', layer: 'project' });
    const pa = mkEntry({ id: 'pa', layer: 'project' });
    const pl = mkEntry({ id: 'pl', layer: 'project', status: 'pinned' });
    const ll = mkEntry({ id: 'll', layer: 'longterm', status: 'pinned' });
    const sorted = sortForInjection([lz, la, pz, pa, pl, ll]);
    expect(sorted.map((e) => e.id)).toEqual(['ll', 'pl', 'pa', 'pz', 'la', 'lz']);
  });

  it('does not mutate input array', () => {
    const a = mkEntry({ id: 'a' });
    const b = mkEntry({ id: 'b' });
    const input = [a, b];
    const before = input.slice();
    sortForInjection(input);
    expect(input).toEqual(before);
  });
});

describe('renderMemoryBlock — deterministic', () => {
  it('empty input → <memory></memory>', () => {
    expect(renderMemoryBlock([])).toBe('<memory></memory>');
  });

  it('two calls produce identical bytes', () => {
    const entries = [
      mkEntry({ id: 'p1', layer: 'project', content: '强制 pnpm' }),
      mkEntry({ id: 'l1', layer: 'longterm', kind: 'user_preference', content: '不要写注释' }),
    ];
    const a = renderMemoryBlock(entries);
    const b = renderMemoryBlock(entries);
    expect(a).toBe(b);
  });

  it('contains project tag prefix', () => {
    const entries = [mkEntry({ id: 'p1', layer: 'project', content: '强制 pnpm' })];
    const block = renderMemoryBlock(entries);
    expect(block).toContain('<!-- 项目约定 -->');
    expect(block).toContain('project/强制');
    expect(block).toContain('强制 pnpm');
  });

  it('contains longterm tag prefix', () => {
    const entries = [mkEntry({ id: 'l1', layer: 'longterm', content: 'no comments' })];
    const block = renderMemoryBlock(entries);
    expect(block).toContain('<!-- 用户偏好 -->');
    expect(block).toContain('longterm/');
    expect(block).toContain('no comments');
  });

  it('pinned shown under dedicated header', () => {
    const entries = [
      mkEntry({ id: 'p1', status: 'pinned', content: 'always pnpm' }),
      mkEntry({ id: 'l1', layer: 'longterm', content: 'no yarn' }),
    ];
    const block = renderMemoryBlock(entries);
    expect(block).toContain('<!-- 永久保留 -->');
    expect(block).toContain('pinned/');
  });

  it('strips newlines in content to keep one line per entry', () => {
    const entries = [mkEntry({ id: 'p1', content: 'line1\nline2\r\nline3' })];
    const block = renderMemoryBlock(entries);
    expect(block).not.toMatch(/line1\n/);
    expect(block).toContain('line1 line2 line3');
  });
});

describe('estimateEntryTokens', () => {
  it('returns positive integer', () => {
    const t = estimateEntryTokens(mkEntry({ content: 'a' }));
    expect(t).toBeGreaterThan(0);
    expect(Number.isInteger(t)).toBe(true);
  });

  it('CJK content produces smaller char/token ratio', () => {
    const en = estimateEntryTokens(mkEntry({ content: 'a'.repeat(100) }));
    const cn = estimateEntryTokens(mkEntry({ content: '中'.repeat(100) }));
    // §5.5 估算器保守（宁高不低）：CJK 按 chars/1.6、英文按 chars/3.6，
    //   即 CJK 的 char/token 比更小 → 同字符数下 CJK token 数更大
    expect(cn).toBeGreaterThan(en);
  });
});

describe('pruneByBudget', () => {
  it('over cap → tail omitted', () => {
    const entries = Array.from({ length: 20 }, (_, i) =>
      mkEntry({
        id: `e${i.toString().padStart(2, '0')}`,
        layer: 'longterm',
        content: 'X'.repeat(50),
        confidence: 0.5 + i * 0.01,
      }),
    );
    const cap = 50;
    const result = pruneByBudget(entries, cap);
    expect(result.kept.length).toBeLessThan(entries.length);
    expect(result.omitted.length).toBeGreaterThan(0);
    expect(result.omittedIds.length).toBe(result.omitted.length);
  });

  it('pinned entries always kept under hard cap', () => {
    const pinned = mkEntry({
      id: 'p',
      status: 'pinned',
      content: 'pinned content',
      layer: 'longterm',
    });
    const others = Array.from({ length: 10 }, (_, i) =>
      mkEntry({ id: `o${i}`, content: 'other', layer: 'longterm' }),
    );
    const result = pruneByBudget([pinned, ...others], 5);
    expect(result.kept.find((e) => e.id === id('p'))).toBeDefined();
  });

  it('relevance influences ordering: high relevance kept before low relevance', () => {
    const a = mkEntry({ id: 'a', content: 'aaaa', confidence: 0.5, layer: 'longterm' });
    const b = mkEntry({ id: 'b', content: 'bbbb', confidence: 0.5, layer: 'longterm' });
    const relevance = [
      { entryId: 'a', relevance: 0.1 },
      { entryId: 'b', relevance: 0.9 },
    ];
    const result = pruneByBudget([a, b], 100, { relevance });
    expect(result.kept[0]?.id).toBe(id('b'));
  });

  it('returned kept array is deterministically sorted', () => {
    const entries = [
      mkEntry({ id: 'a', layer: 'longterm' }),
      mkEntry({ id: 'c', layer: 'longterm' }),
      mkEntry({ id: 'b', layer: 'longterm' }),
    ];
    const result = pruneByBudget(entries, 1000);
    expect(result.kept.map((e) => e.id)).toEqual([id('a'), id('b'), id('c')]);
  });
});

describe('MemoryInjector.inject', () => {
  const injector = new MemoryInjector();

  it('produces MemoryInjection with deterministic bytes', () => {
    const candidates = [
      mkEntry({ id: 'a', layer: 'longterm', content: 'no yarn' }),
      mkEntry({ id: 'b', layer: 'project', content: 'use pnpm' }),
    ];
    const opts = { budget: { contextWindowTokens: 10000, capTokens: 500 } };
    const a = injector.inject({ candidates }, opts);
    const b = injector.inject({ candidates }, opts);
    expect(a.renderedBlock).toBe(b.renderedBlock);
    expect(a.tokens).toBe(b.tokens);
  });

  it('omittedCount equals omitted entries count', () => {
    const candidates = Array.from({ length: 50 }, (_, i) =>
      mkEntry({ id: `e${i}`, layer: 'longterm', content: 'X'.repeat(200) }),
    );
    const out = injector.inject(
      { candidates },
      { budget: { contextWindowTokens: 100000, capTokens: 50 } },
    );
    expect(out.omittedCount).toBe(candidates.length - out.entries.length);
  });

  it('default cap is 5% of contextWindowTokens', () => {
    expect(MEMORY_INJECTION_CAP_RATIO_DEFAULT).toBe(0.05);
    const customInjector = new MemoryInjector();
    const candidates = Array.from({ length: 200 }, (_, i) =>
      mkEntry({ id: `e${i}`, layer: 'longterm', content: 'X'.repeat(100) }),
    );
    const out = customInjector.inject(
      { candidates },
      { budget: { contextWindowTokens: 10_000, capTokens: 0 } },
    );
    expect(out.entries.length).toBeLessThan(candidates.length);
    expect(out.omittedCount).toBeGreaterThan(0);
  });

  it('createMemoryInjector returns instance', () => {
    const i = createMemoryInjector();
    expect(i).toBeInstanceOf(MemoryInjector);
  });

  it('render() returns same shape as inject()', () => {
    const injector = createMemoryInjector();
    const candidates = [mkEntry({ id: 'x' })];
    const opts = { budget: { contextWindowTokens: 1000, capTokens: 100 } };
    const a = injector.render({ candidates }, opts);
    const b = injector.inject({ candidates }, opts);
    expect(a.renderedBlock).toBe(b.renderedBlock);
    expect(a.entries.map((e) => e.id)).toEqual(b.entries.map((e) => e.id));
  });

  it('exports MemoryInjection structure', () => {
    const candidates = [mkEntry({ id: 'x', content: 'hello world' })];
    const out = injector.inject(
      { candidates },
      { budget: { contextWindowTokens: 1000, capTokens: 100 } },
    );
    const shape: MemoryInjection = out;
    expect(shape).toHaveProperty('entries');
    expect(shape).toHaveProperty('tokens');
    expect(shape).toHaveProperty('renderedBlock');
    expect(shape).toHaveProperty('omittedCount');
  });
});

describe('deriveOmittedEntries', () => {
  it('returns diff candidates - kept', () => {
    const all = [mkEntry({ id: 'a' }), mkEntry({ id: 'b' }), mkEntry({ id: 'c' })];
    const kept = [all[0]!, all[1]!];
    const omitted = deriveOmittedEntries(all, kept);
    expect(omitted.map((e) => e.id)).toEqual([id('c')]);
  });

  it('all kept → empty omitted', () => {
    const all = [mkEntry({ id: 'a' })];
    expect(deriveOmittedEntries(all, all)).toEqual([]);
  });
});
