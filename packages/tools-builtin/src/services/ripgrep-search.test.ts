import { RgNotFoundError } from '@shanhai/contracts';
import type { RgAdapter, RgAdapterFactory, RgHit, RgSearchOpts } from '@shanhai/retrieval';
import { describe, expect, it } from 'vitest';
import { createRipgrepSearchService, InMemoryRipgrepSearchService } from './ripgrep-search.ts';

function fixedHit(file: string, line: number, text: string): RgHit {
  return { file, line, column: 1, text };
}

function asyncIterFromArray<T>(items: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const it of items) yield it;
    },
  };
}

describe('RipgrepSearchAdapter / InMemoryRipgrepSearchService (A-1)', () => {
  describe('InMemoryRipgrepSearchService', () => {
    it('returns hits matching pattern + paths', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'foo bar' },
        { file: '/tmp/b.ts', line: 5, column: 1, text: 'baz qux' },
        { file: '/tmp/c.ts', line: 9, column: 1, text: 'foo again' },
      ]);
      const { hits } = await svc.search({ pattern: 'foo', paths: ['/tmp'] });
      expect(hits.map((h) => h.file)).toEqual(['/tmp/a.ts', '/tmp/c.ts']);
    });

    it('respects case-insensitive flag', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'FOO' },
        { file: '/tmp/b.ts', line: 2, column: 1, text: 'foo' },
      ]);
      const ci = await svc.search({ pattern: 'foo', paths: ['/tmp'], caseInsensitive: true });
      expect(ci.hits.length).toBe(2);
      const cs = await svc.search({ pattern: 'foo', paths: ['/tmp'] });
      expect(cs.hits.length).toBe(1);
    });

    it('respects maxResults cap and reports hasMore + real totals', async () => {
      const svc = new InMemoryRipgrepSearchService(
        Array.from({ length: 10 }, (_, i) => ({
          file: `/tmp/x${i}.ts`,
          line: i + 1,
          column: 1,
          text: 'foo',
        })),
      );
      const r = await svc.search({ pattern: 'foo', paths: ['/tmp'], maxResults: 3 });
      expect(r.hits.length).toBe(3);
      expect(r.hasMore).toBe(true);
      expect(r.stats).toMatchObject({ complete: true, matchedLines: 10, matchedFiles: 10 });
    });

    it('supports offset pagination without consuming maxResults', async () => {
      const svc = new InMemoryRipgrepSearchService(
        Array.from({ length: 5 }, (_, i) => ({
          file: '/tmp/a.ts',
          line: i + 1,
          column: 1,
          text: `foo ${i}`,
        })),
      );
      const page2 = await svc.search({ pattern: 'foo', paths: ['/tmp'], offset: 2, maxResults: 2 });
      expect(page2.hits.map((h) => h.line)).toEqual([3, 4]);
      expect(page2.hasMore).toBe(true);
      const last = await svc.search({ pattern: 'foo', paths: ['/tmp'], offset: 4, maxResults: 2 });
      expect(last.hits.map((h) => h.line)).toEqual([5]);
      expect(last.hasMore).toBe(false);
    });

    it('treats pattern as literal when fixedStrings=true', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'if (a.b) {' },
        { file: '/tmp/b.ts', line: 1, column: 1, text: 'axb' },
      ]);
      const r = await svc.search({ pattern: 'a.b', paths: ['/tmp'], fixedStrings: true });
      expect(r.hits.map((h) => h.file)).toEqual(['/tmp/a.ts']);
    });

    it('ignores hits whose file does not match any path', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/other/a.ts', line: 1, column: 1, text: 'foo' },
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'foo' },
      ]);
      const { hits } = await svc.search({ pattern: 'foo', paths: ['/tmp'] });
      expect(hits.length).toBe(1);
      expect(hits[0]?.file).toBe('/tmp/a.ts');
    });

    it('treats invalid regex as no-match (mirrors RgAdapter behavior)', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'foo' },
      ]);
      const r = await svc.search({ pattern: '[invalid', paths: ['/tmp'] });
      expect(r.hits).toEqual([]);
    });
  });

  describe('createRipgrepSearchService / RipgrepSearchAdapter', () => {
    it('forwards search to RgAdapter.search and folds AsyncIterable to array', async () => {
      const calls: RgSearchOpts[] = [];
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(opts: RgSearchOpts): Promise<AsyncIterable<RgHit>> {
          calls.push(opts);
          return asyncIterFromArray([
            fixedHit('/tmp/a.ts', 1, 'foo'),
            fixedHit('/tmp/b.ts', 7, 'foo bar'),
          ]);
        },
      };
      const svc = createRipgrepSearchService({ adapter });
      const result = await svc.search({
        pattern: 'foo',
        paths: ['/tmp'],
        caseInsensitive: true,
        maxResults: 50,
        glob: ['*.ts'],
        cwd: '/work',
      });
      expect(result.hits).toEqual([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'foo' },
        { file: '/tmp/b.ts', line: 7, column: 1, text: 'foo bar' },
      ]);
      expect(result.hasMore).toBe(false);
      expect(calls.length).toBe(1);
      expect(calls[0]).toMatchObject({
        pattern: 'foo',
        paths: ['/tmp'],
        caseInsensitive: true,
        // 多取 1 条用于判定 hasMore
        maxResults: 51,
        glob: ['*.ts'],
        cwd: '/work',
      });
      expect(typeof calls[0]?.onStats).toBe('function');
    });

    it('maps offset to adapter maxResults and skips already-seen hits', async () => {
      const seen: RgSearchOpts[] = [];
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(opts: RgSearchOpts): Promise<AsyncIterable<RgHit>> {
          seen.push(opts);
          return asyncIterFromArray([
            fixedHit('/tmp/a.ts', 1, 'foo'),
            fixedHit('/tmp/a.ts', 2, 'foo'),
            fixedHit('/tmp/a.ts', 3, 'foo'),
            fixedHit('/tmp/a.ts', 4, 'foo'),
          ]);
        },
      };
      const svc = createRipgrepSearchService({ adapter });
      const r = await svc.search({ pattern: 'foo', paths: ['/tmp'], offset: 2, maxResults: 1 });
      expect(r.hits.map((h) => h.line)).toEqual([3]);
      expect(r.hasMore).toBe(true);
      expect(seen[0]?.maxResults).toBe(4); // offset(2) + limit(1) + 1
    });

    it('uses stats to decide hasMore when scan completed', async () => {
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(opts: RgSearchOpts): Promise<AsyncIterable<RgHit>> {
          opts.onStats?.({ complete: true, matchedLines: 1, matchedFiles: 1 });
          return asyncIterFromArray([fixedHit('/tmp/a.ts', 1, 'foo')]);
        },
      };
      const svc = createRipgrepSearchService({ adapter });
      const r = await svc.search({ pattern: 'foo', paths: ['/tmp'], maxResults: 10 });
      expect(r.hasMore).toBe(false);
      expect(r.stats).toMatchObject({ complete: true, matchedLines: 1 });
    });

    it('uses factory.create() when adapter not injected', async () => {
      let createCalled = 0;
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(): Promise<AsyncIterable<RgHit>> {
          return asyncIterFromArray([]);
        },
      };
      const factory: RgAdapterFactory = {
        create() {
          createCalled += 1;
          return adapter;
        },
      };
      const svc = createRipgrepSearchService({ factory });
      await svc.search({ pattern: 'p', paths: ['.'] });
      expect(createCalled).toBe(1);
    });

    it('defaults to swallowing locate/search errors as empty result (grep "no hits" semantics)', async () => {
      const adapter: RgAdapter = {
        async locate() {
          return {
            ok: false,
            error: new RgNotFoundError({ message: 'rg missing', details: {} }),
          };
        },
        async version() {
          throw new RgNotFoundError({ message: 'rg missing', details: {} });
        },
        async search(): Promise<AsyncIterable<RgHit>> {
          throw new RgNotFoundError({ message: 'rg missing', details: {} });
        },
      };
      const svc = createRipgrepSearchService({ adapter });
      const out = await svc.search({ pattern: 'p', paths: ['.'] });
      expect(out).toEqual({ hits: [], hasMore: false });
    });

    it('propagates errors when propagateErrors=true', async () => {
      const adapter: RgAdapter = {
        async locate() {
          return {
            ok: false,
            error: new RgNotFoundError({ message: 'rg missing', details: {} }),
          };
        },
        async version() {
          throw new RgNotFoundError({ message: 'rg missing', details: {} });
        },
        async search(): Promise<AsyncIterable<RgHit>> {
          throw new RgNotFoundError({ message: 'rg missing', details: {} });
        },
      };
      const svc = createRipgrepSearchService({ adapter, propagateErrors: true });
      await expect(svc.search({ pattern: 'p', paths: ['.'] })).rejects.toThrow(/rg missing/);
    });

    it('mid-stream error discards collected hits (matches grep "no hits" semantics)', async () => {
      async function* failing(): AsyncGenerator<RgHit, void, void> {
        yield fixedHit('/tmp/a.ts', 1, 'foo');
        throw new Error('rg exit 2');
      }
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(): Promise<AsyncIterable<RgHit>> {
          return failing();
        },
      };
      const svc = createRipgrepSearchService({ adapter });
      const out = await svc.search({ pattern: 'foo', paths: ['/tmp'] });
      expect(out).toEqual({ hits: [], hasMore: false });
    });

    it('mid-stream error propagates when propagateErrors=true', async () => {
      async function* failing(): AsyncGenerator<RgHit, void, void> {
        yield fixedHit('/tmp/a.ts', 1, 'foo');
        throw new Error('rg exit 2');
      }
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(): Promise<AsyncIterable<RgHit>> {
          return failing();
        },
      };
      const svc = createRipgrepSearchService({ adapter, propagateErrors: true });
      await expect(svc.search({ pattern: 'foo', paths: ['/tmp'] })).rejects.toThrow(/rg exit 2/);
    });

    it('forwards fixedStrings / contextLines / timeoutMs to adapter', async () => {
      let captured: RgSearchOpts | null = null;
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(opts: RgSearchOpts): Promise<AsyncIterable<RgHit>> {
          captured = opts;
          return asyncIterFromArray([]);
        },
      };
      const svc = createRipgrepSearchService({ adapter });
      await svc.search({
        pattern: 'a.b',
        paths: ['/tmp'],
        fixedStrings: true,
        contextLines: 2,
        timeoutMs: 1234,
      });
      expect(captured).toMatchObject({
        pattern: 'a.b',
        fixedStrings: true,
        contextLines: 2,
        timeoutMs: 1234,
      });
    });

    it('keeps context lines but counts only real matches against maxResults', async () => {
      const hits: RgHit[] = [
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'before', isContext: true },
        fixedHit('/tmp/a.ts', 2, 'foo'),
        { file: '/tmp/a.ts', line: 3, column: 1, text: 'after', isContext: true },
      ];
      const adapter: RgAdapter = {
        async locate() {
          return { ok: true, value: { binaryPath: '/rg', version: '99.0.0', source: 'env' } };
        },
        async version() {
          return '99.0.0';
        },
        async search(): Promise<AsyncIterable<RgHit>> {
          return asyncIterFromArray(hits);
        },
      };
      const svc = createRipgrepSearchService({ adapter });
      const r = await svc.search({
        pattern: 'foo',
        paths: ['/tmp'],
        maxResults: 1,
        contextLines: 1,
      });
      expect(r.hits.map((h) => h.line)).toEqual([1, 2, 3]);
      expect(r.hasMore).toBe(false);
    });
  });
});
