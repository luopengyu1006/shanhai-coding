import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceBinder, WorkspaceBindingError } from './workspace.ts';

describe('WorkspaceBinder', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-ws-'));
    mkdirSync(join(dir, 'src'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('binds an existing directory and normalizes the root', () => {
    const b = WorkspaceBinder.bind({ root: dir });
    expect(b.root).toBe(b.root.replace(/\\/g, '/'));
    expect(b.root.endsWith('/')).toBe(false);
    expect(b.binding.source).toBe('user_selected');
  });

  it('rejects a non-existent root when requireExisting', () => {
    expect(() => WorkspaceBinder.bind({ root: join(dir, 'missing') })).toThrow(
      WorkspaceBindingError,
    );
  });

  it('rejects a file as root', () => {
    writeFileSync(join(dir, 'file.txt'), 'x');
    expect(() => WorkspaceBinder.bind({ root: join(dir, 'file.txt') })).toThrow(
      WorkspaceBindingError,
    );
  });

  it('rejects filesystem root', () => {
    const root = process.platform === 'win32' ? 'C:\\' : '/';
    try {
      WorkspaceBinder.bind({ root });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(WorkspaceBindingError);
      expect((e as WorkspaceBindingError).code).toBe('filesystem_root');
    }
  });

  it('resolves relative paths against the bound root', () => {
    const b = new WorkspaceBinder({ root: dir });
    // Windows 下 binder.root 已小写化（大小写不敏感的 NTFS），比较时统一小写
    expect(b.resolve('src/a.ts').toLowerCase()).toBe(resolve(dir, 'src/a.ts').toLowerCase());
    expect(b.resolve('./src/../src/a.ts').toLowerCase()).toBe(
      resolve(dir, 'src/a.ts').toLowerCase(),
    );
    expect(b.resolve().toLowerCase()).toBe(resolve(dir).toLowerCase());
  });

  it('treats parent traversal as outside', () => {
    const b = new WorkspaceBinder({ root: dir });
    expect(b.contains('src/a.ts')).toBe(true);
    expect(b.contains('..')).toBe(false);
    expect(b.contains(join(dir, '..', 'other'))).toBe(false);
  });

  it('accepts additional roots', () => {
    const extra = mkdtempSync(join(tmpdir(), 'shanhai-ext-'));
    const b = new WorkspaceBinder({ root: dir, additionalRoots: [extra] });
    expect(b.contains(join(extra, 'x.ts'))).toBe(true);
    rmSync(extra, { recursive: true, force: true });
  });

  it('caches realpath lookups', () => {
    const b = new WorkspaceBinder({ root: dir });
    const first = b.realpath('src');
    const second = b.realpath('src');
    expect(second).toBe(first);
    const stats = b.stats();
    expect(stats.realpathMisses).toBe(1);
    expect(stats.realpathHits).toBe(1);
  });
});
