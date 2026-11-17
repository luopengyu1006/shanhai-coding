// ADR-0090：Browser Host 启动解析与默认 MCP 注册。
//
// 设计要点：
//   1) Browser Host 始终是独立 MCP stdio 子进程，不在 kernel 内新增 BrowserService；
//   2) dev 指向 packages/browser-agent/dist/mcp/main.js；打包态指向 resources/browser-host/main.mjs；
//   3) Electron 运行时用 process.execPath + ELECTRON_RUN_AS_NODE=1，避免依赖用户机器上的全局 Node；
//   4) 已存在 id="browser" 的配置一律保留，用户可通过现有 MCP 管理 UI 启用/禁用。

import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServerConfig } from '@shanhai/contracts';
import { buildServerConfig, findServer, type McpConfigFile, upsertServer } from './mcp-config.ts';

export const BROWSER_SERVER_ID = 'browser';
export const BROWSER_HOST_ENTRY_ENV = 'SHANHAI_BROWSER_HOST_ENTRY';
export const BROWSER_HOST_DEFAULT_TIMEOUT_MS = 60_000;

export interface BrowserHostLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  entryPath: string;
}

export interface BrowserHostLaunchOptions {
  cwd?: string;
  resourcesPath?: string | undefined;
  execPath?: string;
  isElectron?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface EnsureBrowserServerOptions {
  enabled?: boolean;
  timeoutMs?: number;
  autoApprove?: boolean;
}

export interface EnsureBrowserServerResult {
  config: McpConfigFile;
  changed: boolean;
  reason: 'added' | 'present' | 'updated' | 'no-launch';
}

/**
 * 解析 Browser Host 的启动方式。
 *
 * 候选顺序（先命中先用）：
 *   1. SHANHAI_BROWSER_HOST_ENTRY（显式覆盖，测试/企业分发用）
 *   2. <resourcesPath>/browser-host/main.mjs（打包态 esbuild 单文件）
 *   3. <resourcesPath>/browser-agent/mcp/main.js（备用：extraResources 直接拷 dist）
 *   4. <repoRoot>/packages/browser-agent/dist/mcp/main.js（dev / workspace）
 *   5. <cwd>/packages/browser-agent/dist/mcp/main.js（兜底）
 */
export function resolveBrowserHostLaunch(
  options: BrowserHostLaunchOptions = {},
): BrowserHostLaunch | null {
  const env = options.env ?? process.env;
  const entryPath = findBrowserHostEntry(options, env);
  if (entryPath === null) return null;

  const electron = options.isElectron ?? isElectronRuntime();
  const command = options.execPath ?? process.execPath;
  const launchEnv: Record<string, string> = electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  return { command, args: [entryPath], env: launchEnv, entryPath };
}

/** 已存在 browser server 则保留；入口文件失效时自愈；否则按 launch 注入一条默认配置。 */
export function ensureBrowserServer(
  config: McpConfigFile,
  launch: BrowserHostLaunch | null,
  options: EnsureBrowserServerOptions = {},
): EnsureBrowserServerResult {
  const existing = findServer(config, BROWSER_SERVER_ID);
  if (existing !== undefined) {
    // 已有条目：保留用户配置；但入口是绝对路径且文件已不存在时自愈（dev→打包切换常见）。
    if (launch === null || !isStaleBrowserEntry(existing)) {
      return { config, changed: false, reason: 'present' };
    }
    return {
      config: upsertServer(config, createBrowserServer(launch, options)),
      changed: true,
      reason: 'updated',
    };
  }
  if (launch === null) {
    return { config, changed: false, reason: 'no-launch' };
  }
  return {
    config: upsertServer(config, createBrowserServer(launch, options)),
    changed: true,
    reason: 'added',
  };
}

function createBrowserServer(
  launch: BrowserHostLaunch,
  options: EnsureBrowserServerOptions,
): McpServerConfig {
  return buildServerConfig({
    id: BROWSER_SERVER_ID,
    command: launch.command,
    args: launch.args,
    ...(Object.keys(launch.env).length > 0 ? { env: launch.env } : {}),
    enabled: options.enabled ?? true,
    timeoutMs: options.timeoutMs ?? BROWSER_HOST_DEFAULT_TIMEOUT_MS,
    autoApprove: options.autoApprove ?? false,
  });
}

function isStaleBrowserEntry(server: McpServerConfig): boolean {
  const entry = server.args?.[0];
  return typeof entry === 'string' && isAbsolute(entry) && !existsSync(entry);
}

function findBrowserHostEntry(
  options: BrowserHostLaunchOptions,
  env: NodeJS.ProcessEnv,
): string | null {
  const explicit = env[BROWSER_HOST_ENTRY_ENV];
  if (explicit !== undefined && explicit.length > 0 && existsSync(explicit)) return explicit;

  const candidates: string[] = [];
  const resourcesPath = options.resourcesPath;
  if (resourcesPath !== undefined && resourcesPath.length > 0) {
    candidates.push(join(resourcesPath, 'browser-host', 'main.mjs'));
    candidates.push(join(resourcesPath, 'browser-agent', 'mcp', 'main.js'));
  }

  const repoRoot =
    findRepoRoot(dirname(fileURLToPath(import.meta.url))) ??
    findRepoRoot(options.cwd ?? process.cwd());
  if (repoRoot !== null) {
    candidates.push(join(repoRoot, 'packages', 'browser-agent', 'dist', 'mcp', 'main.js'));
  }
  if (options.cwd !== undefined) {
    candidates.push(join(options.cwd, 'packages', 'browser-agent', 'dist', 'mcp', 'main.js'));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findRepoRoot(start: string): string | null {
  let dir = resolve(start);
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(dir, 'packages', 'browser-agent', 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function isElectronRuntime(): boolean {
  return process.versions['electron'] !== undefined;
}
