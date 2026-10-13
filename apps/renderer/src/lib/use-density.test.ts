import { describe, expect, it } from 'vitest';
import { type Density, resolveDensity } from './use-density.ts';

describe('resolveDensity', () => {
  const cases: Array<[number, Density | null, Density]> = [
    [1920, null, 'wide'],
    [1440, null, 'wide'],
    [1280, null, 'wide'],
    [1279, null, 'cozy'],
    [1024, null, 'cozy'],
    [1023, null, 'compact'],
    [900, null, 'compact'],
    [768, null, 'compact'],
    [767, null, 'narrow'],
    [480, null, 'narrow'],
    [0, null, 'narrow'],
  ];

  for (const [width, override, expected] of cases) {
    it(`width=${width} override=${override ?? 'auto'} → ${expected}`, () => {
      expect(resolveDensity(width, override)).toBe(expected);
    });
  }

  it('override 优先于自动判定', () => {
    expect(resolveDensity(1920, 'narrow')).toBe('narrow');
    expect(resolveDensity(500, 'wide')).toBe('wide');
  });
});
