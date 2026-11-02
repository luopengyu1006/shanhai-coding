import { describe, expect, it } from 'vitest';
import { normalizeWhitespace, shortHash, slugify, stableStringify, urlPatternOf } from './hash.ts';
import { Redactor, redactRecord } from './redact.ts';

describe('hash utils', () => {
  it('normalizes numeric/uuid segments into path params', () => {
    expect(urlPatternOf('https://app.example.com/user/123/profile')).toBe('/user/:id/profile');
    expect(urlPatternOf('https://app.example.com/order/550e8400-e29b-41d4-a716-446655440000')).toBe(
      '/order/:uuid',
    );
    expect(urlPatternOf('https://app.example.com/app#/settings/42')).toBe('/app#/settings/:id');
  });

  it('keeps query out of the pattern (query is not state identity)', () => {
    expect(urlPatternOf('https://app.example.com/list?page=2')).toBe('/list');
  });

  it('produces stable strings regardless of key order', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
      stableStringify({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  it('slugifies unicode and whitespace', () => {
    expect(slugify('  登录  Submit! ')).toBe('登录-submit');
    expect(slugify('')).toBe('unnamed');
  });

  it('collapses whitespace and hashes deterministically', () => {
    expect(normalizeWhitespace(' a \n b ')).toBe('a b');
    expect(shortHash('same')).toBe(shortHash('same'));
    expect(shortHash('same')).not.toBe(shortHash('other'));
  });
});

describe('Redactor', () => {
  it('replaces registered secrets longest-first', () => {
    const redactor = new Redactor();
    redactor.add('abcd');
    redactor.add('abcdef');
    expect(redactor.redact('value=abcdef and abcd')).toBe('value=[REDACTED] and [REDACTED]');
  });

  it('does not register short values', () => {
    const redactor = new Redactor();
    redactor.add('abc');
    expect(redactor.redact('abc')).toBe('abc');
  });

  it('redacts nested structures and secret-looking keys', () => {
    const redactor = new Redactor();
    redactor.add('hunter22');
    const result = redactRecord(
      { password: 'plain', nested: { token: 'hunter22' }, keep: 'ok' },
      redactor,
    );
    expect(result).toEqual({
      password: '[REDACTED]',
      nested: { token: '[REDACTED]' },
      keep: 'ok',
    });
  });
});
