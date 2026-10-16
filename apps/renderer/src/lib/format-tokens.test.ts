/**
 * §C-rightpane-session-agg — formatTokens / formatPercent 单测
 */
import { describe, expect, it } from 'vitest';
import { formatPercent, formatTokens } from './format-tokens.ts';

describe('formatTokens', () => {
  it('小数字（< 1k）原样显示', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(1)).toBe('1');
    expect(formatTokens(123)).toBe('123');
    expect(formatTokens(999)).toBe('999');
  });

  it('1k ~ 10k 用 k，带 1 位小数', () => {
    expect(formatTokens(1_000)).toBe('1.0k');
    expect(formatTokens(1_234)).toBe('1.2k');
    expect(formatTokens(9_999)).toBe('10.0k'); // round boundary
  });

  it('10k ~ 1M 用 k，整数（不要 12.3k 这种）', () => {
    expect(formatTokens(10_000)).toBe('10k');
    expect(formatTokens(12_300)).toBe('12k');
    expect(formatTokens(123_456)).toBe('123k');
  });

  it('1M ~ 10M 用 M，带 2 位小数', () => {
    expect(formatTokens(1_000_000)).toBe('1.00M');
    expect(formatTokens(1_234_567)).toBe('1.23M');
    expect(formatTokens(9_999_999)).toBe('10.00M');
  });

  it('10M+ 用 M，整数', () => {
    expect(formatTokens(10_000_000)).toBe('10M');
    expect(formatTokens(123_456_789)).toBe('123M');
  });

  it('负数 / NaN / Infinity → 0', () => {
    expect(formatTokens(-1)).toBe('0');
    expect(formatTokens(NaN)).toBe('0');
    expect(formatTokens(Infinity)).toBe('0');
  });
});

describe('formatPercent', () => {
  it('null / undefined → —', () => {
    expect(formatPercent(null)).toBe('—');
    expect(formatPercent(undefined as never)).toBe('—');
  });

  it('0 / 1 → 0.0% / 100.0%', () => {
    expect(formatPercent(0)).toBe('0.0%');
    expect(formatPercent(1)).toBe('100.0%');
  });

  it('普通值', () => {
    expect(formatPercent(0.5)).toBe('50.0%');
    expect(formatPercent(0.366)).toBe('36.6%');
    expect(formatPercent(0.366, 0)).toBe('37%');
  });

  it('NaN → —', () => {
    expect(formatPercent(NaN)).toBe('—');
  });
});
