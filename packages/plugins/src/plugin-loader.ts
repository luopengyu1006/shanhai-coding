// SPEC §9.6 / §19 M4-05 — 插件加载器
//   §9.6 加载流程：
//     1) 读 plugin.json → zod 校验（这里用结构校验，保留 zod 兼容接口）
//     2) 版本/权限兼容性检查
//     3) 首次加载或 manifest 变更后必须用户显式信任（plugin_trust 表）
//     4) 动态 import() → activate(host)
//     5) 热加载：manifest 变更 → deactivate → 清除 ESM 缓存（?v=hash）→ 重新 activate
//   §9.6 隔离：同进程；异常隔离（activate 抛错 → error 状态，不影响内核）
//
// §3.2 DI：纯运行时 + 文件系统抽象

import { createHash } from 'node:crypto';
import type {
  IsoTimestamp,
  PluginHost,
  PluginInfo,
  PluginManifest,
  PluginState,
  PluginTrustRecord,
  PluginTrustState,
} from '@shanhai/contracts';

// ─── 1. 文件系统抽象 ──────────────────────────────────
export interface PluginFileSystem {
  exists(path: string): Promise<boolean>;
  readFile(path: string): Promise<string>;
  listDir(path: string): Promise<string[]>;
  getMtime(path: string): Promise<number>;
}

// ─── 2. PluginLoader 配置 ────────────────────────────
export interface PluginLoaderOptions {
  // 插件根目录列表（global + project）
  pluginDirs: string[];
  fs: PluginFileSystem;
  // 信任表（持久化存储；测试可注入内存版）
  trustStore: PluginTrustStore;
  host: PluginHost;
  // 动态 import 函数（生产用 globalThis.import，测试可 mock）
  dynamicImport?: (url: string) => Promise<unknown>;
  // 当前 host 版本
  hostVersion?: string;
  // 严格模式：trust != 'trusted' → 拒绝加载
  strictTrust?: boolean;
}

export interface PluginTrustStore {
  get(name: string): PluginTrustRecord | null;
  set(record: PluginTrustRecord): void;
  list(): PluginTrustRecord[];
}

// ─── 3. 内存版 TrustStore（默认）──────────────────────
export class InMemoryTrustStore implements PluginTrustStore {
  private readonly records = new Map<string, PluginTrustRecord>();
  get(name: string): PluginTrustRecord | null {
    return this.records.get(name) ?? null;
  }
  set(record: PluginTrustRecord): void {
    this.records.set(record.name, record);
  }
  list(): PluginTrustRecord[] {
    return [...this.records.values()];
  }
}

// ─── 4. PluginLoader 实现 ────────────────────────────
export class PluginLoader {
  private readonly plugins = new Map<string, PluginInfo>();
  private readonly manifests = new Map<string, PluginManifest>();
  private readonly activated = new Map<string, unknown>();
  private readonly fs: PluginFileSystem;
  private readonly dirs: string[];
  private readonly trustStore: PluginTrustStore;
  private readonly host: PluginHost;
  private readonly dynamicImport: (url: string) => Promise<unknown>;
  private readonly hostVersion: string;
  private readonly strictTrust: boolean;

  constructor(opts: PluginLoaderOptions) {
    this.dirs = opts.pluginDirs;
    this.fs = opts.fs;
    this.trustStore = opts.trustStore;
    this.host = opts.host;
    this.dynamicImport =
      opts.dynamicImport ?? ((url: string) => import(/* @vite-ignore */ url) as Promise<unknown>);
    this.hostVersion = opts.hostVersion ?? '0.0.0';
    this.strictTrust = opts.strictTrust ?? true;
  }

  // ─── 扫描所有插件目录 ──────────────────────────
  async scan(): Promise<PluginInfo[]> {
    for (const dir of this.dirs) {
      if (!(await this.fs.exists(dir))) continue;
      const entries = await this.fs.listDir(dir);
      for (const entry of entries) {
        const path = `${dir}/${entry}`;
        if (!(await this.fs.exists(`${path}/plugin.json`))) continue;
        await this.loadFromDir(entry, path);
      }
    }
    return this.list();
  }

  // ─── 从单目录加载 ─────────────────────────────────
  async loadFromDir(name: string, dir: string): Promise<PluginInfo | null> {
    const manifestPath = `${dir}/plugin.json`;
    try {
      const raw = await this.fs.readFile(manifestPath);
      const manifest = parseManifest(raw);
      const hash = hashManifest(manifest);

      // 1) §9.6 版本兼容性
      if (!checkHostCompatibility(manifest, this.hostVersion)) {
        this.plugins.set(name, {
          name,
          version: manifest.version,
          state: 'disabled',
          trustState: 'untrusted',
          permissions: manifest.permissions,
          errorMessage: `incompatible: requires host >= ${manifest.minHostVersion}`,
        });
        return null;
      }

      // 2) §9.6 信任检查
      const trust = this.trustStore.get(name);
      if (this.strictTrust && trust?.state !== 'trusted') {
        this.plugins.set(name, {
          name,
          version: manifest.version,
          state: 'disabled',
          trustState: trust?.state ?? 'untrusted',
          permissions: manifest.permissions,
          errorMessage: 'plugin not trusted (run with strictTrust=false to skip)',
        });
        this.manifests.set(name, manifest);
        return null;
      }

      // 3) §9.6 信任时校验 manifest hash
      if (trust && trust.manifestHash !== hash) {
        // manifest 变更：需要重新信任
        this.plugins.set(name, {
          name,
          version: manifest.version,
          state: 'disabled',
          trustState: 'untrusted',
          permissions: manifest.permissions,
          errorMessage: 'manifest hash changed; re-trust required',
        });
        this.manifests.set(name, manifest);
        return null;
      }

      // 4) §9.6 动态 import（带版本化查询串用于热加载 ESM 缓存失效）
      this.plugins.set(name, {
        name,
        version: manifest.version,
        state: 'loading',
        trustState: trust?.state ?? 'untrusted',
        permissions: manifest.permissions,
      });
      this.manifests.set(name, manifest);

      const url = `${dir}/${manifest.entry}?v=${hash.slice(0, 8)}`;
      try {
        const mod = await this.dynamicImport(url);
        const plugin = extractDefaultExport(mod);
        if (typeof plugin?.activate !== 'function') {
          throw new Error('plugin missing default export with activate()');
        }
        await plugin.activate(this.host);
        this.activated.set(name, plugin);
        this.plugins.set(name, {
          name,
          version: manifest.version,
          state: 'loaded',
          trustState: trust?.state ?? 'untrusted',
          permissions: manifest.permissions,
        });
      } catch (e) {
        // §9.6 异常隔离
        this.plugins.set(name, {
          name,
          version: manifest.version,
          state: 'error',
          trustState: trust?.state ?? 'untrusted',
          permissions: manifest.permissions,
          errorMessage: (e as Error).message,
        });
      }
      return this.plugins.get(name) ?? null;
    } catch (e) {
      this.plugins.set(name, {
        name,
        version: '0.0.0',
        state: 'error',
        trustState: 'untrusted',
        permissions: [],
        errorMessage: (e as Error).message,
      });
      return null;
    }
  }

