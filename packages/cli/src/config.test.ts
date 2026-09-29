import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configPath,
  defaultConfig,
  defaultProfile,
  loadConfig,
  mergeEnvOverrides,
  redactApiKey,
  resolveEffectiveProfile,
  type ShanhaiConfig,
  saveConfig,
  setActiveProfile,
  upsertProfile,
} from './config.ts';

describe('cli config module (G-1)', () => {
  let tmpDir: string;
  let originalConfigPath: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-config-'));
    originalConfigPath = process.env['SHANHAI_CONFIG_PATH'];
    process.env['SHANHAI_CONFIG_PATH'] = join(tmpDir, 'config.json');
  });

  afterEach(() => {
    if (originalConfigPath === undefined) {
      delete process.env['SHANHAI_CONFIG_PATH'];
    } else {
      process.env['SHANHAI_CONFIG_PATH'] = originalConfigPath;
    }
    rmSync(tmpDir, { recursive: true, force: true });
    delete process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_BASE_URL'];
    delete process.env['OPENAI_MODEL'];
    delete process.env['SHANHAI_PROFILE'];
  });

  describe('defaultConfig / defaultProfile', () => {
    it('returns version 1 with default profile', () => {
      const c = defaultConfig();
      expect(c.version).toBe(1);
      expect(c.activeProfile).toBe('default');
      expect(Object.keys(c.profiles)).toEqual(['default']);
    });

    it('defaultProfile has no apiKey, provider=mock', () => {
      const p = defaultProfile();
      expect(p.provider).toBe('mock');
      expect(p.apiKey).toBeNull();
      expect(p.model).toBe('gpt-4o-mini');
      expect(p.baseUrl).toBe('https://api.openai.com');
    });
  });

  describe('loadConfig / saveConfig', () => {
    it('returns defaultConfig when file does not exist', () => {
      const c = loadConfig();
      expect(c.version).toBe(1);
      expect(c.activeProfile).toBe('default');
    });

    it('round-trips saveConfig → loadConfig', () => {
      const cfg: ShanhaiConfig = {
        version: 1,
        activeProfile: 'work',
        profiles: {
          default: defaultProfile(),
          work: {
            provider: 'openai_compatible',
            baseUrl: 'https://api.openai.com',
            apiKey: 'sk-test',
            model: 'gpt-4o-mini',
            dataDir: null,
          },
        },
      };
      saveConfig(cfg);
      const loaded = loadConfig();
      expect(loaded.activeProfile).toBe('work');
      expect(loaded.profiles['work']?.apiKey).toBe('sk-test');
    });

    it('handles corrupt JSON by throwing', () => {
      writeFileSync(configPath(), 'this is not json', 'utf-8');
      expect(() => loadConfig()).toThrow(/failed to load config/);
    });

    it('normalizes missing version to 1', () => {
      writeFileSync(configPath(), JSON.stringify({ activeProfile: 'x', profiles: {} }), 'utf-8');
      const c = loadConfig();
      expect(c.version).toBe(1);
      expect(c.activeProfile).toBe('default'); // falls back since 'x' doesn't exist
    });
  });

  describe('resolveEffectiveProfile', () => {
    it('returns activeProfile by default', () => {
      const c: ShanhaiConfig = {
        version: 1,
        activeProfile: 'work',
        profiles: {
          default: defaultProfile(),
          work: { ...defaultProfile(), provider: 'openai_compatible', apiKey: 'sk-x' },
        },
      };
      const r = resolveEffectiveProfile(c);
      expect(r.profileName).toBe('work');
      expect(r.profile.apiKey).toBe('sk-x');
      expect(r.source).toBe('config-active');
    });

    it('SHANHAI_PROFILE env overrides activeProfile', () => {
      const c: ShanhaiConfig = {
        version: 1,
        activeProfile: 'default',
        profiles: {
          default: defaultProfile(),
          work: { ...defaultProfile(), apiKey: 'sk-work' },
        },
      };
      process.env['SHANHAI_PROFILE'] = 'work';
      const r = resolveEffectiveProfile(c);
      expect(r.profileName).toBe('work');
      expect(r.source).toBe('env');
    });

    it('falls back to default when requested profile missing', () => {
      const c: ShanhaiConfig = {
        version: 1,
        activeProfile: 'work',
        profiles: {
          default: { ...defaultProfile(), apiKey: 'sk-default' },
        },
      };
      const r = resolveEffectiveProfile(c);
      expect(r.profileName).toBe('default');
      expect(r.source).toBe('config-default');
    });
  });

  describe('mergeEnvOverrides', () => {
    it('OPENAI_API_KEY env overrides profile.apiKey', () => {
      process.env['OPENAI_API_KEY'] = 'sk-env';
      const merged = mergeEnvOverrides({ ...defaultProfile(), apiKey: 'sk-config' });
      expect(merged.apiKey).toBe('sk-env');
    });

    it('OPENAI_BASE_URL env overrides profile.baseUrl', () => {
      process.env['OPENAI_BASE_URL'] = 'https://custom.example.com';
      const merged = mergeEnvOverrides(defaultProfile());
      expect(merged.baseUrl).toBe('https://custom.example.com');
    });

    it('OPENAI_MODEL env overrides profile.model', () => {
      process.env['OPENAI_MODEL'] = 'gpt-4-turbo';
      const merged = mergeEnvOverrides(defaultProfile());
      expect(merged.model).toBe('gpt-4-turbo');
    });

    it('empty env vars are ignored', () => {
      process.env['OPENAI_API_KEY'] = '';
      const merged = mergeEnvOverrides({ ...defaultProfile(), apiKey: 'sk-config' });
      expect(merged.apiKey).toBe('sk-config');
    });
  });

  describe('setActiveProfile / upsertProfile', () => {
    it('setActiveProfile returns updated config', () => {
      const c = upsertProfile(defaultConfig(), 'work', { ...defaultProfile(), apiKey: 'sk-w' });
      const next = setActiveProfile(c, 'work');
      expect(next.activeProfile).toBe('work');
    });

    it('setActiveProfile throws when profile missing', () => {
      const c = defaultConfig();
      expect(() => setActiveProfile(c, 'nonexistent')).toThrow(/does not exist/);
    });

    it('upsertProfile adds new profile preserving others', () => {
      const c = defaultConfig();
      const next = upsertProfile(c, 'work', { ...defaultProfile(), apiKey: 'sk-w' });
      expect(Object.keys(next.profiles).sort()).toEqual(['default', 'work']);
      expect(next.profiles['work']?.apiKey).toBe('sk-w');
      expect(next.profiles['default']).toEqual(c.profiles['default']);
    });
  });

  describe('redactApiKey', () => {
    it('redacts null to (none)', () => {
      expect(redactApiKey(null)).toBe('(none)');
    });

    it('redacts short keys to ****', () => {
      expect(redactApiKey('sk')).toBe('****');
    });

    it('keeps last 4 chars', () => {
      expect(redactApiKey('sk-test1234')).toBe('****1234');
    });

    it('redacts empty string to (none)', () => {
      expect(redactApiKey('')).toBe('(none)');
    });
  });
});
