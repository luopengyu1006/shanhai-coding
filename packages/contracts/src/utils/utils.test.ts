import { describe, expect, it } from 'vitest';
import { canonicalStringify } from './json.ts';
import { sha256Bytes, sha256Hex } from './sha256.ts';
import { asProviderId, newRunId, newSessionId } from './uuid.ts';

describe('UUIDv7', () => {
  it('produces monotonically increasing ids', () => {
    const a = newRunId();
    const b = newRunId();
    const c = newSessionId();
    expect(a < b).toBe(true);
    expect(a.startsWith('01') || /^[0-9a-f]{8}-/.test(a)).toBe(true);
    expect(typeof c).toBe('string');
  });

  it('asProviderId preserves the runtime value while assigning brand', () => {
    const id = asProviderId('p_test');
    expect(id as unknown as string).toBe('p_test');
  });
});

describe('canonicalStringify', () => {
  it('sorts keys deterministically', () => {
    const a = { b: 2, a: 1, c: { y: 2, x: 1 } };
    const b = { c: { x: 1, y: 2 }, a: 1, b: 2 };
    expect(canonicalStringify(a)).toBe(canonicalStringify(b));
  });

  it('preserves array order', () => {
    expect(canonicalStringify([3, 1, 2])).toBe('[3,1,2]');
  });
});

describe('sha256', () => {
  it('matches known vector (empty string)', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('matches known vector ("abc")', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('bytes returns 32 bytes', () => {
    expect(sha256Bytes('hello').length).toBe(32);
  });
});
