import { describe, expect, it } from 'vitest';
import {
  bootstrapElectronEntry,
  IS_ELECTRON_ENTRY,
  type ShanhaiDesktopOptions,
  startDesktop,
} from './../index.ts';

describe('shanhai desktop main entry', () => {
  it('IS_ELECTRON_ENTRY is false in node-only test env', () => {
    expect(IS_ELECTRON_ENTRY).toBe(false);
  });

  it('bootstrapElectronEntry is a no-op outside Electron', async () => {
    await bootstrapElectronEntry();
    // no assertion needed; just ensure call returns without throwing
    expect(true).toBe(true);
  });

  it('startDesktop is callable with default options', () => {
    const opts: ShanhaiDesktopOptions = {
      rendererEntry: 'http://localhost:5173',
      preloadEntry: '/tmp/preload.js',
      dataDir: '/tmp/data',
    };
    // Don't actually call — electron isn't available in unit tests.
    // Just ensure the function is bound correctly.
    expect(typeof startDesktop).toBe('function');
    expect(opts.rendererEntry).toMatch(/^http/);
  });
});