  async unload(name: string): Promise<void> {
    const plugin = this.activated.get(name) as { deactivate?: () => Promise<void> } | undefined;
    if (plugin?.deactivate) {
      try {
        await plugin.deactivate();
      } catch {
        // ignore — §9.6 异常隔离
      }
    }
    this.activated.delete(name);
    this.plugins.delete(name);
    this.manifests.delete(name);
  }

  // §9.6 热加载：deactivate → 重新 import（带新 hash）
  async reload(name: string): Promise<PluginInfo | null> {
    const manifest = this.manifests.get(name);
    if (!manifest) return null;
    const dir = this.dirs.find((_d) => this.plugins.has(name));
    if (!dir) return null;
    await this.unload(name);
    return this.loadFromDir(name, dir);
  }

  list(): PluginInfo[] {
    return [...this.plugins.values()];
  }

  get(name: string): PluginInfo | undefined {
    return this.plugins.get(name);
  }

  getManifest(name: string): PluginManifest | undefined {
    return this.manifests.get(name);
  }

  // ─── 信任流程 ─────────────────────────────────────
  trust(name: string, grantedPermissions?: string[]): PluginTrustRecord | null {
    const manifest = this.manifests.get(name);
    if (!manifest) return null;
    const hash = hashManifest(manifest);
    const record: PluginTrustRecord = {
      name,
      state: 'trusted' as PluginTrustState,
      grantedPermissions: (grantedPermissions ?? manifest.permissions) as never,
      grantedAt: new Date().toISOString() as IsoTimestamp,
      manifestHash: hash,
    };
    this.trustStore.set(record);
    return record;
  }

  revoke(name: string): boolean {
    const existing = this.trustStore.get(name);
    if (!existing) return false;
    this.trustStore.set({
      ...existing,
      state: 'revoked' as PluginTrustState,
      revokedAt: new Date().toISOString() as IsoTimestamp,
    });
    return true;
  }

  state(name: string): PluginState | undefined {
    return this.plugins.get(name)?.state;
  }
}

// ─── 5. 工具函数 ─────────────────────────────────────
function parseManifest(raw: string): PluginManifest {
  const json = JSON.parse(raw);
  // 轻量校验（zod 兼容由调用方接入；本卡保留最小集）
  if (typeof json.name !== 'string') throw new Error('manifest.name required');
  if (typeof json.version !== 'string') throw new Error('manifest.version required');
  if (typeof json.entry !== 'string') throw new Error('manifest.entry required');
  if (typeof json.minHostVersion !== 'string') throw new Error('manifest.minHostVersion required');
  if (!Array.isArray(json.permissions)) throw new Error('manifest.permissions must be array');
  if (!Array.isArray(json.capabilities)) throw new Error('manifest.capabilities must be array');
  return json as PluginManifest;
}

function hashManifest(manifest: PluginManifest): string {
  // 规范化后再 hash（避免字段顺序差异）
  const normalized = JSON.stringify({
    name: manifest.name,
    version: manifest.version,
    entry: manifest.entry,
    permissions: [...manifest.permissions].sort(),
    capabilities: [...manifest.capabilities].sort(),
    minHostVersion: manifest.minHostVersion,
  });
  return createHash('sha256').update(normalized).digest('hex');
}

function checkHostCompatibility(manifest: PluginManifest, hostVersion: string): boolean {
  // 简化：semver 直接字符串比较；实际生产应使用 semver 库
  const minV = manifest.minHostVersion.replace(/^[\^~]/, '');
  return hostVersion >= minV;
}

function extractDefaultExport(
  mod: unknown,
): { activate?: (...args: unknown[]) => Promise<void>; deactivate?: () => Promise<void> } | null {
  if (!mod || typeof mod !== 'object') return null;
  const m = mod as { default?: unknown };
  if (m.default && typeof m.default === 'object') {
    return m.default as {
      activate?: (...args: unknown[]) => Promise<void>;
      deactivate?: () => Promise<void>;
    };
  }
  return null;
}

// ─── 6. 工厂 ────────────────────────────────────────
export function createPluginLoader(opts: PluginLoaderOptions): PluginLoader {
  return new PluginLoader(opts);
}
