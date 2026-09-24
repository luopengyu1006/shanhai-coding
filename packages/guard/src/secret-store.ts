import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { IsoTimestamp } from '@shanhai/contracts';

export interface SecretEntry {
  key: string;
  scope: 'global' | 'project';
  ciphertext: string;
  iv: string;
  updatedAt: IsoTimestamp;
}

export interface SecretStoreOptions {
  filePath: string;
  encrypt: (plain: string) => { ciphertext: string; iv: string };
  decrypt: (ciphertext: string, iv: string) => string;
  fallbackWarning?: () => void;
}

export interface SecretMeta {
  key: string;
  scope: 'global' | 'project';
  updatedAt: IsoTimestamp;
  masked: string;
}

const SECRET_PATTERNS: Array<{ name: string; re: RegExp; placeholder: string }> = [
  { name: 'openai', re: /sk-[A-Za-z0-9_-]{20,}/g, placeholder: '<REDACTED:OPENAI_KEY>' },
  {
    name: 'github',
    re: /\b(ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9]{16,}/g,
    placeholder: '<REDACTED:GITHUB_TOKEN>',
  },
  { name: 'slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, placeholder: '<REDACTED:SLACK_TOKEN>' },
  { name: 'aws', re: /\bAKIA[0-9A-Z]{16}\b/g, placeholder: '<REDACTED:AWS_ACCESS_KEY>' },
  {
    name: 'generic',
    re: /(api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*(?!<REDACTED)\S{6,}/gi,
    placeholder: '<REDACTED:GENERIC_SECRET>',
  },
  {
    name: 'private_key',
    re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]+?-----END (RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    placeholder: '<REDACTED:PRIVATE_KEY>',
  },
  {
    name: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    placeholder: '<REDACTED:JWT>',
  },
];

export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { re, placeholder } of SECRET_PATTERNS) {
    out = out.replace(re, placeholder);
  }
  return out;
}

export function detectSecrets(text: string): Array<{ name: string; match: string; index: number }> {
  const hits: Array<{ name: string; match: string; index: number }> = [];
  for (const { name, re } of SECRET_PATTERNS) {
    const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = r.exec(text))) {
      hits.push({ name, match: m[0], index: m.index });
    }
  }
  return hits;
}

export class SecretStore {
  private readonly opts: SecretStoreOptions;
  private readonly cache = new Map<string, string>();
  private memEntries: SecretEntry[] = [];

  constructor(opts: SecretStoreOptions) {
    this.opts = opts;
    if (opts.fallbackWarning) opts.fallbackWarning();
  }

  private get inMemory(): boolean {
    return this.opts.filePath === ':memory:';
  }

  async set(key: string, value: string, scope: 'global' | 'project'): Promise<void> {
    const { ciphertext, iv } = this.opts.encrypt(value);
    const entry: SecretEntry = {
      key,
      scope,
      ciphertext,
      iv,
      updatedAt: new Date().toISOString(),
    };
    const all = this.readAll();
    const idx = all.findIndex((e) => e.key === key && e.scope === scope);
    if (idx >= 0) all[idx] = entry;
    else all.push(entry);
    this.writeAll(all);
    this.cache.set(`${scope}:${key}`, value);
  }

  async get(key: string, scope: 'global' | 'project'): Promise<string | null> {
    const cacheKey = `${scope}:${key}`;
    const cached = this.cache.get(cacheKey);
    if (cached != null) return cached;
    const all = this.readAll();
    const found = all.find((e) => e.key === key && e.scope === scope);
    if (!found) return null;
    try {
      const plain = this.opts.decrypt(found.ciphertext, found.iv);
      this.cache.set(cacheKey, plain);
      return plain;
    } catch {
      return null;
    }
  }

  async delete(key: string, scope: 'global' | 'project'): Promise<void> {
    const all = this.readAll().filter((e) => !(e.key === key && e.scope === scope));
    this.writeAll(all);
    this.cache.delete(`${scope}:${key}`);
  }

  list(): SecretMeta[] {
    const all = this.readAll();
    return all.map((e) => ({
      key: e.key,
      scope: e.scope,
      updatedAt: e.updatedAt,
      masked: mask(e.ciphertext),
    }));
  }

  private readAll(): SecretEntry[] {
    if (this.inMemory) return [...this.memEntries];
    if (!existsSync(this.opts.filePath)) return [];
    try {
      return JSON.parse(readFileSync(this.opts.filePath, 'utf-8')) as SecretEntry[];
    } catch {
      return [];
    }
  }

  private writeAll(entries: SecretEntry[]): void {
    if (this.inMemory) {
      this.memEntries = [...entries];
      return;
    }
    const dir = dirname(this.opts.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.opts.filePath, JSON.stringify(entries, null, 2), { encoding: 'utf-8' });
    try {
      chmodSync(this.opts.filePath, 0o600);
    } catch {
      // 平台不支持 chmod 时忽略
    }
  }
}

export function mask(s: string): string {
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

export function createLocalSecretStore(filePath: string, password: string): SecretStore {
  const salt = 'shanhai-default-salt';
  const key = scryptSync(password, salt, 32);
  return new SecretStore({
    filePath,
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf-8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        ciphertext: Buffer.concat([enc, tag]).toString('base64'),
        iv: iv.toString('base64'),
      };
    },
    decrypt(ciphertext, iv) {
      const buf = Buffer.from(ciphertext, 'base64');
      const tag = buf.subarray(buf.length - 16);
      const enc = buf.subarray(0, buf.length - 16);
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf-8');
    },
  });
}

export function createInMemorySecretStore(): SecretStore {
  return new SecretStore({
    filePath: ':memory:',
    encrypt(plain) {
      return { ciphertext: Buffer.from(plain, 'utf-8').toString('base64'), iv: '' };
    },
    decrypt(ciphertext) {
      return Buffer.from(ciphertext, 'base64').toString('utf-8');
    },
  });
}
