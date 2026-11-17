import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserAgentError } from '../util/errors.ts';
import { sha256 } from '../util/hash.ts';
import type { Logger } from '../util/logger.ts';

export interface SecretStore {
  readonly kind: string;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(): Promise<string[]>;
}

const FILE_MODE = 0o600;

/** 测试/内存实现；不要把生产凭证放这里。 */
export class MemorySecretStore implements SecretStore {
  readonly kind = 'memory';
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  async list(): Promise<string[]> {
    return [...this.values.keys()];
  }
}

/**
 * Windows DPAPI 文件后端（无需原生依赖）：
 *  - 明文只经 stdin 交给 PowerShell；
 *  - 磁盘上仅保存 CurrentUser 作用域加密后的 base64；
 *  - 命令行不出现明文。
 */
export class DpapiSecretStore implements SecretStore {
  readonly kind = 'windows-dpapi';
  private readonly dir: string;
  private readonly logger: Logger;

  constructor(dir: string, logger: Logger) {
    this.dir = join(dir, 'secrets');
    this.logger = logger.child('dpapi');
  }

  async get(key: string): Promise<string | null> {
    const payload = await this.readEntry(key);
    if (payload === null) return null;
    const plaintext = await runPowerShell(
      [
        '$b64=[Console]::In.ReadToEnd()',
        '$bytes=[Convert]::FromBase64String($b64)',
        '$plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
      ].join('; '),
      payload,
    );
    return plaintext;
  }

