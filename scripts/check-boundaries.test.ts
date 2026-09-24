import { describe, expect, it } from 'vitest';
import { checkBoundaries } from './check-boundaries.js';

describe('check-boundaries', () => {
  it('passes when all packages conform to SPEC §3.2', () => {
    const violations = checkBoundaries();
    expect(violations).toEqual([]);
  });
});
