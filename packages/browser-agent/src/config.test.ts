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
    expect(loaded.config.vision.artifactsDir).toBe(join(home, '.codel', 'browser-artifacts'));
    expect(loaded.config.vision.jpegQuality).toBe(80);
    expect(loaded.config.vision.maxWidth).toBe(1280);
    expect(loaded.config.vision.maxHeight).toBe(1280);
    expect(loaded.config.vision.maxImageBytes).toBe(1_500_000);
    expect(loaded.config.vision.maxImagesPerResult).toBe(2);
    expect(loaded.config.vision.onFailure).toBe(true);
    expect(loaded.config.vision.maxFailureShotsPerTask).toBe(2);
    expect(loaded.warnings).toEqual([]);
  });

  it('merges partial config and keeps defaults for omitted fields', async () => {
    const path = join(home, 'browser.json');
    await writeFile(
      path,
      JSON.stringify({
        browser: { headless: true, viewport: { width: 1440 } },
        perception: { quietMs: 50 },
        vision: { jpegQuality: 60, onFailure: false },
        unknownSection: { a: 1 },
      }),
      'utf8',
    );
    const loaded = loadConfig({ homeDir: home, env: {}, filePath: path });
    expect(loaded.config.browser.headless).toBe(true);
    expect(loaded.config.browser.viewport.width).toBe(1440);
    expect(loaded.config.browser.viewport.height).toBe(800);
    expect(loaded.config.perception.quietMs).toBe(50);
    // ADR-0091：vision 段合并，未给字段保持默认
    expect(loaded.config.vision.jpegQuality).toBe(60);
    expect(loaded.config.vision.onFailure).toBe(false);
    expect(loaded.config.vision.maxWidth).toBe(1280);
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
    expect(loaded.config.browser.headless).toBe(true);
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
        CODEL_BROWSER_VISION_ARTIFACTS_DIR: join(home, 'shots'),
        CODEL_BROWSER_VISION_ON_FAILURE: '0',
      },
    });
    expect(loaded.config.browser.headless).toBe(true);
    expect(loaded.config.browser.mode).toBe('attach');
    expect(loaded.config.browser.cdpEndpoint).toBe('http://127.0.0.1:9222');
    expect(loaded.config.security.allowDownloads).toBe(true);
    expect(loaded.config.vault.allowPlaintextFallback).toBe(true);
    expect(loaded.config.execution.actionTimeoutMs).toBe(2500);
    expect(loaded.config.logging.level).toBe('debug');
    expect(loaded.config.vision.artifactsDir).toBe(join(home, 'shots'));
    expect(loaded.config.vision.onFailure).toBe(false);
  });

  it('expands ~ in paths', () => {
    const loaded = loadConfig({
      homeDir: home,
      env: { CODEL_BROWSER_PROFILE_DIR: '~/custom-profile' },
    });
    expect(loaded.config.browser.profileDir).toBe(join(home, 'custom-profile'));
  });

  it('2026-11-18：默认单 tab + 不自动关闭（idleShutdownMs=0，env 可开启）', () => {
    const base = loadConfig({ homeDir: home, env: {} });
    expect(base.config.browser.singleTab).toBe(true);
    expect(base.config.browser.idleShutdownMs).toBe(0);

    const overridden = loadConfig({
      homeDir: home,
      env: { CODEL_BROWSER_SINGLE_TAB: '0', CODEL_BROWSER_IDLE_SHUTDOWN_MS: '120000' },
    });
    expect(overridden.config.browser.singleTab).toBe(false);
    expect(overridden.config.browser.idleShutdownMs).toBe(120_000);
  });

  it('defaultConfig is not shared across loads', () => {
    const a = defaultConfig(home);
    const b = defaultConfig(home);
    a.browser.headless = false;
    expect(b.browser.headless).toBe(true);
  });
});
