import { describe, expect, it } from 'vitest';
import { computeChannelMetrics, DEFAULT_RRF_K, reciprocalRankFusion } from './rrf.ts';

interface Doc {
  id: string;
  title: string;
}

describe('RRF (M2-13)', () => {
  it('merges two channels by reciprocal rank', () => {
    const lex = [{ id: 'a' }, { id: 'b' }, { id: 'c' }] as Doc[];
    const syn = [{ id: 'b' }, { id: 'd' }, { id: 'a' }] as Doc[];
    const fused = reciprocalRankFusion<Doc>({
      channels: [
        { name: 'lexical', items: lex },
        { name: 'syntax', items: syn },
      ],
    });
    const ids = fused.map((f) => f.item.id);
    expect(ids.slice(0, 4).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(fused[0]?.channels.sort()).toEqual(['lexical', 'syntax']);
  });

  it('honors k parameter', () => {
    const lex = [{ id: 'a' }, { id: 'b' }] as Doc[];
    const syn = [{ id: 'a' }] as Doc[];
    const fused60 = reciprocalRankFusion<Doc>({
      channels: [
        { name: 'l', items: lex },
        { name: 's', items: syn },
      ],
      k: 60,
    });
    const fused10 = reciprocalRankFusion<Doc>({
      channels: [
        { name: 'l', items: lex },
        { name: 's', items: syn },
      ],
      k: 10,
    });
    const fused60Top = fused60[0]?.score ?? 0;
    const fused10Top = fused10[0]?.score ?? 0;
    expect(fused60Top).toBeGreaterThan(fused10Top);
  });

  it('applies per-channel weights', () => {
    const lex = [{ id: 'a' }] as Doc[];
    const syn = [{ id: 'b' }] as Doc[];
    const fused = reciprocalRankFusion<Doc>({
      channels: [
        { name: 'l', items: lex },
        { name: 's', items: syn },
      ],
      weights: { l: 5, s: 1 },
    });
    expect(fused[0]?.item.id).toBe('a');
  });

  it('returns topK items', () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: `d${i}` }) as Doc);
    const fused = reciprocalRankFusion<Doc>({ channels: [{ name: 'l', items: items }], topK: 5 });
    expect(fused.length).toBe(5);
  });

  it('empty channels returns empty list', () => {
    expect(reciprocalRankFusion<Doc>({ channels: [] })).toEqual([]);
  });

  it('records each channel per item', () => {
    const a = [{ id: 'a' }] as Doc[];
    const fused = reciprocalRankFusion<Doc>({
      channels: [
        { name: 'x', items: a },
        { name: 'y', items: a },
      ],
    });
    expect(fused[0]?.channels).toEqual(['x', 'y']);
  });

  it('computeChannelMetrics returns counts per channel', () => {
    const lex = [{ id: 'a' }, { id: 'b' }, { id: 'c' }] as Doc[];
    const syn = [{ id: 'a' }, { id: 'd' }] as Doc[];
    const fused = reciprocalRankFusion<Doc>({
      channels: [
        { name: 'lexical', items: lex },
        { name: 'syntax', items: syn },
      ],
      topK: 3,
    });
    const metrics = computeChannelMetrics({
      channels: [
        { name: 'lexical', items: lex },
        { name: 'syntax', items: syn },
      ],
      fused,
    });
    const lexMetric = metrics.find((m) => m.channel === 'lexical');
    const synMetric = metrics.find((m) => m.channel === 'syntax');
    expect(lexMetric?.totalRanked).toBe(3);
    expect(synMetric?.totalRanked).toBe(2);
    expect(lexMetric?.inTopK).toBeGreaterThan(0);
  });

  it('default RRF k is 60', () => {
    expect(DEFAULT_RRF_K).toBe(60);
  });

  it('fuses with different weights across channels', () => {
    const itemsA = [{ id: 'a' }] as Doc[];
    const itemsB = [{ id: 'b' }] as Doc[];
    const f = reciprocalRankFusion<Doc>({
      channels: [
        { name: 'l', items: itemsA },
        { name: 's', items: itemsB },
      ],
      weights: { l: 0, s: 10 },
    });
    expect(f[0]?.item.id).toBe('b');
  });

  it('ranks for items in single channel are recorded', () => {
    const items = [{ id: 'x' }, { id: 'y' }] as Doc[];
    const fused = reciprocalRankFusion<Doc>({ channels: [{ name: 'l', items: items }] });
    expect(fused[0]?.ranks['l']).toBe(1);
    expect(fused[1]?.ranks['l']).toBe(2);
  });
});
