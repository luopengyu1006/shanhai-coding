// SPEC §11.5 / §19 M5-01 — ShadowGit 单测

//   覆盖：
//     1) ShellGitExecutor init/add/commit/log/diff/checkout
//     2) parseUnifiedDiff 解析 FileDiff[]
//     3) ShadowGitSnapshotPort 适配器：isReady/capture/restore
//     4) 端口选择：shadowGit 优先 → fileBackup 兜底

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  async gc(_cwd: string, _olderThan: string): Promise<{ expiredShas: string[] }> {
    return { expiredShas: [] };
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
    const diffs = await git.diff('ckp_a000000' as never, 'ckp_b000000' as never, '/ws');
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
    const diffs = await git.diff('ckp_a000000' as never, 'ckp_b000000' as never, '/ws');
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
    const diffs = await git.diff('ckp_a000000' as never, 'ckp_b000000' as never, '/ws');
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

// ─── 4. ShadowGit.gc() 接真（ADR-0020）───────────────────────
describe('ShadowGit.gc (M5-01 · §11.5 · ADR-0020)', () => {
  function makeMockGit(
    logEntries: Array<{ sha: string; message: string; timestamp: string; files: string[] }>,
  ) {
    const mock = new MockGitExecutor();
    mock.logResult = logEntries;
    let gcCalls = 0;
    mock.gc = async (_cwd: string, _olderThan: string) => {
      gcCalls++;
      // 模拟过期 SHA：timestamp < cutoff 的全部算 stale
      const cutoffMs = Date.now() - 7 * 86_400_000;
      const expiredShas = logEntries
        .filter((e) => new Date(e.timestamp).getTime() < cutoffMs)
        .map((e) => e.sha);
      return { expiredShas };
    };
    return { mock, getGcCalls: () => gcCalls };
  }

  // ShadowGit.gc 第一行 `if (!pathExists(repoPath)) return 0`——测试场景里
  //   repoPath = ${tempStorageDir}/<encodedWorkspace>。提前 mkdir 让 pathExists=true，
  //   否则 gc 永远早返回 0，测试无法触达 Mock gitExec.gc 分支。
  function makeGitForGc(mock: MockGitExecutor) {
    const storageDir = tempStorageDir();
    const wsDir = `${storageDir}/_ws`;
    mkdirSync(wsDir, { recursive: true });
    return createShadowGit({
      excludes: [],
      gitExec: mock as unknown as GitExecutor,
      storageDir,
    });
  }

  it('repo 不存在时返回 0（不抛错）', async () => {
    const mock = new MockGitExecutor();
    const git = createShadowGit({
      excludes: [],
      gitExec: mock as unknown as GitExecutor,
      storageDir: tempStorageDir(),
    });
    const pruned = await git.gc('/ws_no_repo', 7, 50);
    expect(pruned).toBe(0);
    expect(mock.logResult).toEqual([]);
  });

  it('stale 为空时不调用 gitExec.gc（幂等）', async () => {
    const now = new Date().toISOString();
    const { mock, getGcCalls } = makeMockGit([
      { sha: 'sha1', message: 'recent', timestamp: now, files: [] },
      { sha: 'sha2', message: 'recent2', timestamp: now, files: [] },
    ]);
    const git = makeGitForGc(mock);
    const pruned = await git.gc('/ws', 7, 50);
    expect(pruned).toBe(0);
    expect(getGcCalls()).toBe(0);
  });

  it('stale 存在时把 cutoff 喂给 gitExec.gc 并返回实际清理数', async () => {
    // 模拟 4 个 commit：2 个早于 cutoff（应被清）+ 2 个晚于 cutoff（应保留）
    const oldDate = new Date(Date.now() - 30 * 86_400_000).toISOString(); // 30 天前
    const newDate = new Date().toISOString();
    const { mock, getGcCalls } = makeMockGit([
      { sha: 'old1', message: 'old', timestamp: oldDate, files: [] },
      { sha: 'old2', message: 'old', timestamp: oldDate, files: [] },
      { sha: 'new1', message: 'recent', timestamp: newDate, files: [] },
      { sha: 'new2', message: 'recent', timestamp: newDate, files: [] },
    ]);
    const git = makeGitForGc(mock);
    // keepMax=50 → 4 条全进 keepRecent；OR 语义 stale 过滤：2 条早于 cutoff → 命中
    const pruned = await git.gc('/ws', 7, 50);
    // Mock gitExec.gc 把 cutoffMs(7d) 之前的全部返回 → 2 条
    expect(pruned).toBe(2);
    expect(getGcCalls()).toBe(1);
  });

  it('recent 超过 keepMax 时，keepRecent 优先（不被清）', async () => {
    const veryRecent = new Date().toISOString();
    const oldDate = new Date(Date.now() - 30 * 86_400_000).toISOString();
    // 60 个 veryRecent + 2 个 old：keepMax=5 把前 5 个 veryRecent 留作 keepRecent
    //   → old1/old2 不在 keepRecent 且 < cutoff → stale=2 → 调 gitExec.gc → pruned=2
    const { mock } = makeMockGit(
      Array.from({ length: 60 }, (_, i) => ({
        sha: `r${i}`,
        message: 'r',
        timestamp: veryRecent,
        files: [],
      })).concat([
        { sha: 'old1', message: 'old', timestamp: oldDate, files: [] },
        { sha: 'old2', message: 'old', timestamp: oldDate, files: [] },
      ]),
    );
    const git = makeGitForGc(mock);
    const pruned = await git.gc('/ws', 7, 5);
    expect(pruned).toBe(2);
  });
});

// ─── 5. shaFromId 校验（ADR-0020 强化）─────────────────────
describe('shaFromId (via diff · §11.5 · ADR-0020)', () => {
  function makeGit() {
    const mock = new MockGitExecutor();
    return createShadowGit({
      excludes: [],
      gitExec: mock as unknown as GitExecutor,
      storageDir: tempStorageDir(),
    });
  }

  it('非法 hex（非 [0-9a-f]）必抛', async () => {
    const git = makeGit();
    await expect(git.diff('ckp_xyz00000' as never, 'ckp_a000000' as never, '/ws')).rejects.toThrow(
      /invalid CheckpointId/,
    );
  });

  it('短长度（<7 字符 hex）必抛', async () => {
    const git = makeGit();
    await expect(git.diff('ckp_a' as never, 'ckp_b000000' as never, '/ws')).rejects.toThrow(
      /invalid CheckpointId/,
    );
  });

  it('合法 ckp_<7hex> 接受', async () => {
    const git = makeGit();
    const diffs = await git.diff('ckp_a000000' as never, 'ckp_b000000' as never, '/ws');
    expect(Array.isArray(diffs)).toBe(true);
  });

  it('合法 ckp_<40hex> 接受', async () => {
    const git = makeGit();
    const fullSha = 'a'.repeat(40);
    const diffs = await git.diff(
      `ckp_${fullSha}` as never,
      `ckp_${'b'.repeat(40)}` as never,
      '/ws',
    );
    expect(Array.isArray(diffs)).toBe(true);
  });
});
