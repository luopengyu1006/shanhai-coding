import { describe, expect, it } from 'vitest';
import { colors, columns, motion, radii, spacing, zIndex } from './tokens.ts';

describe('design tokens', () => {
  it('radii 与 css --zh-r-* 一一对应', () => {
    expect(radii.r1).toBe(4);
    expect(radii.r2).toBe(8);
    expect(radii.r3).toBe(12);
    expect(radii.r4).toBe(16);
    expect(radii.r6).toBe(24);
    expect(radii.r8).toBe(32);
  });

  it('spacing 为 4 的倍数', () => {
    for (const v of Object.values(spacing)) {
      expect(v % 4).toBe(0);
    }
  });

  it('三栏宽度 240 / 280 / 56', () => {
    expect(columns.left).toBe(240);
    expect(columns.right).toBe(280);
    expect(columns.collapsed).toBe(56);
  });

  it('动效时长为正', () => {
    for (const v of Object.values(motion)) {
      expect(v).toBeGreaterThan(0);
    }
  });

  it('层级单调递增', () => {
    const z = Object.values(zIndex);
    for (let i = 1; i < z.length; i += 1) {
      const prev = z[i - 1];
      const cur = z[i];
      if (prev === undefined || cur === undefined) {
        throw new Error(`undefined z-index at index ${i - 1} or ${i}`);
      }
      expect(cur).toBeGreaterThan(prev);
    }
  });

  it('vermilion / ink / state 颜色非空', () => {
    expect(colors.vermilion.base).toMatch(/^#[0-9a-f]{6}$/i);
    expect(colors.ink.base).toMatch(/^#[0-9a-f]{6}$/i);
    expect(colors.state.ok).toMatch(/^#[0-9a-f]{6}$/i);
    expect(colors.state.warn).toMatch(/^#[0-9a-f]{6}$/i);
    expect(colors.state.err).toMatch(/^#[0-9a-f]{6}$/i);
  });
});
