import {
  VectorDimMismatchError,
  VectorQueryDimMismatchError,
  type VectorRecord,
  type VectorSearchQuery,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { CosineFallbackBackend } from './cosine-backend.ts';
import { l2normalizeInPlace } from './vec-similarity.ts';

function vec(v: number[]): number[] {
  return l2normalizeInPlace([...v]);
}

describe('CosineFallbackBackend (M3-01 §18.3 降级路径)', () => {
  it('constructs with positive dims and rejects 0 / negative', () => {
    expect(() => new CosineFallbackBackend(0)).toThrow(VectorDimMismatchError);
    expect(() => new CosineFallbackBackend(-3)).toThrow(VectorDimMismatchError);
  });

  it('capabilities reports kind=dims=384 persistent=false supportsMetadataFilter=false', () => {
    const b = new CosineFallbackBackend(384);
    const c = b.capabilities();
    expect(c.kind).toBe('cosine-js');
    expect(c.dims).toBe(384);
    expect(c.persistent).toBe(false);
    expect(c.supportsMetadataFilter).toBe(false);
  });

  it('upsert stores vectors by (projectKey,id) key', async () => {
    const b = new CosineFallbackBackend(3);
    const records: VectorRecord[] = [
      { id: 'a', projectKey: 'p1', vector: vec([1, 0, 0]) },
      { id: 'b', projectKey: 'p1', vector: vec([0, 1, 0]) },
      { id: 'c', projectKey: 'p2', vector: vec([0, 0, 1]) },
    ];
    await b.upsert(records);
    expect(await b.size('p1')).toBe(2);
    expect(await b.size('p2')).toBe(1);
  });

  it('upsert throws when dims mismatch', async () => {
    const b = new CosineFallbackBackend(3);
    await expect(b.upsert([{ id: 'a', projectKey: 'p1', vector: [1, 0] }])).rejects.toBeInstanceOf(
      VectorDimMismatchError,
    );
  });

  it('search ranks by descending cosine similarity', async () => {
    const b = new CosineFallbackBackend(3);
    await b.upsert([
      { id: 'x', projectKey: 'p1', vector: vec([1, 0, 0]) },
      { id: 'y', projectKey: 'p1', vector: vec([0.9, 0.1, 0]) },
      { id: 'z', projectKey: 'p1', vector: vec([0, 1, 0]) },
    ]);
    const q: VectorSearchQuery = { vector: vec([1, 0, 0]), projectKey: 'p1', topK: 3 };
    const hits = await b.search(q);
    expect(hits.map((h) => h.id)).toEqual(['x', 'y', 'z']);
    expect(hits[0]?.score ?? 0).toBeGreaterThan(hits[1]?.score ?? 0);
    expect(hits[1]?.score ?? 0).toBeGreaterThan(hits[2]?.score ?? 0);
  });

  it('search respects topK and minScore', async () => {
    const b = new CosineFallbackBackend(2);
    await b.upsert([
      { id: 'a', projectKey: 'p1', vector: vec([1, 0]) },
      { id: 'b', projectKey: 'p1', vector: vec([0.5, 0.5]) },
      { id: 'c', projectKey: 'p1', vector: vec([0, 1]) },
    ]);
    const hits = await b.search({
      vector: vec([1, 0]),
      projectKey: 'p1',
      topK: 2,
      minScore: 0.5,
    });
    expect(hits.map((h) => h.id)).toEqual(['a', 'b']);
  });

  it('search throws on query dim mismatch', async () => {
    const b = new CosineFallbackBackend(3);
    await expect(b.search({ vector: [1, 0], projectKey: 'p1', topK: 5 })).rejects.toBeInstanceOf(
      VectorQueryDimMismatchError,
    );
  });

  it('search isolates projectKey', async () => {
    const b = new CosineFallbackBackend(2);
    await b.upsert([
      { id: 'a', projectKey: 'p1', vector: vec([1, 0]) },
      { id: 'a', projectKey: 'p2', vector: vec([0, 1]) },
    ]);
    const hits = await b.search({ vector: vec([1, 0]), projectKey: 'p1', topK: 5 });
    expect(hits.map((h) => h.id)).toEqual(['a']);
  });

  it('search returns empty for empty store', async () => {
    const b = new CosineFallbackBackend(3);
    const hits = await b.search({ vector: vec([1, 0, 0]), projectKey: 'p1', topK: 5 });
    expect(hits).toEqual([]);
  });

  it('delete removes by id across projectKeys', async () => {
    const b = new CosineFallbackBackend(2);
    await b.upsert([
      { id: 'a', projectKey: 'p1', vector: vec([1, 0]) },
      { id: 'a', projectKey: 'p2', vector: vec([0, 1]) },
    ]);
    await b.delete(['a']);
    expect(await b.size('p1')).toBe(0);
    expect(await b.size('p2')).toBe(0);
  });

  it('preserves metadata when present', async () => {
    const b = new CosineFallbackBackend(2);
    await b.upsert([
      { id: 'a', projectKey: 'p1', vector: vec([1, 0]), metadata: { file: 'x.ts' } },
    ]);
    const hits = await b.search({ vector: vec([1, 0]), projectKey: 'p1', topK: 1 });
    expect(hits[0]?.metadata).toEqual({ file: 'x.ts' });
  });

  it('close clears in-memory store', async () => {
    const b = new CosineFallbackBackend(2);
    await b.upsert([{ id: 'a', projectKey: 'p1', vector: vec([1, 0]) }]);
    await b.close();
    expect(await b.size('p1')).toBe(0);
  });
});
