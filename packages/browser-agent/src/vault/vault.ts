import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CdpClient } from '../cdp/client.ts';
import type { TargetSpec } from '../cdp/page.ts';
import { BrowserPage } from '../cdp/page.ts';
import type { BrowserAgentConfig } from '../config.ts';
import type { SecretFillPort } from '../planning/ports.ts';
import { normalizeSecretRef } from '../planning/program.ts';
import { UrlPolicy } from '../security/url-policy.ts';
import { BrowserAgentError } from '../util/errors.ts';
import type { Logger } from '../util/logger.ts';
import { Redactor } from '../util/redact.ts';
import { createPlatformSecretStore, MemorySecretStore, type SecretStore } from './store.ts';

interface VaultIndexEntry {
  origin: string;
  name: string;
  createdAt: string;
}

interface VaultIndex {
  version: 1;
  entries: VaultIndexEntry[];
}

export interface VaultOptions {
  config: BrowserAgentConfig;
  wsUrl: string;
  logger: Logger;
  redactor: Redactor;
  store?: SecretStore;
}

export interface VaultListEntry {
  origin: string;
  name: string;
  createdAt: string;
}

/**
 * 凭证 Vault：
 *  - 保存到 OS keychain / DPAPI；
 *  - 明文只存在于进程内存与独立 CDP 会话；
 *  - 注册只接受 env/file 来源，MCP 工具不接受裸明文参数；
 *  - fillSecret 从页面读取 origin 后才解析凭证，防止被导向错误站点。
 */
export class Vault implements SecretFillPort {
  private readonly config: BrowserAgentConfig;
  private wsUrl: string;
  private readonly logger: Logger;
  private readonly redactor: Redactor;
  private readonly store: SecretStore;
  private readonly dir: string;
  private index: VaultIndex | null = null;

  constructor(options: VaultOptions) {
    this.config = options.config;
    this.wsUrl = options.wsUrl;
    this.logger = options.logger.child('vault');
    this.redactor = options.redactor;
    this.store =
      options.store ??
      createPlatformSecretStore(
        options.config.vault.dir,
        options.config.vault.serviceName,
        options.logger,
        { allowPlaintextFallback: options.config.vault.allowPlaintextFallback },
      );
    this.dir = options.config.vault.dir;
  }

  get backendKind(): string {
    return this.store.kind;
  }

  /** 浏览器启动/重连后更新独立 CDP 连接地址。 */
  setEndpoint(wsUrl: string): void {
    this.wsUrl = wsUrl;
  }

  async register(input: { origin: string; name: string; value: string }): Promise<VaultListEntry> {
    const origin = normalizeOrigin(input.origin);
    const name = validateName(input.name);
    if (input.value.length === 0) {
      throw new BrowserAgentError('VAULT_FAILED', '凭证值不能为空');
    }
    if (input.value.length < 4) {
      this.logger.warn('凭证长度 < 4，无法可靠脱敏', { origin, name });
    }

    await this.store.set(storeKey(origin, name), input.value);
    this.redactor.add(input.value);
    const index = await this.loadIndex();
    const existing = index.entries.find((entry) => entry.origin === origin && entry.name === name);
    const createdAt = existing?.createdAt ?? new Date().toISOString();
    if (existing === undefined) {
      index.entries.push({ origin, name, createdAt });
    }
    await this.saveIndex(index);
    return { origin, name, createdAt };
  }

  async registerFromEnv(input: {
    origin: string;
    name: string;
    envVar: string;
    env?: NodeJS.ProcessEnv;
  }): Promise<VaultListEntry> {
    const env = input.env ?? process.env;
    const value = env[input.envVar];
    if (value === undefined || value.length === 0) {
      throw new BrowserAgentError(
        'VAULT_FAILED',
        `环境变量 ${input.envVar} 不存在或为空。请在启动 Browser Host 的环境里设置该变量后重启，或用 ${input.envVar}=... 启动一次再重试；MCP 工具不接受裸明文参数。`,
      );
    }
    return this.register({ origin: input.origin, name: input.name, value });
  }

  async list(): Promise<VaultListEntry[]> {
    const index = await this.loadIndex();
    return [...index.entries].sort(
      (a, b) => a.origin.localeCompare(b.origin) || a.name.localeCompare(b.name),
    );
  }

  async delete(origin: string, name: string): Promise<void> {
    const normalizedOrigin = normalizeOrigin(origin);
    const normalizedName = validateName(name);
    await this.store.delete(storeKey(normalizedOrigin, normalizedName));
    const index = await this.loadIndex();
    index.entries = index.entries.filter(
      (entry) => !(entry.origin === normalizedOrigin && entry.name === normalizedName),
    );
    await this.saveIndex(index);
  }

  async has(origin: string, name: string): Promise<boolean> {
    const index = await this.loadIndex();
    return index.entries.some(
      (entry) => entry.origin === normalizeOrigin(origin) && entry.name === validateName(name),
    );
  }

