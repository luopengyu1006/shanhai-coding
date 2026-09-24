import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createInMemorySecretStore,
  createLocalSecretStore,
  detectSecrets,
  mask,
  redact,
} from './secret-store.ts';

describe('redact', () => {
  it('redacts OpenAI-style keys', () => {
    expect(redact('hello sk-abcdefghijklmnopqrstuvwxyz world')).toContain('<REDACTED:OPENAI_KEY>');
  });

  it('redacts GitHub PATs', () => {
    expect(redact('token: ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toContain(
      '<REDACTED:GITHUB_TOKEN>',
    );
  });

  it('redacts AWS access keys', () => {
    expect(redact('AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE')).toContain('<REDACTED:AWS_ACCESS_KEY>');
  });

  it('redacts JWTs', () => {
    expect(redact('Bearer eyJabc1234567890.eyJabc1234567890.eyJabc1234567890abc')).toContain(
      '<REDACTED:JWT>',
    );
  });

  it('redacts private keys', () => {
    const block = `-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEAtn
-----END RSA PRIVATE KEY-----`;
    expect(redact(block)).toContain('<REDACTED:PRIVATE_KEY>');
  });

  it('redacts generic key=value', () => {
    expect(redact('api_key: abcdef123456')).toContain('<REDACTED:GENERIC_SECRET>');
  });

  it('detectSecrets returns structured hits', () => {
    const hits = detectSecrets('sk-abcdefghijklmnopqrstuvwxyz');
    expect(hits.some((h) => h.name === 'openai')).toBe(true);
  });

  it('mask produces 4-asterisk-4 for long strings', () => {
    expect(mask('sk-abcdefghijklmnop')).toBe('sk-a****mnop');
  });
});

describe('SecretStore', () => {
  it('round-trips in-memory entries', async () => {
    const s = createInMemorySecretStore();
    await s.set('k', 'plain-text', 'global');
    const v = await s.get('k', 'global');
    expect(v).toBe('plain-text');
    await s.delete('k', 'global');
    expect(await s.get('k', 'global')).toBeNull();
  });

  it('round-trips local file entries with AES-256-GCM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shanhai-sec-'));
    try {
      const file = join(dir, 'secrets.enc');
      const s = createLocalSecretStore(file, 'pw');
      await s.set('a', 'alpha', 'project');
      await s.set('b', 'beta', 'global');
      expect(await s.get('a', 'project')).toBe('alpha');
      expect(await s.get('b', 'global')).toBe('beta');
      const list = s.list();
      expect(list.length).toBe(2);
      expect(list.find((m) => m.key === 'a')?.masked).toContain('****');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('list never returns the cleartext value', async () => {
    const s = createInMemorySecretStore();
    await s.set('api', 'sk-secret-abc', 'project');
    const list = s.list();
    expect(list[0]?.masked).not.toBe('sk-secret-abc');
    expect(list[0]?.masked).toContain('****');
  });
});
