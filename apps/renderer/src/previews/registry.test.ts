import { describe, expect, it } from 'vitest';
import { findPreview, PREVIEWS } from './registry.ts';

describe('previews/registry', () => {
  it('至少登记 1 个 preview', () => {
    expect(PREVIEWS.length).toBeGreaterThan(0);
    expect(PREVIEWS[0]).toBeDefined();
  });

  it('每个 entry 都有 name / label / Component', () => {
    for (const p of PREVIEWS) {
      expect(p.name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(p.label.length).toBeGreaterThan(0);
      expect(typeof p.Component).toBe('function');
    }
  });

  it('name 唯一', () => {
    const names = PREVIEWS.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('findPreview 命中', () => {
    const first = PREVIEWS[0];
    if (!first) throw new Error('expected PREVIEWS[0]');
    const entry = findPreview(first.name);
    expect(entry).not.toBeNull();
    expect(entry?.name).toBe(first.name);
  });

  it('findPreview null 输入返回 null', () => {
    expect(findPreview(null)).toBeNull();
    expect(findPreview(undefined)).toBeNull();
    expect(findPreview('')).toBeNull();
  });

  it('findPreview 非法 name 返回 null', () => {
    expect(findPreview('not-exist')).toBeNull();
  });
});
