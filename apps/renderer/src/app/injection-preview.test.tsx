import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  type InjectedMemoryView,
  InjectionPreview,
  initialInjectionPreviewState,
  injectionPreviewReducer,
} from './injection-preview.tsx';

const SAMPLE: InjectedMemoryView[] = [
  {
    id: 'm1',
    layer: 'longterm',
    kind: 'user_preference',
    content: '以后都用 pnpm',
    injectedText: '以后都用 pnpm',
    tokens: 12,
    truncated: false,
    rank: 1,
  },
  {
    id: 'm2',
    layer: 'project',
    kind: 'code_style',
    content: 'tabs vs spaces 争议',
    injectedText: 'tabs',
    tokens: 4,
    truncated: true,
    rank: 2,
  },
];

describe('InjectionPreview (M3-17)', () => {
  it('renders nothing when visible=false', () => {
    const html = renderToStaticMarkup(
      <InjectionPreview
        visible={false}
        entries={SAMPLE}
        omitted={[]}
        totalTokens={16}
        budgetTokens={100}
        onClose={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('renders entries with rank and truncated badge', () => {
    const html = renderToStaticMarkup(
      <InjectionPreview
        visible
        entries={SAMPLE}
        omitted={[]}
        totalTokens={16}
        budgetTokens={100}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('本次记忆注入');
    expect(html).toContain('以后都用 pnpm');
    expect(html).toContain('tabs');
    expect(html).toContain('截断');
    expect(html).toContain('rank 1');
    expect(html).toContain('rank 2');
  });

  it('shows omitted items in details', () => {
    const html = renderToStaticMarkup(
      <InjectionPreview
        visible
        entries={SAMPLE}
        omitted={[
          { id: 'm3', reason: 'budget' },
          { id: 'm4', reason: 'dedup' },
        ]}
        totalTokens={16}
        budgetTokens={100}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('被省略的条目');
    expect(html).toContain('budget');
    expect(html).toContain('dedup');
    expect(html).toContain('m3');
    expect(html).toContain('m4');
  });

  it('shows "本次未注入任何记忆条目" when entries empty', () => {
    const html = renderToStaticMarkup(
      <InjectionPreview
        visible
        entries={[]}
        omitted={[]}
        totalTokens={0}
        budgetTokens={100}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('本次未注入任何记忆条目');
  });

  it('shows usage ratio bar', () => {
    const html = renderToStaticMarkup(
      <InjectionPreview
        visible
        entries={SAMPLE}
        omitted={[]}
        totalTokens={50}
        budgetTokens={100}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('usage-bar');
    expect(html).toContain('0.50');
  });
});

describe('injectionPreviewReducer (M3-17)', () => {
  it('initial state: visible=false, empty entries', () => {
    const s = initialInjectionPreviewState();
    expect(s.visible).toBe(false);
    expect(s.entries).toEqual([]);
    expect(s.omitted).toEqual([]);
    expect(s.totalTokens).toBe(0);
    expect(s.budgetTokens).toBe(0);
    expect(s.highlightTruncated).toBe(true);
  });

  it('set-entries updates entries + budget', () => {
    const next = injectionPreviewReducer(initialInjectionPreviewState(), {
      type: 'set-entries',
      entries: SAMPLE,
      omitted: [{ id: 'm3', reason: 'budget' }],
      totalTokens: 16,
      budgetTokens: 100,
    });
    expect(next.entries).toHaveLength(2);
    expect(next.omitted).toHaveLength(1);
    expect(next.totalTokens).toBe(16);
    expect(next.budgetTokens).toBe(100);
  });

  it('toggle-truncated-highlight toggles flag', () => {
    const s1 = injectionPreviewReducer(initialInjectionPreviewState(), {
      type: 'toggle-truncated-highlight',
      on: false,
    });
    expect(s1.highlightTruncated).toBe(false);
    const s2 = injectionPreviewReducer(s1, {
      type: 'toggle-truncated-highlight',
      on: true,
    });
    expect(s2.highlightTruncated).toBe(true);
  });

  it('clear resets entries/omitted/totalTokens', () => {
    let s = injectionPreviewReducer(initialInjectionPreviewState(), {
      type: 'set-entries',
      entries: SAMPLE,
      omitted: [{ id: 'x', reason: 'budget' }],
      totalTokens: 16,
      budgetTokens: 100,
    });
    s = injectionPreviewReducer(s, { type: 'clear' });
    expect(s.entries).toEqual([]);
    expect(s.omitted).toEqual([]);
    expect(s.totalTokens).toBe(0);
  });

  it('set-visible toggles visibility', () => {
    let s = initialInjectionPreviewState();
    s = injectionPreviewReducer(s, { type: 'set-visible', visible: true });
    expect(s.visible).toBe(true);
    s = injectionPreviewReducer(s, { type: 'set-visible', visible: false });
    expect(s.visible).toBe(false);
  });
});
