// 插件宿主装配测试 — config.json 启用名单 / dir→file URL / 工具注入与释放
//
//   用真实临时目录 + mock dynamicImport（不依赖具体插件的构建产物，避免构建顺序耦合）。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Tool } from '@shanhai/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountPlugins, savePluginRuntimeConfig } from './plugin-runtime.ts';

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'shanhai-plugin-runtime-'));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function writePlugin(name: string, manifest: Record<string, unknown>) {
  const dir = join(dataDir, 'plugins', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({
      name,
      version: '0.0.1',
      displayName: name,
      description: 'test plugin',
      entry: 'index.js',
      permissions: ['read'],
      capabilities: ['tools'],
      minHostVersion: '0.0.1',
      ...manifest,
    }),
  );
}

function makeRegistry() {
  const tools = new Map<string, Tool>();
  return {
    register: (t: Tool, opts?: { replace?: boolean }) => {
      if (!opts?.replace && tools.has(t.manifest.name)) throw new Error(`dup ${t.manifest.name}`);
      tools.set(t.manifest.name, t);
    },
    unregister: (n: string) => {
      tools.delete(n);
    },
    all: () => [...tools.values()],
  };
}

describe('mountPlugins（§9.6 宿主装配）', () => {
  it('无 config.json → null（零副作用）', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'shanhai-empty-'));
    try {
      const m = await mountPlugins({ dataDir: empty });
      expect(m).toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('enabled 为空 → null', async () => {
    savePluginRuntimeConfig(dataDir, { enabled: [] });
    expect(await mountPlugins({ dataDir })).toBeNull();
  });

  it('目录里没有对应插件 → not found 警告 → null；mount.log 落盘（打包态可观测性）', async () => {
    savePluginRuntimeConfig(dataDir, { enabled: ['ghost'] });
    const warns: string[] = [];
    const m = await mountPlugins({
      dataDir,
      logger: {
        info: () => {},
        warn: (m_) => warns.push(m_),
        error: () => {},
        debug: () => {},
      },
    });
    expect(m).toBeNull();
    expect(warns.some((w) => w.includes('ghost'))).toBe(true);
    // 2026-12-06 实例教训：打包态 console 不可见，挂载结果必须落盘
    const logPath = join(dataDir, 'plugins', 'mount.log');
    expect(existsSync(logPath)).toBe(true);
    const logText = readFileSync(logPath, 'utf-8');
    expect(logText).toContain('ghost: NOT FOUND');
    expect(logText).toContain('mount finished: 0 plugins loaded');
  });

  it('挂载成功：activate 收到 host → 工具注入 registry（origin=plugin）→ execute 透传', async () => {
    writePlugin('demo', {});
    savePluginRuntimeConfig(dataDir, { enabled: ['demo'] });
    const deactivate = vi.fn(async () => {});
    const activate = vi.fn(async (host) => {
      host.registerTool({
        name: 'demo_tool',
        version: '0.0.1',
        title: 'Demo',
        description: 'demo tool',
        whenToUse: 'test',
        inputSchema: { type: 'object' },
        permission: 'read',
        cost: { tier: 'low' },
        stages: ['explore'],
        tags: [],
        concurrencySafe: true,
        externalizesResult: false,
        timeoutMs: 1000,
        retryable: false,
        maxRetries: 0,
        requires: [],
        origin: 'plugin' as const,
        cacheable: false,
        schemaTokens: 0,
        execute: async (input: unknown) => ({ ok: true, value: { echo: input } }),
      } as never);
    });
    const mounted = await mountPlugins({
      dataDir,
      dynamicImport: async () => ({ default: { activate, deactivate } }),
    });
    expect(mounted).not.toBeNull();
    expect(mounted?.mountedNames).toEqual(['demo']);
    expect(activate).toHaveBeenCalledTimes(1);

    const registry = makeRegistry();
    const n = mounted!.attach(registry);
    expect(n).toBe(1);
    const tool = registry.all().find((t) => t.manifest.name === 'demo_tool');
    expect(tool).toBeDefined();
    expect(tool!.manifest.origin).toBe('plugin');
    // validate 透传 + execute 结果形状透传
    const v = tool!.validate({ x: 1 });
    expect(v.ok).toBe(true);
    const run = await tool!.execute({ x: 1 }, {} as never);
    expect(run.ok).toBe(true);
    if (run.ok) expect(run.value).toEqual({ echo: { x: 1 } });

    await mounted!.dispose();
    expect(deactivate).toHaveBeenCalledTimes(1);
    expect(registry.all().find((t) => t.manifest.name === 'demo_tool')).toBeUndefined();
  });

  it('插件 execute 返回裸值 → 包装为 ok', async () => {
    writePlugin('bare', {});
    savePluginRuntimeConfig(dataDir, { enabled: ['bare'] });
    const mounted = await mountPlugins({
      dataDir,
      dynamicImport: async () => ({
        default: {
          activate: async (host: never) => {
            (host as { registerTool: (t: never) => void }).registerTool({
              name: 'bare_tool',
              version: '0.0.1',
              title: 'Bare',
              description: 'bare tool',
              whenToUse: 'test',
              inputSchema: {},
              permission: 'read',
              cost: { tier: 'low' },
              stages: [],
              tags: [],
              concurrencySafe: true,
              externalizesResult: false,
              timeoutMs: 1000,
              retryable: false,
              maxRetries: 0,
              requires: [],
              origin: 'plugin',
              cacheable: false,
              schemaTokens: 0,
              execute: async () => 42, // 裸值
            } as never);
          },
        },
      }),
    });
    const registry = makeRegistry();
    mounted!.attach(registry);
    const tool = registry.all().find((t) => t.manifest.name === 'bare_tool')!;
    const run = await tool.execute({}, {} as never);
    expect(run.ok).toBe(true);
    if (run.ok) expect(run.value).toBe(42);
    await mounted!.dispose();
  });

  it('插件 activate 抛错 → 不挂载且不影响其它插件', async () => {
    writePlugin('bad', {});
    writePlugin('good2', {});
    savePluginRuntimeConfig(dataDir, { enabled: ['bad', 'good2'] });
    const mounted = await mountPlugins({
      dataDir,
      dynamicImport: async (url: string) => {
        if (url.includes('/bad/')) {
          return {
            default: {
              activate: async () => {
                throw new Error('boom');
              },
            },
          };
        }
        return {
          default: {
            activate: async (host: never) => {
              (host as { registerTool: (t: never) => void }).registerTool({
                name: 'good2_tool',
                version: '0.0.1',
                title: 'G',
                description: 'g',
                whenToUse: 't',
                inputSchema: {},
                permission: 'read',
                cost: { tier: 'low' },
                stages: [],
                tags: [],
                concurrencySafe: true,
                externalizesResult: false,
                timeoutMs: 1000,
                retryable: false,
                maxRetries: 0,
                requires: [],
                origin: 'plugin',
                cacheable: false,
                schemaTokens: 0,
                execute: async () => 1,
              } as never);
            },
          },
        };
      },
    });
    expect(mounted).not.toBeNull();
    expect(mounted!.mountedNames).toEqual(['good2']);
    const registry = makeRegistry();
    expect(mounted!.attach(registry)).toBe(1);
    await mounted!.dispose();
  });
});
