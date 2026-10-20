import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryIndexWriter, NoopWatcher, SymbolIndexer } from './symbol-index.ts';

describe('SymbolIndexer (M2-10)', () => {
  let dir: string;
  let writer: InMemoryIndexWriter;
  let idx: SymbolIndexer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-idx-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'export function alpha() {}\nclass Beta {}');
    writeFileSync(join(dir, 'src', 'b.py'), 'def gamma():\n    pass');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'skip.ts'), 'function skipped() {}');
    writer = new InMemoryIndexWriter();
    idx = new SymbolIndexer({ projectKey: 'p', workspaceRoot: dir, writer });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('indexAll walks the workspace skipping ignored dirs', async () => {
    const r = await idx.indexAll();
    expect(r.filesIndexed).toBe(2);
    expect(r.symbols).toBeGreaterThan(0);
    const names = writer.listSymbols('p').map((s) => s.name);
    expect(names).toContain('alpha');
    expect(names).toContain('Beta');
    expect(names).toContain('gamma');
    expect(names).not.toContain('skipped');
  });

  it('incremental update: changes file mtime triggers re-index', async () => {
    await idx.indexAll();
    const before = writer.total();
    const target = join(dir, 'src', 'a.ts');
    writeFileSync(target, 'export function alphaV2() {}\nclass BetaV2 {}');
    const newMtime = new Date(Date.now() + 10_000);
    utimesSync(target, newMtime, newMtime);
    idx.clearCache();
    const r = await idx.indexFile(target);
    expect(r).toBeGreaterThan(0);
    const after = writer.total();
    // 重建是「替换」而非「累积」：a.ts 前后都只贡献 2 个符号（alpha/Beta → alphaV2/BetaV2），
    //   所以总数不变才是正确结果；旧符号必须被 deleteSymbolsByFile 清干净（无幽灵残留）。
    expect(after).toBe(before);
    const names = writer.listSymbols('p').map((s) => s.name);
    expect(names).toContain('alphaV2');
    expect(names).toContain('BetaV2');
    expect(names).not.toContain('alpha');
    expect(names).not.toContain('Beta');
  });

  it('removeFile clears symbols and cache', async () => {
    await idx.indexAll();
    await idx.removeFile(join(dir, 'src', 'a.ts'));
    const names = writer
      .listSymbols('p')
      .map((s) => s.path)
      .filter((p) => p.endsWith('a.ts'));
    expect(names.length).toBe(0);
  });

  it('unknown language yields 0 symbols', async () => {
    writeFileSync(join(dir, 'src', 'x.unknown'), 'whatever');
    const r = await idx.indexFile(join(dir, 'src', 'x.unknown'));
    expect(r).toBe(0);
  });

  it('skips files larger than 2MB', async () => {
    const big = 'x'.repeat(3 * 1024 * 1024);
    const p = join(dir, 'src', 'big.ts');
    writeFileSync(p, big);
    const r = await idx.indexFile(p);
    expect(r).toBe(0);
  });

  it('NoopWatcher accepts handlers without error (占位 fallback，仅供测试装配使用)', () => {
    const w = new NoopWatcher();
    let called = false;
    w.on('change', () => {
      called = true;
    });
    w.start();
    w.close();
    // 真正的文件变更不会触发 fallback 的回调（start() 内无 fs.watch 绑定）
    expect(called).toBe(false);
  });

  it('symbol records include container for methods', async () => {
    writeFileSync(join(dir, 'src', 'cls.ts'), 'class C {\n  method m1() {}\n  method m2() {}\n}');
    const r = await idx.indexFile(join(dir, 'src', 'cls.ts'));
    expect(r).toBeGreaterThanOrEqual(3);
    const ms = writer.listSymbols('p').filter((s) => s.kind === 'method');
    expect(ms.length).toBeGreaterThanOrEqual(2);
  });

  it('fileByHash returns true when sha matches', () => {
    writer.upsertFile({
      path: 'a.ts',
      sha256: 'h',
      mtimeMs: 1,
      language: 'typescript',
      ignored: false,
    });
    expect(writer.fileByHash('p', 'a.ts', 'h')).toBe(true);
    expect(writer.fileByHash('p', 'a.ts', 'h2')).toBe(false);
  });

  it('indexFile is idempotent when content+mtime unchanged', async () => {
    const r1 = await idx.indexFile(join(dir, 'src', 'a.ts'));
    const r2 = await idx.indexFile(join(dir, 'src', 'a.ts'));
    expect(r2).toBe(0);
    expect(r1).toBeGreaterThan(0);
  });

  it('deleteSymbolsByFile removes by projectKey + path', () => {
    writer.insertSymbols([
      {
        projectKey: 'p',
        path: 'a.ts',
        name: 'x',
        kind: 'function',
        container: null,
        startLine: 0,
        endLine: 0,
        signature: '',
      },
      {
        projectKey: 'q',
        path: 'a.ts',
        name: 'y',
        kind: 'function',
        container: null,
        startLine: 0,
        endLine: 0,
        signature: '',
      },
    ]);
    writer.deleteSymbolsByFile('p', 'a.ts');
    expect(writer.listSymbols('p')).toEqual([]);
    expect(writer.listSymbols('q').length).toBe(1);
  });
  it('indexPath indexes only the requested subtree', async () => {
    const r = await idx.indexPath(join(dir, 'src'));
    expect(r.filesIndexed).toBe(2);
    expect(r.truncated).toBe(false);
    const names = writer.listSymbolsByPathPrefix(join(dir, 'src')).map((s) => s.name);
    expect(names).toContain('alpha');
    expect(names).toContain('gamma');
    expect(names).not.toContain('skipped');
  });

  it('indexPath supports a single file and repeated calls are incremental', async () => {
    const file = join(dir, 'src', 'a.ts');
    const first = await idx.indexPath(file);
    expect(first.filesIndexed).toBe(1);
    expect(first.symbols).toBeGreaterThan(0);
    const second = await idx.indexPath(file);
    // mtime + sha 未变 → 第二次不重新插入符号
    expect(second.filesIndexed).toBe(1);
    expect(second.symbols).toBe(0);
  });

  it('indexPath caps traversal with maxFiles', async () => {
    const r = await idx.indexPath(dir, { maxFiles: 1 });
    expect(r.filesIndexed).toBe(1);
    expect(r.truncated).toBe(true);
  });

  it('indexPath dedupes concurrent requests for the same path', async () => {
    const [a, b] = await Promise.all([
      idx.indexPath(join(dir, 'src')),
      idx.indexPath(join(dir, 'src')),
    ]);
    expect(a).toEqual(b);
    const names = writer.listSymbols('p').map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

void unlinkSync;
