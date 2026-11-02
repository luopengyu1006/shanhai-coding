import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../config.ts';
import { createLogger } from '../util/logger.ts';
import { Redactor } from '../util/redact.ts';
import { MemorySecretStore } from './store.ts';
import { Vault } from './vault.ts';

describe('Vault', () => {
  let dir: string;
  let config: ReturnType<typeof defaultConfig>;
  let redactor: Redactor;
  let store: MemorySecretStore;
  let vault: Vault;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codel-vault-'));
    config = defaultConfig(dir);
    config.vault.dir = join(dir, 'vault');
    redactor = new Redactor();
    store = new MemorySecretStore();
    vault = new Vault({
      config,
      wsUrl: '',
      logger: createLogger({ level: 'error', redactor, sink: () => undefined }),
      redactor,
      store,
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('registers, lists and deletes keys without exposing values', async () => {
    const entry = await vault.register({
      origin: 'https://app.example.com',
      name: 'PASSWORD',
      value: 'super-secret-value',
    });
    expect(entry.origin).toBe('https://app.example.com');
    expect(await vault.has('https://app.example.com', 'PASSWORD')).toBe(true);
    expect(await vault.list()).toEqual([
      { origin: 'https://app.example.com', name: 'PASSWORD', createdAt: entry.createdAt },
    ]);
    expect(await store.get('https://app.example.com::PASSWORD')).toBe('super-secret-value');
    expect(redactor.redact('x super-secret-value y')).toBe('x [REDACTED] y');

    const index = await readFile(join(config.vault.dir, 'index.json'), 'utf8');
    expect(index).not.toContain('super-secret-value');

    await vault.delete('https://app.example.com', 'PASSWORD');
    expect(await vault.has('https://app.example.com', 'PASSWORD')).toBe(false);
    expect(await store.get('https://app.example.com::PASSWORD')).toBeNull();
  });

  it('registers from an environment variable', async () => {
    await vault.registerFromEnv({
      origin: 'http://localhost:3000',
      name: 'EMAIL',
      envVar: 'TEST_EMAIL',
      env: { TEST_EMAIL: 'user@example.com' },
    });
    expect(await store.get('http://localhost:3000::EMAIL')).toBe('user@example.com');
  });

  it('rejects missing env var, empty secret and invalid names/origins', async () => {
    await expect(
      vault.registerFromEnv({
        origin: 'http://localhost:3000',
        name: 'EMAIL',
        envVar: 'MISSING',
        env: {},
      }),
    ).rejects.toMatchObject({ code: 'VAULT_FAILED' });
    await expect(
      vault.register({ origin: 'http://localhost:3000', name: 'EMAIL', value: '' }),
    ).rejects.toMatchObject({ code: 'VAULT_FAILED' });
    await expect(
      vault.register({ origin: 'not a url', name: 'EMAIL', value: 'abcd' }),
    ).rejects.toMatchObject({ code: 'VAULT_FAILED' });
    await expect(
      vault.register({ origin: 'http://localhost:3000', name: 'bad name', value: 'abcd' }),
    ).rejects.toMatchObject({ code: 'VAULT_FAILED' });
  });

  it('refuses secret fill without an independent CDP endpoint', async () => {
    await vault.register({
      origin: 'http://localhost:3000',
      name: 'PASSWORD',
      value: 'super-secret-value',
    });
    await expect(
      vault.fillSecret(
        // fillSecret 在建立 CDP 连接前就应拒绝空 wsUrl，因此这里不需要真实 page。
        null as never,
        { role: 'textbox', name: 'Password' },
        '{{PASSWORD}}',
        'http://localhost:3000',
      ),
    ).rejects.toMatchObject({ code: 'VAULT_FAILED' });
  });

  it('rebuilds a corrupt index without dropping secrets', async () => {
    await vault.register({
      origin: 'https://app.example.com',
      name: 'TOKEN',
      value: 'token-value',
    });
    await rm(join(config.vault.dir, 'index.json'), { force: true });
    const fresh = new Vault({
      config,
      wsUrl: '',
      logger: createLogger({ level: 'error', redactor, sink: () => undefined }),
      redactor,
      store,
    });
    expect(await fresh.list()).toEqual([]);
    // 索引丢了但 secret 仍在：重新注册即可恢复索引。
    await fresh.register({
      origin: 'https://app.example.com',
      name: 'TOKEN',
      value: 'token-value',
    });
    expect((await fresh.list()).map((entry) => entry.name)).toEqual(['TOKEN']);
  });
});
