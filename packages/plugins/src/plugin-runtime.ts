// 插件宿主装配（§9.6 的桌面/运行时侧接线）— SPEC §19 M4 插件体系首个生产挂载点
//
//   职责（最小可用边界）：
//     1) 读 <dataDir>/plugins/config.json（启用名单 = 显式信任，同 mcp.json 的持久化模式）——
//        未创建/未启用任何插件 → 完全零副作用，host/router 感知不到本模块存在
//     2) 目录约定：<dataDir>/plugins/<name>（全局）+ <workspace>/.shanhai/plugins/<name>（项目级）
//     3) PluginLoader 装配（strictTrust:false —— 信任判定收敛到 config.json 的 enabled 名单；
//        UI 化审批后可切换 loader 原生 trust/hash 校验，本层结构不变）
//     4) host 注册的工具 → kernel Tool 适配 → onAfterBoot(rt) 注入 ToolRegistry
//
//   file:// URL 边界：loader 用 `${dir}/${entry}?v=hash` 动态 import，
//   Windows 绝对路径不能直接做 ESM 说明符 —— 因此传给 loader 的 pluginDirs
//   一律先 pathToFileURL()，本实现的 fs 抽象再负责转回物理路径。
//
//   副作用边界：插件工具的权限档位由插件 manifest 声明（如 bili_sync = network），
//   会话内照常走 Guard / PermissionBroker 审批 —— 插件不越过权限闭环。

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PluginServices, Tool, ToolManifest, ToolResult } from '@shanhai/contracts';
import { createPluginHost, type DefaultPluginHost } from './plugin-host.ts';
import {
  createPluginLoader,
  InMemoryTrustStore,
  type PluginFileSystem,
  type PluginLoader,
} from './plugin-loader.ts';

// ToolRegistry 仅做结构化 duck-type（plugins 包不新增对 kernel 的包依赖，§3.2 分层）。

export interface PluginRuntimeConfig {
  /** 显式启用的插件名（= 部署信任）。 */
  enabled: string[];
  /** 各插件配置块（按插件名）。 */
  plugins?: Record<string, Record<string, unknown>>;
}

export type ToolRegistryLike = {
  register(tool: Tool, opts?: { replace?: boolean }): void;
  unregister(name: string): void;
  all(): Tool[];
};

export type PluginRegisteredTool = ToolManifest & {
  origin: 'plugin';
  execute: (input: unknown, ctx: unknown) => Promise<unknown>;
};

const CONFIG_FILE = 'config.json';
const PLUGIN_DIR = 'plugins';

export function loadPluginRuntimeConfig(dataDir: string): PluginRuntimeConfig | null {
  const path = joinPath(joinPath(dataDir, PLUGIN_DIR), CONFIG_FILE);
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw) as PluginRuntimeConfig;
    if (!Array.isArray(parsed.enabled)) return null;
    return { enabled: parsed.enabled, plugins: parsed.plugins ?? {} };
  } catch {
    return null; // 无配置文件 / 损坏 → 未启用任何插件
  }
}

