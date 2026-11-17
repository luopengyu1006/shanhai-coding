import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BROWSER_HOST_ENTRY_ENV,
  BROWSER_SERVER_ID,
  ensureBrowserServer,
  resolveBrowserHostLaunch,
} from './browser-host-launch.ts';
import { defaultMcpConfig, findServer, type McpConfigFile } from './mcp-config.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shanhai-browser-launch-'));
  tempDirs.push(dir);
  return dir;
}

function writeEntry(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '// test entry\n', 'utf-8');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveBrowserHostLaunch', () => {
  it('优先使用打包态 resources/browser-host/main.mjs，并注入 ELECTRON_RUN_AS_NODE', () => {
    const dir = makeTempDir();
    const entry = join(dir, 'browser-host', 'main.mjs');
    writeEntry(entry);

    const launch = resolveBrowserHostLaunch({
      resourcesPath: dir,
      execPath: 'C:/electron.exe',
      isElectron: true,
    });

    expect(launch).not.toBeNull();
    expect(launch?.entryPath).toBe(entry);
    expect(launch?.command).toBe('C:/electron.exe');
    expect(launch?.args).toEqual([entry]);
    expect(launch?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
  });

  it('显式 SHANHAI_BROWSER_HOST_ENTRY 覆盖 resources 候选', () => {
    const dir = makeTempDir();
    const bundled = join(dir, 'browser-host', 'main.mjs');
    const explicit = join(dir, 'custom', 'host.mjs');
    writeEntry(bundled);
    writeEntry(explicit);

    const launch = resolveBrowserHostLaunch({
      resourcesPath: dir,
      execPath: 'node',
      isElectron: false,
      env: { [BROWSER_HOST_ENTRY_ENV]: explicit },
    });

    expect(launch?.entryPath).toBe(explicit);
    expect(launch?.env).toEqual({});
  });

  it('非 Electron 运行时不注入 ELECTRON_RUN_AS_NODE', () => {
    const dir = makeTempDir();
    const entry = join(dir, 'browser-host', 'main.mjs');
    writeEntry(entry);

    const launch = resolveBrowserHostLaunch({
      resourcesPath: dir,
      execPath: '/usr/bin/node',
      isElectron: false,
    });

    expect(launch?.env).toEqual({});
  });
});

describe('ensureBrowserServer', () => {
  it('缺省时注入 browser server，且字段符合约定', () => {
    const config = defaultMcpConfig();
    const result = ensureBrowserServer(config, {
      command: 'node',
      args: ['C:/repo/packages/browser-agent/dist/mcp/main.js'],
      env: {},
      entryPath: 'C:/repo/packages/browser-agent/dist/mcp/main.js',
    });

    expect(result.changed).toBe(true);
    expect(result.reason).toBe('added');
    const server = findServer(result.config, BROWSER_SERVER_ID);
    expect(server).toMatchObject({
      id: BROWSER_SERVER_ID,
      transport: 'stdio',
      command: 'node',
      args: ['C:/repo/packages/browser-agent/dist/mcp/main.js'],
      enabled: true,
      timeoutMs: 60_000,
      autoApprove: false,
    });
  });

  it('已存在同名 server 时原样保留，不覆盖用户配置', () => {
    const config: McpConfigFile = {
      version: 1,
      servers: [
        {
          id: BROWSER_SERVER_ID,
          transport: 'stdio',
          command: 'custom-node',
          args: ['custom.js'],
          enabled: false,
          timeoutMs: 1234,
          autoApprove: true,
        },
      ],
    };
    const result = ensureBrowserServer(config, {
      command: 'node',
      args: ['ignored.js'],
      env: {},
      entryPath: 'ignored.js',
    });

    expect(result.changed).toBe(false);
    expect(result.reason).toBe('present');
    expect(findServer(result.config, BROWSER_SERVER_ID)?.command).toBe('custom-node');
    expect(findServer(result.config, BROWSER_SERVER_ID)?.enabled).toBe(false);
  });

  it('launch 为 null 时不写配置', () => {
    const config = defaultMcpConfig();
    const result = ensureBrowserServer(config, null);
    expect(result.changed).toBe(false);
    expect(result.reason).toBe('no-launch');
    expect(result.config.servers).toEqual([]);
  });

  it('已有条目但入口绝对路径失效时自愈为当前 launch', () => {
    const dir = makeTempDir();
    const missing = join(dir, 'missing-host.js');
    const config: McpConfigFile = {
      version: 1,
      servers: [
        {
          id: BROWSER_SERVER_ID,
          transport: 'stdio',
          command: 'old-node',
          args: [missing],
          enabled: false,
          timeoutMs: 1234,
          autoApprove: true,
        },
      ],
    };
    const result = ensureBrowserServer(config, {
      command: 'node',
      args: ['C:/new/browser-host/main.mjs'],
      env: {},
      entryPath: 'C:/new/browser-host/main.mjs',
    });

    expect(result.changed).toBe(true);
    expect(result.reason).toBe('updated');
    const server = findServer(result.config, BROWSER_SERVER_ID);
    expect(server?.command).toBe('node');
    expect(server?.args).toEqual(['C:/new/browser-host/main.mjs']);
  });

  it('已有条目且入口文件仍存在时保持原样', () => {
    const dir = makeTempDir();
    const entry = join(dir, 'custom-host.js');
    writeEntry(entry);
    const config: McpConfigFile = {
      version: 1,
      servers: [
        {
          id: BROWSER_SERVER_ID,
          transport: 'stdio',
          command: 'custom-node',
          args: [entry],
          enabled: false,
          timeoutMs: 1234,
          autoApprove: true,
        },
      ],
    };
    const result = ensureBrowserServer(config, {
      command: 'node',
      args: ['C:/new/browser-host/main.mjs'],
      env: {},
      entryPath: 'C:/new/browser-host/main.mjs',
    });

    expect(result.changed).toBe(false);
    expect(result.reason).toBe('present');
    expect(findServer(result.config, BROWSER_SERVER_ID)?.command).toBe('custom-node');
  });
});
