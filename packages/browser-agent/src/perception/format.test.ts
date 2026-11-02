import { describe, expect, it } from 'vitest';
import { fingerprintOf, semanticSignature, signatureSimilarity } from './fingerprint.ts';
import { formatDiff, formatSnapshot } from './format.ts';
import type { ProbeNode, ProbeResult } from './types.ts';

function node(
  overrides: Partial<ProbeNode> & { id: number; role: string; name: string },
): ProbeNode {
  return {
    id: overrides.id,
    kind: overrides.kind ?? 'interactive',
    role: overrides.role,
    name: overrides.name,
    tag: overrides.tag ?? 'button',
    path: overrides.path ?? `#n${overrides.id}`,
    bbox: overrides.bbox ?? { x: 10, y: 20, width: 100, height: 30 },
    actionable: overrides.actionable ?? true,
    reason: overrides.reason ?? null,
    coveredBy: overrides.coveredBy ?? null,
    viewport: overrides.viewport ?? 'full',
    attrs: overrides.attrs ?? {},
  };
}

function probe(nodes: ProbeNode[], url = 'https://app.example.com/login'): ProbeResult {
  return {
    version: 3,
    url,
    origin: 'https://app.example.com',
    title: 'Login',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    frames: [],
    ts: 1,
  };
}

describe('perception formatting', () => {
  it('formats actionable and non-actionable nodes with refs and flags', () => {
    const result = formatSnapshot(
      probe([
        node({
          id: 1,
          kind: 'region',
          role: 'dialog',
          name: 'Session expired',
          tag: 'dialog',
          actionable: false,
          reason: 'container',
        }),
        node({ id: 2, role: 'button', name: 'Renew' }),
        node({
          id: 3,
          role: 'button',
          name: 'Submit',
          actionable: false,
          reason: 'covered',
          coveredBy: 'div.overlay',
        }),
        node({
          id: 4,
          role: 'textbox',
          name: 'Email',
          tag: 'input',
          attrs: { hasValue: true, valueLength: 3, disabled: true },
        }),
      ]),
    );

    expect(result.text).toContain('dialog "Session expired"');
    expect(result.text).toContain('button "Renew" [e2]');
    expect(result.text).toContain('NOT_ACTIONABLE(covered-by div.overlay)');
    expect(result.text).toContain('value=3chars');
    expect(result.text).toContain('disabled');
    expect(result.refs.get('e2')?.name).toBe('Renew');
  });

  it('produces a compact semantic diff by stable element id', () => {
    const before = probe([
      node({ id: 1, role: 'button', name: 'Show' }),
      node({ id: 2, role: 'textbox', name: 'Email', tag: 'input' }),
    ]);
    const after = probe([
      node({ id: 1, role: 'button', name: 'Show' }),
      node({
        id: 2,
        role: 'textbox',
        name: 'Email',
        tag: 'input',
        attrs: { hasValue: true, valueLength: 5 },
      }),
      node({ id: 3, role: 'button', name: 'Close' }),
    ]);
    const diff = formatDiff(before.nodes, after, {
      settled: true,
      elapsed: 120,
      hitMaxWait: false,
      mutations: 2,
    });
    expect(diff.text).toContain('Δ +1 -0 ~1 =1');
    expect(diff.text).toContain('+ button "Close"');
    expect(diff.text).toContain('~ textbox "Email"');
    expect(diff.removed).toBe(0);
  });

  it('does not treat geometry-only movement as a semantic change', () => {
    const before = probe([node({ id: 1, role: 'button', name: 'Go' })]);
    const after = probe([
      node({ id: 1, role: 'button', name: 'Go', bbox: { x: 50, y: 80, width: 100, height: 30 } }),
    ]);
    const diff = formatDiff(before.nodes, after, null);
    expect(diff.modified).toBe(0);
    expect(diff.text).toContain('(no semantic change)');
  });

  it('computes stable fingerprints and compares signatures', () => {
    const one = probe([
      node({ id: 1, role: 'button', name: 'Login' }),
      node({ id: 2, role: 'textbox', name: 'Email', tag: 'input' }),
    ]);
    const two = probe([
      node({ id: 2, role: 'textbox', name: 'Email', tag: 'input' }),
      node({ id: 1, role: 'button', name: 'Login' }),
    ]);
    expect(fingerprintOf(one)).toBe(fingerprintOf(two));
    expect(semanticSignature(one)).toEqual(semanticSignature(two));
    expect(signatureSimilarity(['a'], ['a', 'b'])).toBe(0.5);
    expect(signatureSimilarity([], [])).toBe(1);
  });

  it('changes fingerprint when actionability or disabled state changes', () => {
    const enabled = probe([node({ id: 1, role: 'button', name: 'Submit' })]);
    const disabled = probe([
      node({
        id: 1,
        role: 'button',
        name: 'Submit',
        actionable: false,
        reason: 'disabled',
        attrs: { disabled: true },
      }),
    ]);
    expect(fingerprintOf(enabled)).not.toBe(fingerprintOf(disabled));
  });
});