  async fillSecret(
    page: BrowserPage,
    target: TargetSpec,
    secretRef: string,
    expectedOrigin: string,
  ): Promise<void> {
    const name = normalizeSecretRef(secretRef);
    if (this.wsUrl.length === 0) {
      throw new BrowserAgentError('VAULT_FAILED', '浏览器尚未启动，无法建立 Vault 独立 CDP 连接');
    }
    if (target.role === undefined || target.name === undefined) {
      throw new BrowserAgentError(
        'VAULT_FAILED',
        '凭证填充需要稳定的 role+name 定位（ref 只在主会话内有效）',
      );
    }

    const client = new CdpClient(this.logger);
    try {
      await client.connect(this.wsUrl, this.config.execution.actionTimeoutMs);
      const attach = await client.send<{ sessionId?: string }>('Target.attachToTarget', {
        targetId: page.targetId,
        flatten: true,
      });
      if (attach.sessionId === undefined) {
        throw new BrowserAgentError('VAULT_FAILED', 'Vault 独立会话 attach 失败');
      }
      const vaultPage = new BrowserPage({
        client,
        sessionId: attach.sessionId,
        targetId: page.targetId,
        config: this.config,
        logger: this.logger,
        urlPolicy: new UrlPolicy(this.config.security),
      });
      await vaultPage.initialize();
      try {
        const pageOrigin = await vaultPage.evaluate<string>('location.origin');
        const normalizedExpected = normalizeOrigin(expectedOrigin);
        if (pageOrigin !== normalizedExpected) {
          throw new BrowserAgentError(
            'VAULT_ORIGIN_MISMATCH',
            `页面 origin=${pageOrigin} 与预期 ${normalizedExpected} 不一致，拒绝注入凭证`,
          );
        }

        const secret = await this.resolve(normalizedExpected, name);
        try {
          // 先探针建立 vault 会话自己的 ref 表；ref 不能跨会话复用。
          await vaultPage.probe();
          await vaultPage.type({ role: target.role, name: target.name }, secret, {
            clear: true,
          });
        } finally {
          // 不保留引用；JS 字符串无法可靠擦除，但至少不进入 trace/返回结构。
          void secret;
        }
      } finally {
        await vaultPage.dispose();
      }
    } catch (error) {
      if (error instanceof BrowserAgentError) throw error;
      throw new BrowserAgentError('VAULT_FAILED', `凭证注入失败：${(error as Error).message}`, {
        cause: error,
      });
    } finally {
      await client.close();
    }
  }

  private async resolve(origin: string, name: string): Promise<string> {
    const value = await this.store.get(storeKey(origin, name));
    if (value === null) {
      throw new BrowserAgentError('VAULT_KEY_NOT_FOUND', `Vault 中没有 ${origin} 的凭证 ${name}`);
    }
    this.redactor.add(value);
    return value;
  }

  private async loadIndex(): Promise<VaultIndex> {
    if (this.index !== null) return this.index;
    const path = join(this.dir, 'index.json');
    if (!existsSync(path)) {
      this.index = { version: 1, entries: [] };
      return this.index;
    }
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<VaultIndex>;
      const entries = Array.isArray(parsed.entries)
        ? parsed.entries.filter(
            (entry): entry is VaultIndexEntry =>
              entry !== null &&
              typeof entry === 'object' &&
              typeof (entry as VaultIndexEntry).origin === 'string' &&
              typeof (entry as VaultIndexEntry).name === 'string',
          )
        : [];
      this.index = { version: 1, entries };
    } catch (error) {
      this.logger.warn('Vault 索引损坏，已重建', { error: (error as Error).message });
      this.index = { version: 1, entries: [] };
    }
    return this.index;
  }

  private async saveIndex(index: VaultIndex): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, 'index.json');
    const tmp = `${path}.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify(index, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, path);
    this.index = index;
  }
}

function storeKey(origin: string, name: string): string {
  return `${origin}::${name}`;
}

function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  try {
    return new URL(trimmed).origin;
  } catch {
    throw new BrowserAgentError('VAULT_FAILED', `非法 origin：${origin}`);
  }
}

function validateName(name: string): string {
  const trimmed = name.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u.test(trimmed)) {
    throw new BrowserAgentError(
      'VAULT_FAILED',
      '凭证名只能是字母/数字/下划线/点/短横线，且以字母或下划线开头',
    );
  }
  return trimmed;
}

/** 测试用：不落盘的 Vault。 */
export function createMemoryVault(options: {
  config: BrowserAgentConfig;
  logger: Logger;
  redactor?: Redactor;
}): Vault {
  const redactor = options.redactor ?? new Redactor();
  return new Vault({
    config: options.config,
    wsUrl: 'ws://127.0.0.1:0/devtools/browser/test',
    logger: options.logger,
    redactor,
    store: new MemorySecretStore(),
  });
}
