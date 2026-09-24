import { isErr } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  defaultWellKnownPaths,
  detectPlatform,
  locateRipgrep,
  NOOP_RG_ADAPTER_FACTORY,
  rgBinaryName,
} from './ripgrep.ts';

describe('ripgrep locator (skeleton)', () => {
  it('detectPlatform returns a known enum value', () => {
    const p = detectPlatform();
    expect(p).toMatch(/^(linux|darwin|win32)-(x64|arm64)$/);
  });

  it('rgBinaryName appends .exe on win32', () => {
    expect(rgBinaryName('win32-x64')).toBe('rg.exe');
    expect(rgBinaryName('linux-x64')).toBe('rg');
  });

  it('defaultWellKnownPaths is non-empty for current platform', () => {
    expect(defaultWellKnownPaths(detectPlatform()).length).toBeGreaterThan(0);
  });

  it('locateRipgrep returns either ok or RgNotFoundError (never throws)', () => {
    const r = locateRipgrep();
    if (isErr(r)) expect(r.error.code).toBe('E_RG_NOT_FOUND');
  });

  it('NOOP_RG_ADAPTER_FACTORY yields nothing and reports placeholder version', async () => {
    const a = NOOP_RG_ADAPTER_FACTORY.create();
    const hits: unknown[] = [];
    for await (const h of await a.search({ pattern: 'x', paths: ['.'] })) hits.push(h);
    expect(hits).toEqual([]);
    expect(await a.version()).toBe('0.0.0-placeholder');
  });
});
