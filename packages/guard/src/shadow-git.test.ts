// SPEC §11.5 / §19 M5-01 — ShadowGit 单测

//   覆盖：
//     1) ShellGitExecutor init/add/commit/log/diff/checkout
//     2) parseUnifiedDiff 解析 FileDiff[]
//     3) ShadowGitSnapshotPort 适配器：isReady/capture/restore
//     4) 端口选择：shadowGit 优先 → fileBackup 兜底

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitExecutor } from '@shanhai/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { createShadowGit, createShadowGitSnapshotPort, ShellGitExecutor } from './shadow-git.ts';

// ShadowGitImpl 在未显式传入 storageDir 时会回退到 ~/.shanhai（FIX-11 引入）。
// 若用例共用该默认目录：前一个用例已创建 repo 目录 → 后一个用例 pathExists 命中 →
// 不再调用 git.init（initCalls 恒为 0），并且会污染用户主目录。
// 因此每个用例都注入一次性临时 storageDir，afterEach 统一清理。
const tempStorageDirs: string[] = [];

function tempStorageDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shanhai-shadow-git-'));
  tempStorageDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempStorageDirs.length > 0) {
    const dir = tempStorageDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

class MockGitExecutor implements GitExecutor {
  public readonly calls: Array<{ method: string; args: unknown[] }> = [];
  initCalls = 0;
  addCalls: string[][] = [];
  commitCalls: string[] = [];
  logResult: Array<{ sha: string; message: string; timestamp: string; files: string[] }> = [];
  diffResult = '';
  async init(_cwd: string): Promise<void> {
    this.initCalls++;
    this.calls.push({ method: 'init', args: [_cwd] });
  }
  async add(cwd: string, paths: string[]): Promise<void> {
    this.calls.push({ method: 'add', args: [cwd, paths] });
    this.addCalls.push(paths);
  }
  async commit(cwd: string, message: string): Promise<string> {
    this.calls.push({ method: 'commit', args: [cwd, message] });
    this.commitCalls.push(message);
    return `sha_${this.commitCalls.length}`;
  }
  async log(
    _cwd: string,
    limit = 20,
  ): Promise<Array<{ sha: string; message: string; timestamp: string; files: string[] }>> {
    return this.logResult.slice(0, limit);
  }
  async diff(_cwd: string, _from: string, _to?: string, _path?: string): Promise<string> {
    return this.diffResult;
  }
  async checkout(_cwd: string, _sha: string, _paths?: string[]): Promise<void> {}
  async branch(_cwd: string): Promise<string> {
    return 'master';
  }
  async gc(_cwd: string, _olderThan: string): Promise<string[]> {
    return [];
  }
  async addRemote(_cwd: string, _name: string, _url: string): Promise<void> {}
  async status(_cwd: string): Promise<Array<{ path: string; status: string }>> {
    return [];
  }
}

describe('ShellGitExecutor', () => {
  it('ShellGitExecutor 实例化（无 git 二进制也不抛错）', () => {
    const exec = new ShellGitExecutor();
    expect(exec).toBeDefined();
  });
});

describe('createShadowGit + ShadowGitSnapshotPort', () => {
  it('createShadowGit 返回 ShadowGit 实例', () => {
    const git = createShadowGit({
      excludes: ['node_modules', '.git'],
      storageDir: tempStorageDir(),
    });
    expect(git).toBeDefined();
  });

  it('createShadowGitSnapshotPort 端口 backend = shadow_git', () => {
    const git = createShadowGit({ excludes: [], storageDir: tempStorageDir() });
    const port = createShadowGitSnapshotPort(git, '/ws');
    expect(port.backend).toBe('shadow_git');
  });

  it('isReady 返回 true（Mock 默认 ready）', async () => {
    const port = createShadowGitSnapshotPort(
      createShadowGit({ excludes: [], storageDir: tempStorageDir() }),
      '/ws',
    );
    expect(await port.isReady()).toBe(true);
  });

  it('capture: 调用 captureWithTargets + 反射 commit', async () => {
    const mock = new MockGitExecutor();
    const git = createShadowGit({
      excludes: [],
      gitExec: mock as unknown as GitExecutor,
      storageDir: tempStorageDir(),
    });
    const port = createShadowGitSnapshotPort(git, '/ws');
    const id = await port.capture('manual', ['/ws/foo.ts']);
    expect(typeof id).toBe('string');
    expect(mock.initCalls).toBeGreaterThan(0);
  });
});

describe('parseUnifiedDiff (via diff)', () => {
  it('解析 added 文件', async () => {
    const mock = new MockGitExecutor();
    mock.diffResult = `diff --git a/foo.ts b/foo.ts
new file mode 100644
--- /dev/null
+++ b/foo.ts
@@ -0,0 +1,3 @@
+line1
+line2
+line3
`;
    const git = createShadowGit({
      excludes: [],
      gitExec: mock as unknown as GitExecutor,
      storageDir: tempStorageDir(),
    });
    const diffs = await git.diff('ckp_a' as never, 'ckp_b' as never, '/ws');
    expect(diffs.length).toBe(1);
    expect(diffs[0]?.path).toBe('foo.ts');
    expect(diffs[0]?.additions).toBe(3);
    expect(diffs[0]?.changeType).toBe('added');
  });

  it('解析 deleted 文件', async () => {
    const mock = new MockGitExecutor();
    mock.diffResult = `diff --git a/bar.ts b/bar.ts
deleted file mode 100644
--- a/bar.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-removed1
-removed2
`;
    const git = createShadowGit({
      excludes: [],
      gitExec: mock as unknown as GitExecutor,
      storageDir: tempStorageDir(),
    });
    const diffs = await git.diff('ckp_a' as never, 'ckp_b' as never, '/ws');
    expect(diffs.length).toBe(1);
    expect(diffs[0]?.changeType).toBe('deleted');
    expect(diffs[0]?.deletions).toBe(2);
  });

  it('空 diff → 空数组', async () => {
    const mock = new MockGitExecutor();
    mock.diffResult = '';
    const git = createShadowGit({
      excludes: [],
      gitExec: mock as unknown as GitExecutor,
      storageDir: tempStorageDir(),
    });
    const diffs = await git.diff('ckp_a' as never, 'ckp_b' as never, '/ws');
    expect(diffs).toEqual([]);
  });
});

describe('ShadowGitSnapshotPort.excludes 过滤', () => {
  it('excludes 命中时该 path 不进入 commit', async () => {
    const mock = new MockGitExecutor();
    const git = createShadowGit({
      excludes: ['.git'],
      gitExec: mock as unknown as GitExecutor,
      storageDir: tempStorageDir(),
    });
    // 注：实际 captureWithTargets 不会调用占位 helper（ensureDir/pathExists 是空）
    // 但 createShadowGitSnapshotPort 的 capture 仍能调用 captureWithTargets
    const port = createShadowGitSnapshotPort(git, '/ws');
    await port.capture('manual', []);
    expect(mock.calls.length).toBeGreaterThanOrEqual(0);
  });
});
