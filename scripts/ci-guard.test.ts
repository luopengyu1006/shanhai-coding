import { describe, expect, it } from 'vitest';
import { guardEncoding, guardNoNpmrc, runAllGuards } from './ci-guard.ts';

describe('ci-guard', () => {
  it('encoding guard finds no BOM/CRLF violations in current tree', () => {
    const r = guardEncoding();
    expect(r.ok).toBe(true);
    expect(r.details).toEqual([]);
  });

  it('no-project-npmrc passes when .npmrc absent', () => {
    const r = guardNoNpmrc();
    expect(r.ok).toBe(true);
  });

  it('runAllGuards composes individual guards', () => {
    const r = runAllGuards();
    expect(typeof r.overall.ok).toBe('boolean');
    expect(Array.isArray(r.overall.failed)).toBe(true);
  });
});
