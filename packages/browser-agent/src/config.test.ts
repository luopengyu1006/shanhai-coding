import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig, loadConfig } from './config.ts';

describe('config', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'codel-config-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('returns defaults when no config file exists', () => {
    const loaded = loadConfig({ homeDir: home, env: {} });
    expect(loaded.config.browser.mode).toBe('managed');
    expect(loaded.config.perception.quietMs).toBe(120);
    expect(loaded.config.memory.dir).toBe(join(home, '.codel', 'browser-memory'));
    expect(loaded.warnings).toEqual([]);
  });

  it('merges partial config and keeps defaults for omitted fields', async () => {
    const path = join(home, 'browser.json');
    await writeFile(
      path,
      JSON.stringify({
        browser: { headless: true, viewport: { width: 1440 } },
        perception: { quietMs: 50 },
        unknownSection: { a: 1 },
      }),
      'utf8',
    );
    const loaded = loadConfig({ homeDir: home, env: {}, filePath: path });
    expect(loaded.config.browser.headless).toBe(true);
    expect(loaded.config.browser.viewport.width).toBe(1440);
    expect(loaded.config.browser.viewport.height).toBe(800);
    expect(loaded.config.perception.quietMs).toBe(50);
    expect(loaded.warnings).toEqual([]);
  });

  it('warns on invalid fields and keeps defaults', async () => {
    const path = join(home, 'browser.json');
    await writeFile(
      path,
      JSON.stringify({
        browser: { headless: 'yes', mode: 'bad', viewport: { width: -1 } },
        perception: { quietMs: 'fast' },
        memory: 'nope',
      }),
      'utf8',
    );
    const loaded = loadConfig({ homeDir: home, env: {}, filePath: path });
    expect(loaded.config.browser.headless).toBe(false);
    expect(loaded.config.browser.mode).toBe('managed');
    expect(loaded.config.browser.viewport.width).toBe(1280);
    expect(loaded.config.perception.quietMs).toBe(120);
    expect(loaded.warnings.length).toBeGreaterThanOrEqual(5);
  });

  it('applies env overrides', () => {
    const loaded = loadConfig({
      homeDir: home,
      env: {
        CODEL_BROWSER_HEADLESS: 'true',
        CODEL_BROWSER_MODE: 'attach',
        CODEL_BROWSER_CDP_ENDPOINT: 'http://127.0.0.1:9222',
        CODEL_BROWSER_ALLOW_DOWNLOADS: '1',
        CODEL_BROWSER_VAULT_ALLOW_PLAINTEXT: '1',
        CODEL_BROWSER_ACTION_TIMEOUT_MS: '2500',
        CODEL_BROWSER_LOG_LEVEL: 'debug',
      },
    });
    expect(loaded.config.browser.headless).toBe(true);
    expect(loaded.config.browser.mode).toBe('attach');
    expect(loaded.config.browser.cdpEndpoint).toBe('http://127.0.0.1:9222');
    expect(loaded.config.security.allowDownloads).toBe(true);
    expect(loaded.config.vault.allowPlaintextFallback).toBe(true);
    expect(loaded.config.execution.actionTimeoutMs).toBe(2500);
    expect(loaded.config.logging.level).toBe('debug');
  });

  it('expands ~ in paths', () => {
    const loaded = loadConfig({
      homeDir: home,
      env: { CODEL_BROWSER_PROFILE_DIR: '~/custom-profile' },
    });
    expect(loaded.config.browser.profileDir).toBe(join(home, 'custom-profile'));
  });

  it('defaultConfig is not shared across loads', () => {
    const a = defaultConfig(home);
    const b = defaultConfig(home);
    a.browser.headless = true;
    expect(b.browser.headless).toBe(false);
  });
});
