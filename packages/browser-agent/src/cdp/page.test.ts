import { describe, expect, it } from 'vitest';
import { clickFallbackOrder, keyboardFallbackKey } from './page.ts';

describe('click fallback chain', () => {
  it('uses coordinate first by default, then DOM, then keyboard', () => {
    expect(clickFallbackOrder('coordinate-first')).toEqual(['coordinate', 'dom', 'keyboard']);
  });

  it('honours dom-first strategy', () => {
    expect(clickFallbackOrder('dom-first')).toEqual(['dom', 'coordinate', 'keyboard']);
  });

  it('uses Space for checkbox-like roles and Enter otherwise', () => {
    expect(keyboardFallbackKey('checkbox')).toBe('Space');
    expect(keyboardFallbackKey('switch')).toBe('Space');
    expect(keyboardFallbackKey('radio')).toBe('Space');
    expect(keyboardFallbackKey('button')).toBe('Enter');
    expect(keyboardFallbackKey('link')).toBe('Enter');
  });
});
