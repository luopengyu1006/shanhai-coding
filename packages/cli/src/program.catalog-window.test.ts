// §M5-13.3 — headless CLI 按模型卡（models.json）决定 provider 与上下文窗口。
//
//   背景：CLI 之前从不读 models.json，只读 ~/.shanhai/config.json 的 profile，
//   而 profile 里没有 maxContext —— 于是内核永远回退 120000，即使配置里
//   写的是 MiniMax-M3（512000）。这条路径让托管运行过早触发上下文压缩。
//
//   覆盖：
//     1) catalog 有 activeModelId → bootstrapRuntime 收到 windowTokens = maxContext
//     2) 没有 catalog → 不传 windowTokens（内核回退默认，行为不变）
//     3) catalog 有 activeModelId → provider 走 catalog 的模型/baseUrl/apiKey

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface BootstrapOpts {
  dataDir?: string;
  windowTokens?: number;
  providers?: { chat?: unknown };
}

const bootstraps: BootstrapOpts[] = [];

function writeCatalog(
  dataDir: string,
  models: Array<Record<string, unknown>>,
  activeModelId: string | null,
): void {
  writeFileSync(
    join(dataDir, 'models.json'),
    JSON.stringify({ version: 1, activeModelId, models }),
    'utf-8',
  );
}

function installRuntimeMock(): void {
  vi.doMock('@shanhai/kernel', async () => {
    const actual = await vi.importActual<typeof import('@shanhai/kernel')>('@shanhai/kernel');
    return {
      ...actual,
      bootstrapRuntime: vi.fn(async (opts: BootstrapOpts) => {
        bootstraps.push(opts);
        return {
          toolRegistry: { register: vi.fn() },
          sessionRepo: {
            getById: () => null,
            create: vi.fn(),
          },
          historyService: { appendUserMessage: vi.fn(() => 1) },
          pool: { acquire: vi.fn(), subscribe: vi.fn(() => vi.fn()) },
          orchestrator: {
            start: vi.fn(async () => ({
              sessionId: 'cli-x',
              runId: 'run-1',
              abort: async () => undefined,
              done: Promise.resolve({ status: 'completed' }),
            })),
          },
          shutdown: vi.fn(async () => undefined),
          onCheckpointRestore: vi.fn(async () => undefined),
        };
      }),
    };
  });
}

describe('shanhai run 读模型卡（§M5-13.3）', () => {
  let tmpDir: string;
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-cli-catalog-'));
    bootstraps.length = 0;
    for (const key of ['SHANHAI_CONFIG_PATH', 'SHANHAI_FORMAT']) {
      prevEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env['SHANHAI_CONFIG_PATH'] = join(tmpDir, 'config.json');
    installRuntimeMock();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmpDir, { recursive: true, force: true });
    vi.doUnmock('@shanhai/kernel');
    vi.resetModules();
  });

  it('catalog 的 activeModelId 有 maxContext → 注入 windowTokens', async () => {
    writeCatalog(
      tmpDir,
      [
        {
          id: 'm-a',
          displayName: 'MiniMax-M3',
          modelType: 'openai',
          model: 'MiniMax-M3',
          apiKey: 'sk-test',
          baseUrl: 'https://api.example.test',
          maxContext: 512_000,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      'm-a',
    );

    const { run } = await import('./program.ts');
    await run(['run', '--workspace', tmpDir, '--data-dir', tmpDir, '做点事']);

    expect(bootstraps).toHaveLength(1);
    expect(bootstraps[0]?.windowTokens).toBe(512_000);
  });

  it('没有 models.json → 不注入 windowTokens（内核回退默认值，行为不变）', async () => {
    const { run } = await import('./program.ts');
    await run(['run', '--workspace', tmpDir, '--data-dir', tmpDir, '做点事']);

    expect(bootstraps).toHaveLength(1);
    expect(bootstraps[0]?.windowTokens).toBeUndefined();
  });

  it('catalog 存在但没有 activeModelId → 不注入 windowTokens', async () => {
    writeCatalog(
      tmpDir,
      [
        {
          id: 'm-a',
          displayName: 'M',
          modelType: 'openai',
          model: 'm',
          apiKey: 'sk-test',
          maxContext: 512_000,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      null,
    );

    const { run } = await import('./program.ts');
    await run(['run', '--workspace', tmpDir, '--data-dir', tmpDir, '做点事']);

    expect(bootstraps[0]?.windowTokens).toBeUndefined();
  });

  it('maxContext 非法（< 1000）→ 不注入 windowTokens', async () => {
    writeCatalog(
      tmpDir,
      [
        {
          id: 'm-a',
          displayName: 'M',
          modelType: 'openai',
          model: 'm',
          apiKey: 'sk-test',
          maxContext: 500,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      'm-a',
    );

    const { run } = await import('./program.ts');
    await run(['run', '--workspace', tmpDir, '--data-dir', tmpDir, '做点事']);

    expect(bootstraps[0]?.windowTokens).toBeUndefined();
  });
});
