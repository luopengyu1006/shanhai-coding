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
      const out = await svc.search({ pattern: 'foo', paths: ['/tmp'] });
      expect(out.map((h) => h.file)).toEqual(['/tmp/a.ts', '/tmp/c.ts']);
    });

    it('respects case-insensitive flag', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'FOO' },
        { file: '/tmp/b.ts', line: 2, column: 1, text: 'foo' },
      ]);
      const out = await svc.search({ pattern: 'foo', paths: ['/tmp'], caseInsensitive: true });
      expect(out.length).toBe(2);
      const out2 = await svc.search({ pattern: 'foo', paths: ['/tmp'] });
      expect(out2.length).toBe(1);
    });

    it('respects maxResults cap', async () => {
      const svc = new InMemoryRipgrepSearchService(
        Array.from({ length: 10 }, (_, i) => ({
          file: `/tmp/x${i}.ts`,
          line: i + 1,
          column: 1,
          text: 'foo',
        })),
      );
      const out = await svc.search({ pattern: 'foo', paths: ['/tmp'], maxResults: 3 });
      expect(out.length).toBe(3);
    });

    it('ignores hits whose file does not match any path', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/other/a.ts', line: 1, column: 1, text: 'foo' },
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'foo' },
      ]);
      const out = await svc.search({ pattern: 'foo', paths: ['/tmp'] });
      expect(out.length).toBe(1);
      expect(out[0]?.file).toBe('/tmp/a.ts');
    });

    it('treats invalid regex as no-match (mirrors RgAdapter behavior)', async () => {
      const svc = new InMemoryRipgrepSearchService([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'foo' },
      ]);
      const out = await svc.search({ pattern: '[invalid', paths: ['/tmp'] });
      expect(out).toEqual([]);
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
      const out = await svc.search({
        pattern: 'foo',
        paths: ['/tmp'],
        caseInsensitive: true,
        maxResults: 50,
        glob: ['*.ts'],
        cwd: '/work',
      });
      expect(out).toEqual([
        { file: '/tmp/a.ts', line: 1, column: 1, text: 'foo' },
        { file: '/tmp/b.ts', line: 7, column: 1, text: 'foo bar' },
      ]);
      expect(calls.length).toBe(1);
      expect(calls[0]).toEqual({
        pattern: 'foo',
        paths: ['/tmp'],
        caseInsensitive: true,
        maxResults: 50,
        glob: ['*.ts'],
        cwd: '/work',
        fixedStrings: undefined,
      });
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

    it('defaults to swallowing locate/search errors as empty array (grep "no hits" semantics)', async () => {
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
      expect(out).toEqual([]);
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
      expect(out).toEqual([]);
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
  });
});
