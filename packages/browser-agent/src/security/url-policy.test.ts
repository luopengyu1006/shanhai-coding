import { describe, expect, it } from 'vitest';
import { UrlPolicy } from './url-policy.ts';

const permissive = new UrlPolicy({
  allowLocalhost: true,
  allowPrivateIP: true,
  allowFileUrls: false,
});

const strict = new UrlPolicy({
  allowLocalhost: false,
  allowPrivateIP: false,
  allowFileUrls: false,
});

describe('UrlPolicy', () => {
  it('allows public https URLs', () => {
    const result = permissive.check('https://example.com/path');
    expect(result.allowed).toBe(true);
    expect(result.category).toBe('public');
  });

  it('allows localhost and private IP when configured', () => {
    expect(permissive.check('http://localhost:3000').category).toBe('localhost');
    expect(permissive.check('http://127.0.0.1:3000').category).toBe('localhost');
    expect(permissive.check('http://192.168.1.5').category).toBe('private');
    expect(permissive.check('http://10.0.0.2').category).toBe('private');
    expect(permissive.check('http://[::1]:3000').category).toBe('localhost');
  });

  it('blocks localhost/private when configured', () => {
    expect(strict.check('http://localhost:3000').allowed).toBe(false);
    expect(strict.check('http://127.0.0.1:3000').allowed).toBe(false);
    expect(strict.check('http://192.168.1.5').allowed).toBe(false);
  });

  it('hard-blocks cloud metadata endpoints', () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data',
      'http://100.100.100.200/latest/meta-data',
      'http://metadata.google.internal/',
    ]) {
      const result = permissive.check(url);
      expect(result.allowed, url).toBe(false);
      expect(result.category).toBe('metadata');
    }
  });

  it('blocks dangerous schemes and embedded credentials', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'chrome://settings',
      'devtools://devtools/bundled/inspector.html',
      'about:blank',
      'file:///etc/passwd',
    ]) {
      expect(permissive.check(url).allowed, url).toBe(false);
    }
    expect(permissive.check('https://user:pass@example.com').allowed).toBe(false);
  });

  it('allows file URLs only when enabled', () => {
    const filePolicy = new UrlPolicy({
      allowLocalhost: true,
      allowPrivateIP: true,
      allowFileUrls: true,
    });
    expect(filePolicy.check('file:///tmp/page.html').allowed).toBe(true);
  });

  it('assertNavigable throws URL_BLOCKED with category', () => {
    expect(() => strict.assertNavigable('http://localhost:1')).toThrowError(
      expect.objectContaining({ code: 'URL_BLOCKED' }),
    );
  });
});
