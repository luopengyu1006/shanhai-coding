import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME, resolveTheme, THEME_STORAGE_KEY } from './theme.ts';

describe('resolveTheme', () => {
  it('默认 dark', () => {
    expect(DEFAULT_THEME).toBe('dark');
  });

  it('null / undefined 走默认', () => {
    expect(resolveTheme(null)).toBe('dark');
    expect(resolveTheme(undefined)).toBe('dark');
    expect(resolveTheme('')).toBe('dark');
  });

  it('非法值走默认', () => {
    expect(resolveTheme('sepia')).toBe('dark');
    expect(resolveTheme('auto')).toBe('dark');
  });

  it('合法值原样返回', () => {
    expect(resolveTheme('dark')).toBe('dark');
    expect(resolveTheme('light')).toBe('light');
  });

  it('storage key 与约定一致', () => {
    expect(THEME_STORAGE_KEY).toBe('shanhai.theme');
  });
});
