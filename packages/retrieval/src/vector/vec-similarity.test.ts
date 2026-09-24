import { describe, expect, it } from 'vitest';
import { cosineSimilarity, l2Distance, l2norm, l2normalizeInPlace } from './vec-similarity.ts';

describe('vec-similarity (M3-01 §5.6.3 L2 归一化基础工具)', () => {
  it('l2norm of [3,4] = 5', () => {
    expect(l2norm([3, 4])).toBeCloseTo(5, 10);
  });

  it('l2norm of zero vector = 0', () => {
    expect(l2norm([0, 0, 0])).toBe(0);
  });

  it('l2normalizeInPlace divides each component by L2 norm', () => {
    const v = [3, 4];
    l2normalizeInPlace(v);
    expect(v[0]).toBeCloseTo(0.6, 10);
    expect(v[1]).toBeCloseTo(0.8, 10);
  });

  it('l2normalizeInPlace of zero vector returns same (no division by zero)', () => {
    const v = [0, 0, 0];
    const r = l2normalizeInPlace(v);
    expect(r).toBe(v);
    expect(v).toEqual([0, 0, 0]);
  });

  it('cosineSimilarity of L2-normalized identical vectors ≈ 1', () => {
    const a = [0.6, 0.8];
    const b = [0.6, 0.8];
    expect(cosineSimilarity(a, b)).toBeCloseTo(1, 10);
  });

  it('cosineSimilarity of orthogonal L2-normalized vectors = 0', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 10);
  });

  it('cosineSimilarity of anti-parallel L2-normalized vectors = -1', () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 10);
  });

  it('l2Distance of [1,0] and [0,1] = sqrt(2)', () => {
    expect(l2Distance([1, 0], [0, 1])).toBeCloseTo(Math.SQRT2, 10);
  });

  it('cosineSimilarity truncates to min length (matches sqlite-vec convention)', () => {
    // §8.4「L2 归一化后点积等价于余弦」——只是输入长度不等时的行为
    const r = cosineSimilarity([1, 0, 0], [1, 0]);
    expect(r).toBeCloseTo(1, 10);
  });
});
