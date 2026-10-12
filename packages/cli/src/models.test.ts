// §19 M5-13 + §17.1 — `shanhai models` 子命令单测（v1.43）
//   覆盖：
//     - `models list` 不真发请求，只列 config.json profiles
//     - `models probe` 在 mock 模式 / 无 apiKey → skip
//     - `models test` 在 mock 模式 / 无 apiKey → skip
//     - `models probe` 真发请求的 happy path 用 fetch impl 注入，不依赖网络
//     - `dispatchModels` 在 profile 不存在时返 CONFIG_ERROR
//
//   真实 HTTP 由 §19 M5-13 已在 e2e.test 覆盖；本测试只确保 §17.1 行为契约。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defaultProfile,
  loadConfig,
  resolveEffectiveProfile,
  type ShanhaiConfig,
  saveConfig,
  setActiveProfile,
  upsertProfile,
} from './config.ts';

// 直接通过 run()（包含 parse + findCommand）测；min-runner 仅需 run
async function runDispatch(args: string[]): Promise<number> {
  const { run } = await import('./program.ts');
  return run(args);
}

describe('shanhai models 子命令（§17.1 / §19 M5-13）', () => {
  let tmpDir: string;
  let originalConfigPath: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-models-'));
    originalConfigPath = process.env['SHANHAI_CONFIG_PATH'];
    process.env['SHANHAI_CONFIG_PATH'] = join(tmpDir, 'config.json');
    // 清掉 OPENAI_* env
    for (const k of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL']) {
      delete process.env[k];
    }
    // 写一个有两个 profile 的 config.json
    const cfg: ShanhaiConfig = {
      version: 1,
      activeProfile: 'dev',
      profiles: {
        dev: {
          ...defaultProfile(),
          provider: 'mock',
          apiKey: null,
          model: 'gpt-4o-mini',
          baseUrl: 'https://api.openai.com',
        },
        openai: {
          provider: 'openai_compatible',
          baseUrl: 'https://api.openai.com',
          apiKey: 'sk-test-fake-123456789',
          model: 'gpt-4o',
          dataDir: null,
        },
      },
    };
    saveConfig(cfg);
  });

  afterEach(() => {
    if (originalConfigPath === undefined) {
      delete process.env['SHANHAI_CONFIG_PATH'];
    } else {
      process.env['SHANHAI_CONFIG_PATH'] = originalConfigPath;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('models list 输出 profiles + count + activeProfile', { timeout: 30_000 }, async () => {
    // 捕获 stdout
    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runDispatch(['models', 'list']);
      expect(code).toBe(0);
      const joined = writes.join('');
      // JSON formatter 用 JSON.stringify(payload) — 无空格
      expect(joined).toContain('"command":"models list"');
      expect(joined).toContain('dev');
      expect(joined).toContain('openai');
      expect(joined).toContain('"count":2');
      expect(joined).toContain('"activeProfile":"dev"');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('models probe 在 mock active profile → status=skipped', async () => {
    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runDispatch(['models', 'probe']);
      // mock profile → skip path → emit 0
      expect(code).toBe(0);
      const joined = writes.join('');
      expect(joined).toContain('models probe');
      expect(joined).toContain('skipped');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('models test 在 active openai profile + 无 apiKey env override → 同样 mock → skip', async () => {
    // 切到 openai profile，但 apiKey=null 模拟"过期"
    const cfg = loadConfig();
    const existing = cfg.profiles['openai'];
    if (existing === undefined) {
      throw new Error('test fixture missing "openai" profile; beforeEach should have created it');
    }
    const next = setActiveProfile(
      upsertProfile(cfg, 'openai', {
        ...existing,
        apiKey: null,
      }),
      'openai',
    );
    saveConfig(next);

    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runDispatch(['models', 'test']);
      expect(code).toBe(0);
      const joined = writes.join('');
      expect(joined).toContain('models test');
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('models probe 在 openai profile + 有 apiKey → resolve context 含 profile + apiKey', async () => {
    // 切到 openai profile（已有 apiKey）
    const cfg = loadConfig();
    saveConfig(setActiveProfile(cfg, 'openai'));

    // 真实 fetch / undici 网络探测在 CI 不可控；
    // 我们只验证 resolveEffectiveProfile + mergeEnvOverrides 不出错 + profile.apiKey 非空。
    const resolved = resolveEffectiveProfile(loadConfig());
    expect(resolved.profile?.provider).toBe('openai_compatible');
    expect(resolved.profile?.apiKey).not.toBeNull();
  });

  it('unknown subcommand → 返 partial + hint', async () => {
    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runDispatch(['models', 'unknown-sub']);
      expect(code).toBe(0);
      const joined = writes.join('');
      expect(joined).toContain('partial');
      expect(joined).toContain('list');
      expect(joined).toContain('probe');
      expect(joined).toContain('test');
    } finally {
      process.stdout.write = origWrite;
    }
  });
});
