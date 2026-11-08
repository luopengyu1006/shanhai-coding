import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactInput } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactStore, externalizationDecision } from './artifact-store.ts';

describe('ArtifactStore', () => {
  let dir: string;
  let store: ArtifactStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-art-'));
    store = new ArtifactStore({
      baseDir: dir,
      inlineThreshold: 8 * 1024,
      maxBytesPerSession: 1024 * 1024,
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function input(content: string, sessionId = 's1', toolName = 'grep'): ArtifactInput {
    return {
      sessionId,
      runId: 'r1',
      toolCallId: 'tc1' as never,
      toolName,
      content,
      mimeType: 'text/plain',
    };
  }

  it('does not externalize small outputs', async () => {
    const r = await store.put(input('hello'));
    expect(r.externalized).toBe(false);
    expect(r.handle.totalBytes).toBe(5);
  });

  it('externalizes outputs > 8KB', async () => {
    const big = 'x'.repeat(10_000);
    const r = await store.put(input(big));
    expect(r.externalized).toBe(true);
    expect(r.handle.summary).toContain('10');
  });

  it('grep artifact summary/preview aggregates hits instead of raw JSON', async () => {
    const filler = 'x'.repeat(3000);
    const content = JSON.stringify({
      hits: [
        { file: 'src/a.ts', line: 3, column: 1, text: filler },
        { file: 'src/a.ts', line: 9, column: 2, text: `foo ${filler}` },
        { file: 'src/b.ts', line: 1, column: 1, text: `bar ${filler}` },
      ],
      totalHits: 3,
      totalMatches: 12,
      hasMore: true,
      meta: { truncated: true, returnedItems: 3 },
    });
    const r = await store.put(input(content, 's1', 'grep'));
    expect(r.externalized).toBe(true);
    expect(r.handle.summary).toContain('3 hits in 2 files');
    expect(r.handle.summary).toContain('totalMatches=12');
    expect(r.handle.summary).toContain('hasMore=true');
    expect(r.handle.preview).toContain('src/a.ts:3:');
    expect(r.handle.preview).toContain('src/b.ts:1:');
    expect(r.handle.preview).not.toContain('"hits"');
  });

  it('externalizes outputs > 200 lines', async () => {
    const long = Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n');
    const r = await store.put(input(long, 's1', 'read_file'));
    expect(r.externalized).toBe(true);
  });

  it('get returns the original content (or sliced lines)', async () => {
    const content = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const r = await store.put(input(content, 's1', 'read_file'));
    expect(r.externalized).toBe(false);
    const got = await store.get(r.handle.artifactId as unknown as string);
    expect(got.length).toBe(content.length);
    const sliced = await store.get(r.handle.artifactId as unknown as string, {
      offset: 0,
      limit: 3,
    });
    expect(sliced.split('\n').length).toBe(3);
  });

  it('search returns up to maxHits matching lines', async () => {
    const content = Array.from({ length: 50 }, (_, i) => `match-${i}`).join('\n');
    const r = await store.put(input(content, 's1', 'grep'));
    const hits = await store.search(r.handle.artifactId as unknown as string, 'match-', 5);
    expect(hits.length).toBe(5);
    expect(hits.map((h) => h.line)).toEqual([1, 2, 3, 4, 5]);
  });

  it('search reports the 1-based line number of each hit', async () => {
    const content = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].join('\n');
    const r = await store.put(input(content, 's1', 'grep'));
    const hits = await store.search(r.handle.artifactId as unknown as string, 'gamma|epsilon', 10);
    expect(hits).toEqual([
      { line: 3, text: 'gamma' },
      { line: 5, text: 'epsilon' },
    ]);
  });

  it('gc removes oldest files when over budget', async () => {
    const small = new ArtifactStore({
      baseDir: dir,
      inlineThreshold: 8 * 1024,
      maxBytesPerSession: 1000,
    });
    for (let i = 0; i < 5; i += 1) {
      await small.put(input('x'.repeat(500), 's1', 'read_file'));
      await new Promise((r) => setTimeout(r, 2));
    }
    const report = await small.gc(['s1' as never]);
    expect(report.removedFiles).toBeGreaterThan(0);
    expect(report.reclaimedBytes).toBeGreaterThan(0);
  });

  it('summary mentions toolName', async () => {
    const r = await store.put(input('hello world', 's1', 'grep'));
    expect(r.handle.summary).toContain('grep');
  });

  it('preview shows head and tail for long content', async () => {
    const content = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const r = await store.put(input(content, 's1', 'read_file'));
    expect(r.handle.preview).toContain('line 0');
    expect(r.handle.preview).toContain('line 99');
  });

  it('externalizationDecision returns true only for large inputs', () => {
    expect(externalizationDecision(100, 5, 8 * 1024)).toBe(false);
    expect(externalizationDecision(10_000, 5, 8 * 1024)).toBe(true);
    expect(externalizationDecision(100, 250, 8 * 1024)).toBe(true);
  });

  it('writes file under sessionId directory when externalized', async () => {
    const big = 'x'.repeat(10_000);
    const r = await store.put(input(big, 's1', 'grep'));
    expect(r.externalized).toBe(true);
    const path = store.filePath('s1', r.handle.artifactId as unknown as string, 'text/plain');
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf-8').length).toBe(10_000);
  });
});
