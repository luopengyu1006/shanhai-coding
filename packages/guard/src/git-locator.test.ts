import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { locateGit } from './git-locator.ts';

const cleanup: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}
function touch(path: string): string {
  writeFileSync(path, '');
  return path;
}

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('locateGit（SHANHAI_GIT_PATH > PATH > well-known）', () => {
  it('SHANHAI_GIT_PATH 命中 → source=env', () => {
    const dir = temp('sh-git-env-');
    const bin = touch(join(dir, 'custom-git'));
    const r = locateGit({
      env: { SHANHAI_GIT_PATH: bin },
      pathDirs: [],
      wellKnownPaths: [],
      platform: 'linux',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ binaryPath: bin, source: 'env' });
  });

  it('env 指向不存在的文件 → 回落 PATH', () => {
    const dir = temp('sh-git-path-');
    const bin = touch(join(dir, 'git'));
    const r = locateGit({
      env: { SHANHAI_GIT_PATH: join(dir, 'missing-git') },
      pathDirs: [join(dir, 'nope'), dir],
      wellKnownPaths: [],
      platform: 'linux',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ binaryPath: bin, source: 'path' });
  });

  it('PATH 未命中 → 回落 well-known', () => {
    const dir = temp('sh-git-known-');
    const bin = touch(join(dir, 'git'));
    const r = locateGit({
      env: {},
      pathDirs: [join(dir, 'nope')],
      wellKnownPaths: [join(dir, 'nope', 'git'), bin],
      platform: 'linux',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ binaryPath: bin, source: 'well-known' });
  });

  it('三层都未命中 → 返回 err（不抛异常）', () => {
    const dir = temp('sh-git-none-');
    const r = locateGit({
      env: {},
      pathDirs: [dir],
      wellKnownPaths: [join(dir, 'nope', 'git')],
      platform: 'linux',
    });
    expect(r.ok).toBe(false);
  });

  it('env 优先于 PATH 与 well-known（已装 git 的用户可用 env 显式指定）', () => {
    const dir = temp('sh-git-precedence-');
    const fromEnv = touch(join(dir, 'env-git'));
    const fromPath = touch(join(dir, 'git'));
    const r = locateGit({
      env: { SHANHAI_GIT_PATH: fromEnv },
      pathDirs: [dir],
      wellKnownPaths: [fromPath],
      platform: 'linux',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.source).toBe('env');
    expect(r.value.binaryPath).toBe(fromEnv);
  });

  it('Windows 二进制名为 git.exe，PATH 条目带引号也能命中', () => {
    const dir = temp('sh-git-win-');
    const bin = touch(join(dir, 'git.exe'));
    const r = locateGit({
      env: { PATH: `"${dir}"` },
      wellKnownPaths: [],
      platform: 'win32',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.binaryPath).toBe(bin);
  });
});
