import { describe, expect, it } from 'vitest';
import { fingerprintOf, normalizeNameForFingerprint, semanticSignature } from './fingerprint.ts';
import type { ProbeNode, ProbeResult } from './types.ts';

function button(name: string): ProbeNode {
  return {
    id: 1,
    kind: 'interactive',
    role: 'button',
    name,
    tag: 'button',
    path: '#b1',
    bbox: { x: 0, y: 0, width: 10, height: 10 },
    actionable: true,
    reason: null,
    coveredBy: null,
    viewport: 'full',
    attrs: {},
  };
}

function probeWith(nodeName: string, title = 'App'): ProbeResult {
  return {
    version: 3,
    url: 'https://app.example.com/orders/12345',
    origin: 'https://app.example.com',
    title,
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes: [button(nodeName)],
    frames: [],
    ts: 1,
  };
}

describe('normalizeNameForFingerprint', () => {
  it('replaces uuid / email / datetime / time / hash / numbers with placeholders', () => {
    const normalized = normalizeNameForFingerprint(
      '用户 user.name+tag@example.com 于 2024-01-02T10:23:45Z 创建订单 987654 uuid 3f2a1b4c-8d9e-4f00-8123-456789abcdef hash deadbeefcafe 10:23',
    );
    expect(normalized).not.toContain('user.name+tag@example.com');
    expect(normalized).not.toContain('2024-01-02');
    expect(normalized).not.toContain('987654');
    expect(normalized).not.toContain('3f2a1b4c-8d9e-4f00-8123-456789abcdef');
    expect(normalized).not.toContain('deadbeefcafe');
    expect(normalized).not.toContain('10:23');
    expect(normalized).toContain('<email>');
    expect(normalized).toContain('<date>');
    expect(normalized).toContain('<n>');
    expect(normalized).toContain('<uuid>');
    expect(normalized).toContain('<hash>');
  });

  it('keeps plain text intact', () => {
    expect(normalizeNameForFingerprint('提交订单')).toBe('提交订单');
    expect(normalizeNameForFingerprint('Sign in')).toBe('Sign in');
  });
});

describe('semantic fingerprint normalization', () => {
  it('dynamic numbers in node names do not change the signature', () => {
    const a = semanticSignature(probeWith('未读消息 3'));
    const b = semanticSignature(probeWith('未读消息 128'));
    expect(a).toEqual(b);
  });

  it('dynamic order ids and dates do not change the fingerprint', () => {
    const a = fingerprintOf(probeWith('订单 20240102 创建于 2024-01-02'));
    const b = fingerprintOf(probeWith('订单 20250607 创建于 2025-07-08'));
    expect(a).toBe(b);
  });

  it('dynamic values in title do not change the fingerprint', () => {
    const a = fingerprintOf(probeWith('Go', '2024-01-02 报表'));
    const b = fingerprintOf(probeWith('Go', '2025-12-31 报表'));
    expect(a).toBe(b);
  });

  it('genuine structural differences still change the fingerprint', () => {
    const a = fingerprintOf(probeWith('开始'));
    const b = fingerprintOf(probeWith('停止'));
    expect(a).not.toBe(b);
  });
});