  async set(key: string, value: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const ciphertext = await runPowerShell(
      [
        '$plain=[Console]::In.ReadToEnd()',
        '$bytes=[Text.Encoding]::UTF8.GetBytes($plain)',
        '$protected=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Convert]::ToBase64String($protected)',
      ].join('; '),
      value,
    );
    const path = this.pathFor(key);
    const tmp = `${path}.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify({ key, ciphertext }, null, 2), {
      encoding: 'utf8',
      mode: FILE_MODE,
    });
    await rename(tmp, path);
    this.logger.debug('secret stored via DPAPI', { key });
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  async list(): Promise<string[]> {
    if (!existsSync(this.dir)) return [];
    const entries = await readdir(this.dir);
    const keys: string[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json') || entry.includes('.tmp.')) continue;
      try {
        const parsed = JSON.parse(await readFile(join(this.dir, entry), 'utf8')) as {
          key?: unknown;
        };
        if (typeof parsed.key === 'string') keys.push(parsed.key);
      } catch {
        // 损坏条目忽略。
      }
    }
    return keys;
  }

  private pathFor(key: string): string {
    return join(this.dir, `${sha256(key).slice(0, 24)}.json`);
  }

  private async readEntry(key: string): Promise<string | null> {
    const path = this.pathFor(key);
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as {
        key?: unknown;
        ciphertext?: unknown;
      };
      if (parsed.key !== key || typeof parsed.ciphertext !== 'string') return null;
      return parsed.ciphertext;
    } catch {
      return null;
    }
  }
}

/** macOS Keychain 后端。注意：security CLI 只支持把密码作为参数传入。 */
export class KeychainSecretStore implements SecretStore {
  readonly kind = 'macos-keychain';
  private readonly serviceName: string;
  private readonly logger: Logger;

  constructor(serviceName: string, logger: Logger) {
    this.serviceName = serviceName;
    this.logger = logger.child('keychain');
  }

  async get(key: string): Promise<string | null> {
    try {
      const output = await runCommand('security', [
        'find-generic-password',
        '-s',
        this.serviceName,
        '-a',
        key,
        '-w',
      ]);
      return output.replace(/\n$/u, '');
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await runCommand('security', [
      'add-generic-password',
      '-U',
      '-s',
      this.serviceName,
      '-a',
      key,
      '-w',
      value,
    ]);
    this.logger.debug('secret stored in keychain', { key });
  }

  async delete(key: string): Promise<void> {
    await runCommand('security', [
      'delete-generic-password',
      '-s',
      this.serviceName,
      '-a',
      key,
    ]).catch(() => undefined);
  }

  async list(): Promise<string[]> {
    // security CLI 不支持按 service 列出 account；由 Vault 的索引文件负责。
    return [];
  }
}

/** Linux Secret Service（secret-tool）后端；密钥经 stdin 传入。 */
export class SecretToolStore implements SecretStore {
  readonly kind = 'linux-secret-tool';
  private readonly serviceName: string;
  private readonly logger: Logger;

  constructor(serviceName: string, logger: Logger) {
    this.serviceName = serviceName;
    this.logger = logger.child('secret-tool');
  }

  async get(key: string): Promise<string | null> {
    try {
      const output = await runCommand(
        'secret-tool',
        ['lookup', 'service', this.serviceName, 'account', key],
        '',
      );
      return output.replace(/\n$/u, '');
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await runCommand(
      'secret-tool',
      ['store', '--label', `CodeL Browser ${key}`, 'service', this.serviceName, 'account', key],
      value,
    );
    this.logger.debug('secret stored in secret service', { key });
  }

  async delete(key: string): Promise<void> {
    await runCommand(
      'secret-tool',
      ['clear', 'service', this.serviceName, 'account', key],
      '',
    ).catch(() => undefined);
  }

  async list(): Promise<string[]> {
    return [];
  }
}

/** 最后兜底：0600 明文文件。必须显式告警。 */
export class FileSecretStore implements SecretStore {
  readonly kind = 'file-plaintext';
  private readonly dir: string;
  private readonly logger: Logger;

  constructor(dir: string, logger: Logger) {
    this.dir = join(dir, 'secrets-plain');
    this.logger = logger.child('file-vault');
  }

  async get(key: string): Promise<string | null> {
    const path = this.pathFor(key);
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as { value?: unknown };
      return typeof parsed.value === 'string'
        ? Buffer.from(parsed.value, 'base64').toString('utf8')
        : null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    this.logger.warn('使用明文文件存储凭证（OS keychain 不可用）', { dir: this.dir });
    await writeFile(
      this.pathFor(key),
      JSON.stringify({ key, value: Buffer.from(value, 'utf8').toString('base64') }, null, 2),
      { encoding: 'utf8', mode: FILE_MODE },
    );
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  async list(): Promise<string[]> {
    if (!existsSync(this.dir)) return [];
    const entries = await readdir(this.dir);
    const keys: string[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(await readFile(join(this.dir, entry), 'utf8')) as {
          key?: unknown;
        };
        if (typeof parsed.key === 'string') keys.push(parsed.key);
      } catch {
        // ignore
      }
    }
    return keys;
  }

  private pathFor(key: string): string {
    return join(this.dir, `${sha256(key).slice(0, 24)}.json`);
  }
}

export interface SecretStoreFactoryOptions {
  /** 测试可注入；默认 process.platform。 */
  platform?: NodeJS.Platform;
  /** Linux 无 secret-tool 时是否允许 0600 明文兜底；默认 false（拒绝写入）。 */
  allowPlaintextFallback?: boolean;
  /** 测试可注入；默认 process.env。 */
  env?: NodeJS.ProcessEnv;
}

/**
 * 无可用 OS 凭证后端时的拒绝型存储：list/get 返回空（读旧数据不报错），
 * 任何写入都显式失败并给出可操作指引，绝不静默降级到明文。
 */
export class DeniedSecretStore implements SecretStore {
  readonly kind = 'unavailable';
  private readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }

  async get(_key: string): Promise<string | null> {
    return null;
  }

  async set(_key: string, _value: string): Promise<void> {
    throw new BrowserAgentError(
      'VAULT_FAILED',
      `没有可用的 OS 凭证后端，已拒绝写入凭证。${this.reason}`,
    );
  }

  async delete(_key: string): Promise<void> {
    // no-op：无后端可删。
  }

  async list(): Promise<string[]> {
    return [];
  }
}

export function createPlatformSecretStore(
  dir: string,
  serviceName: string,
  logger: Logger,
  options: SecretStoreFactoryOptions = {},
): SecretStore {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return new DpapiSecretStore(dir, logger);
  if (platform === 'darwin') return new KeychainSecretStore(serviceName, logger);

  const env = options.env ?? process.env;
  const hasSecretTool =
    platform === 'linux' &&
    env['PATH']
      ?.split(':')
      .some((part) => part.length > 0 && existsSync(join(part, 'secret-tool'))) === true;
  if (hasSecretTool) return new SecretToolStore(serviceName, logger);

  if (options.allowPlaintextFallback === true) {
    logger.warn('未找到 OS 凭证后端，使用 0600 明文文件存储（已显式开启 allowPlaintextFallback）', {
      platform,
    });
    return new FileSecretStore(dir, logger);
  }
  logger.warn('未找到 OS 凭证后端，Vault 写操作将被拒绝', { platform });
  return new DeniedSecretStore(
    platform === 'linux'
      ? '请安装 libsecret 的 secret-tool，或在配置中设置 vault.allowPlaintextFallback=true（或环境变量 CODEL_BROWSER_VAULT_ALLOW_PLAINTEXT=1）显式接受明文存储风险。'
      : `当前平台 ${platform} 没有受支持的 keychain 后端；可设置 vault.allowPlaintextFallback=true 显式接受明文存储风险。`,
  );
}

async function runPowerShell(script: string, stdin: string): Promise<string> {
  return runCommand(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script.replace(/\n/gu, '; '),
    ],
    stdin,
  );
}

async function runCommand(command: string, args: string[], stdin?: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => reject(error));
    child.once('close', (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(
        new BrowserAgentError(
          'VAULT_FAILED',
          `${command} 退出码 ${code ?? 'null'}：${stderr.slice(0, 500)}`,
        ),
      );
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}