/** dev/部署脚本用途：写入启用配置（不合并 —— 简单覆盖，调用方自己先读）。 */
export function savePluginRuntimeConfig(dataDir: string, cfg: PluginRuntimeConfig): void {
  const dir = joinPath(dataDir, PLUGIN_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(joinPath(dir, CONFIG_FILE), `${JSON.stringify(cfg, null, 2)}\n`, 'utf-8');
}

/**
 * 挂载日志（可观测性）：打包态 Electron 主进程没有控制台，console.warn 不可见 ——
 *   2026-12-06 实例：插件部署缺 package.json(type:module) 导致 ESM 按 CJS 解析、
 *   挂载静默失败，排查了两轮才定位。挂载结果必须落盘。
 */
function appendMountLog(dataDir: string, line: string): void {
  try {
    const dir = joinPath(dataDir, PLUGIN_DIR);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString();
    appendFileSync(joinPath(dir, 'mount.log'), `[${stamp}] ${line}\n`, 'utf-8');
  } catch {
    /* 日志失败不影响挂载 */
  }
}

// ─── loader 用的 fs 抽象（file URL → 物理路径） ────────────────

function createNodePluginFileSystem(): PluginFileSystem {
  const toReal = (p: string): string => {
    try {
      return p.startsWith('file:') ? fileURLToPath(p) : p;
    } catch {
      return p;
    }
  };
  return {
    async exists(p) {
      return existsSync(toReal(p));
    },
    async readFile(p) {
      return readFileSync(toReal(p), 'utf-8');
    },
    async listDir() {
      return []; // mountPlugins 自行扫插件目录（见下）
    },
    async getMtime(p) {
      return existsSync(toReal(p)) ? 0 : -1;
    },
  };
}

// ─── PluginHost 注册工具 → kernel Tool 适配 ───────────────────

function asKernelTool(entry: PluginRegisteredTool): Tool {
  return {
    manifest: { ...entry, origin: 'plugin', enabled: true },
    validate(input: unknown): ToolResult<unknown> {
      // 插件工具的字段校验在 execute 内实现（插件不依赖 JSON Schema 引擎）；
      // 此处形状透传，让 execute 拿到原始入参自行拒绝非法值。
      return { ok: true, value: input };
    },
    async execute(input, ctx) {
      const ret = await entry.execute(input, ctx);
      if (
        ret !== null &&
        typeof ret === 'object' &&
        'ok' in ret &&
        (ret.ok === true || ret.ok === false)
      ) {
        return ret as ToolResult<unknown>;
      }
      return { ok: true, value: ret };
    },
  };
}

// ─── 挂载结果 ──────────────────────────────────────────────────

export interface MountedPluginRuntime {
  readonly host: DefaultPluginHost;
  readonly loader: PluginLoader;
  readonly mountedNames: string[];
  /** 注入工具到 ToolRegistry；返回注入数量。可重复调用（replace 语义）。 */
  attach: (registry: ToolRegistryLike) => number;
  /** 注销已注入工具并 unload 所有插件。 */
  dispose: () => Promise<void>;
}

export interface MountPluginsOptions {
  dataDir: string;
  /** 项目级插件根（workspaceRoot/.shanhai/plugins）；null = 仅全局。 */
  workspaceRoot?: string | null;
  hostVersion?: string;
  config?: PluginRuntimeConfig | null;
  /** 覆盖宿主 services（测试注入用）。 */
  services?: Partial<PluginServices>;
  logger?: PluginServices['logger'];
  /** 测试注入动态 import。 */
  dynamicImport?: (url: string) => Promise<unknown>;
}

/**
 * 挂载本地插件。
 *   无配置 / enabled 为空 / 全部加载失败 → null（调用方零改动兼容）。
 */
export async function mountPlugins(
  opts: MountPluginsOptions,
): Promise<MountedPluginRuntime | null> {
  const config = opts.config ?? loadPluginRuntimeConfig(opts.dataDir);
  if (!config || config.enabled.length === 0) {
    appendMountLog(
      opts.dataDir,
      `no plugins to mount (${config === null ? 'config.json missing or invalid' : 'enabled list empty'})`,
    );
    return null;
  }

  const pluginRoots: string[] = [joinPath(opts.dataDir, PLUGIN_DIR)];
  if (opts.workspaceRoot) {
    pluginRoots.push(joinPath(joinPath(opts.workspaceRoot, '.shanhai'), PLUGIN_DIR));
  }

  // noConsole（biome）白名单仅 error/warn；info/debug 默认静音（主进程不刷 stdout），
  // 桌面端装配时可注入自己的 logger。
  const logger: PluginServices['logger'] = opts.logger ?? {
    info: () => {},
    warn: (m: string) => console.warn('[plugins]', m),
    error: (m: string) => console.error('[plugins]', m),
    debug: () => {},
  };

  const hostConfig: Record<string, unknown> = {
    dataDir: opts.dataDir,
    ...(opts.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
    plugins: config.plugins ?? {},
  };

  const host = createPluginHost({
    hookRegistry: {
      // M1：插件 hooks 未接线到主循环（§9.7 全量接线在后续卡）——吞注册防崩
      register() {},
      list: () => [],
    } as never,
    services: {
      logger,
      metrics: { record() {} },
      config: hostConfig,
      artifacts: {
        async get() {
          return null;
        },
        async put() {
          // 与 kernel artifacts 存储打通在后续卡；M1 fail-fast 而非静默成功
          throw new Error('plugin artifacts service not available in this host version');
        },
      },
      ...(opts.services ?? {}),
    },
    hostVersion: opts.hostVersion ?? '0.1.0',
    config: hostConfig,
  });

  const loader = createPluginLoader({
    pluginDirs: pluginRoots.map((d) => pathToFileURL(d).href),
    fs: createNodePluginFileSystem(),
    trustStore: new InMemoryTrustStore(),
    host,
    hostVersion: opts.hostVersion ?? '0.1.0',
    strictTrust: false, // 信任收敛在 enabled 名单（见文件头注释）
    ...(opts.dynamicImport ? { dynamicImport: opts.dynamicImport } : {}),
  });

  const mountedNames: string[] = [];
  for (const name of config.enabled) {
    if (!/^[a-z0-9-]+$/u.test(name)) {
      logger.warn(`skip plugin with invalid name: ${name}`);
      continue;
    }
    let found = false;
    let lastError = '';
    for (const root of pluginRoots) {
      const dir = joinPath(root, name);
      if (!existsSync(joinPath(dir, 'plugin.json'))) continue;
      found = true;
      const info = await loader.loadFromDir(name, pathToFileURL(dir).href);
      if (info?.state === 'loaded') {
        mountedNames.push(name);
        appendMountLog(opts.dataDir, `plugin ${name}: loaded from ${dir}`);
      } else {
        lastError = info?.errorMessage ?? 'unknown error';
        logger.warn(`plugin ${name} failed to load: ${lastError}`);
        // ESM/CJS 误诊断提示（实测常见：部署目录缺 package.json type:module）
        const esmHint = /Cannot use import statement|Unexpected token|outside a module/u.test(
          lastError,
        )
          ? ' | hint: dist 为 ESM，部署目录需带 package.json {"type":"module"}'
          : '';
        appendMountLog(opts.dataDir, `plugin ${name}: FAILED at ${dir} — ${lastError}${esmHint}`);
      }
      break; // 命中目录即止（全局优先，不 fallback 项目级）
    }
    if (!found) {
      logger.warn(
        `enabled plugin not found on disk: ${name} (looked in ${pluginRoots.map((d) => joinPath(d, name)).join(', ')})`,
      );
      appendMountLog(
        opts.dataDir,
        `plugin ${name}: NOT FOUND on disk (looked in ${pluginRoots.map((d) => joinPath(d, name)).join('; ')})`,
      );
    }
  }

  if (mountedNames.length === 0) {
    appendMountLog(opts.dataDir, 'mount finished: 0 plugins loaded');
    return null;
  }

  const toolEntries = host.tools() as PluginRegisteredTool[];
  const kernelTools = toolEntries.map(asKernelTool);
  let attachedRegistry: ToolRegistryLike | null = null;

  return {
    host,
    loader,
    mountedNames,
    attach(registry: ToolRegistryLike): number {
      for (const tool of kernelTools) {
        registry.register(tool, { replace: true });
      }
      attachedRegistry = registry;
      logger.info(`attached ${kernelTools.length} plugin tools to runtime registry`);
      return kernelTools.length;
    },
    async dispose(): Promise<void> {
      if (attachedRegistry) {
        for (const tool of kernelTools) {
          attachedRegistry.unregister(tool.manifest.name);
        }
        attachedRegistry = null;
      }
      for (const name of mountedNames) {
        await loader.unload(name); // 触发插件 deactivate（清 timer 等）
      }
    },
  };
}

// ─── 小工具 ─────────────────────────────────────────────────────

/** 极简路径拼接（统一 forward slash；仅用于配置/目录判存，非 fs 调用路径）。 */
function joinPath(a: string, b: string): string {
  const sep =
    a === '' || a.endsWith('/') || a.endsWith('\\') || b.startsWith('/') || b.startsWith('\\')
      ? ''
      : '/';
  return `${a}${sep}${b}`.replace(/\\/gu, '/');
}
