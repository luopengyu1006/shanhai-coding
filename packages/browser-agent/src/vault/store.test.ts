import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../util/logger.ts';
import {
  createPlatformSecretStore,
  DeniedSecretStore,
  FileSecretStore,
  MemorySecretStore,
} from './store.ts';

function silentLogger() {
  return createLogger({ level: 'error', sink: () => undefined });
}

describe('vault secret store factory', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codel-vault-store-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps DPAPI on win32 and Keychain on darwin', () => {
    expect(createPlatformSecretStore(dir, 'svc', silentLogger(), { platform: 'win32' }).kind).toBe(
      'windows-dpapi',
    );
    expect(createPlatformSecretStore(dir, 'svc', silentLogger(), { platform: 'darwin' }).kind).toBe(
      'macos-keychain',
    );
  });

  it('denies writes on linux without secret-tool by default', async () => {
    const store = createPlatformSecretStore(dir, 'svc', silentLogger(), {
      platform: 'linux',
      env: { PATH: '' },
    });
    expect(store).toBeInstanceOf(DeniedSecretStore);
    expect(store.kind).toBe('unavailable');
    await expect(store.set('k', 'v')).rejects.toMatchObject({ code: 'VAULT_FAILED' });
    expect(await store.get('k')).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('allows explicit plaintext fallback on linux', async () => {
    const store = createPlatformSecretStore(dir, 'svc', silentLogger(), {
      platform: 'linux',
      env: { PATH: '' },
      allowPlaintextFallback: true,
    });
    expect(store).toBeInstanceOf(FileSecretStore);
    await store.set('k', 'v');
    expect(await store.get('k')).toBe('v');
    expect(await store.list()).toEqual(['k']);
    await store.delete('k');
    expect(await store.get('k')).toBeNull();
  });

  it('MemorySecretStore keeps values in memory only', async () => {
    const store = new MemorySecretStore();
    await store.set('a', '1');
    expect(await store.get('a')).toBe('1');
    await store.delete('a');
    expect(await store.get('a')).toBeNull();
  });
});
