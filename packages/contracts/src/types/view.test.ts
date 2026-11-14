import { describe, expect, it } from 'vitest';
import { normalizeViewEnvelope, VIEW_SPEC_VERSION, viewToFallbackText } from './view.ts';

describe('types/view · normalizeViewEnvelope', () => {
  it('接受裸 ViewSpec 并补齐 envelope', () => {
    const env = normalizeViewEnvelope(
      { kind: 'table', columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] },
      'demo_tool',
    );
    expect(env?.version).toBe(VIEW_SPEC_VERSION);
    expect(env?.tool).toBe('demo_tool');
    expect(env?.view.kind).toBe('table');
  });

  it('接受完整 envelope', () => {
    const env = normalizeViewEnvelope({
      version: 2,
      view: { kind: 'code', language: 'ts', source: 'const x = 1;' },
    });
    expect(env?.version).toBe(2);
    expect(env?.view.kind).toBe('code');
  });

  it('非法输入返回 null（调用方走纯文本兜底）', () => {
    expect(normalizeViewEnvelope(null)).toBeNull();
    expect(normalizeViewEnvelope({ kind: 'table', columns: [], rows: [] })).toBeNull();
    expect(normalizeViewEnvelope({ kind: 'file' })).toBeNull();
    expect(
      normalizeViewEnvelope({ kind: 'chart', items: [{ label: 'a', value: 'x' }] }),
    ).toBeNull();
  });

  it('resource kind 保留 path/title/mime', () => {
    const env = normalizeViewEnvelope({
      kind: 'image',
      path: 'out/a.png',
      title: '图',
      mime: 'image/png',
    });
    expect(env?.view).toEqual({ kind: 'image', path: 'out/a.png', title: '图', mime: 'image/png' });
  });

  it('fallback 文本对主要 kind 都有内容', () => {
    expect(
      viewToFallbackText({
        version: 1,
        view: { kind: 'keyvalue', items: [{ label: 'a', value: '1' }] },
      }),
    ).toBe('a: 1');
    expect(
      viewToFallbackText({ version: 1, view: { kind: 'file', path: 'a.txt', title: 'A' } }),
    ).toBe('A');
  });
});
