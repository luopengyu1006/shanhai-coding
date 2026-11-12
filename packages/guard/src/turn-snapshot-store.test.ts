import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TurnSnapshotStore } from './turn-snapshot-store.ts';

const cleanup: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('TurnSnapshotStore（影子 git，隔离用户仓库）', () => {
  it('捕获 / 差异 / 还原：新增、修改、删除都能精确恢复', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    write(ws, 'b.txt', 'keep');
    write(ws, 'node_modules/junk.js', 'junk');
    write(ws, '.git/keep', 'user-git');
    const store = new TurnSnapshotStore({ storageDir: storage });

    const pre = await store.capture(ws, { message: 'pre', indexKey: 's1' });
    expect(pre.reused).toBe(false);

    write(ws, 'a.txt', 'v2');
    write(ws, 'c.txt', 'new');
    rmSync(join(ws, 'b.txt'));

    const post = await store.capture(ws, {
      message: 'post',
      indexKey: 's1',
      parent: pre.commit,
    });
    const diff = await store.diffTrees(pre.tree, post.tree, ws);
    expect(diff).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', action: 'restore' },
        { path: 'b.txt', action: 'restore' },
        { path: 'c.txt', action: 'delete' },
      ]),
    );
    // 排除目录 / 用户 .git 不进入快照
    expect(diff.find((d) => d.path.includes('node_modules'))).toBeUndefined();
    expect(diff.find((d) => d.path.startsWith('.git'))).toBeUndefined();

    const restored = await store.restorePaths(ws, pre.commit, ['a.txt', 'b.txt', 'c.txt'], 's1');
    expect(restored.failed).toEqual([]);
    expect(read(ws, 'a.txt')).toBe('v1');
    expect(read(ws, 'b.txt')).toBe('keep');
    expect(() => read(ws, 'c.txt')).toThrow();
    // 用户 .git 完全不受影响
    expect(read(ws, '.git/keep')).toBe('user-git');
  });

  it('增量捕获（按路径）只记录本轮改动，不吞并其它会话的改动', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'a0');
    write(ws, 'b.txt', 'b0');
    const store = new TurnSnapshotStore({ storageDir: storage });

    const pre = await store.capture(ws, { message: 'pre', indexKey: 'session-a' });
    // 模拟另一个会话在本次 run 期间改了 b.txt（使用独立 index）
    write(ws, 'b.txt', 'b-other');
    await store.capture(ws, { message: 'other', indexKey: 'session-b' });
    // A 会话只改 a.txt，post 只 add a.txt
    write(ws, 'a.txt', 'a1');
    const post = await store.capture(ws, {
      message: 'post',
      indexKey: 'session-a',
      parent: pre.commit,
      paths: ['a.txt'],
    });
    const diff = await store.diffTrees(pre.tree, post.tree, ws);
    expect(diff).toEqual([{ path: 'a.txt', action: 'restore' }]);
  });

  it('三方合并：无冲突时把撤销结果叠加到当前内容上', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    const store = new TurnSnapshotStore({ storageDir: storage });

    const merged = await store.mergeThreeWay(
      ws,
      Buffer.from('a\nb\nc\n'),
      Buffer.from('A\nb\nc\n'),
      Buffer.from('a\nb\nC\n'),
    );
    expect(merged.kind).toBe('merged');
    expect(merged.content?.toString('utf8')).toBe('A\nb\nC\n');
  });

  it('全量还原：回到指定 commit，包含删除期间新增的文件', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    const store = new TurnSnapshotStore({ storageDir: storage });
    const pre = await store.capture(ws, { message: 'pre', indexKey: 's' });
    write(ws, 'a.txt', 'v2');
    write(ws, 'new.txt', 'x');
    await store.capture(ws, { message: 'post', indexKey: 's', parent: pre.commit });

    const result = await store.restoreFull(ws, pre.commit, 's');
    expect(result.ok).toBe(true);
    expect(read(ws, 'a.txt')).toBe('v1');
    expect(() => read(ws, 'new.txt')).toThrow();
  });

  it('changedPaths + copyIndex：不透明写入也能得到完整的 post 树', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    write(ws, 'keep.txt', 'k');
    write(ws, 'unchanged.txt', 'u');
    const store = new TurnSnapshotStore({ storageDir: storage });

    // 共享 pre index → 复制给会话 index（模拟 capturePre 的行为）
    const pre = await store.capture(ws, {
      message: 'pre',
      indexKey: 'pre',
      copyIndexTo: 's1',
    });
    write(ws, 'a.txt', 'v2');
    write(ws, 'new.txt', 'n');
    rmSync(join(ws, 'keep.txt'));

    const changed = await store.changedPaths(ws, pre.commit, 's1');
    expect([...changed].sort()).toEqual(['a.txt', 'keep.txt', 'new.txt']);

    const post = await store.capture(ws, {
      message: 'post',
      indexKey: 's1',
      parent: pre.commit,
      paths: changed,
    });
    const diff = await store.diffTrees(pre.tree, post.tree, ws);
    expect(diff).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', action: 'restore' },
        { path: 'keep.txt', action: 'restore' },
        { path: 'new.txt', action: 'delete' },
      ]),
    );
    // 增量 add 不能把未改动文件写丢（否则会被记成删除）
    expect(diff.find((d) => d.path === 'unchanged.txt')).toBeUndefined();
  });

  it('新增 .gitignore 后，全量树 / 差异都不再带着历史遗留的已忽略文件', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'src/a.txt', 'v1');
    write(ws, 'build/out.txt', 'artifact');
    const store = new TurnSnapshotStore({ storageDir: storage });

    // 先在没有忽略规则时全量捕获一次：build/out.txt 进了 shadow index
    const before = await store.capture(ws, { message: 'pre', indexKey: 'pre' });

    // 之后补上忽略规则（真实场景：打包产物 / 文档目录后来才被 ignore）
    write(ws, '.gitignore', 'build/\n');

    const current = await store.writeWorkingTree(ws, 'verify');
    const diff = await store.diffTrees(before.tree, current.tree, ws);
    expect(diff.map((d) => d.path)).not.toContain('build/out.txt');

    // 再全量捕获：新树扁平化后也不该再出现这些幽灵条目
    const after = await store.capture(ws, { message: 'pre2', indexKey: 'pre' });
    const diff2 = await store.diffTrees(before.tree, after.tree, ws);
    expect(diff2.map((d) => d.path)).not.toContain('build/out.txt');
    // 正常源码文件不能被误伤
    expect(diff2.map((d) => d.path)).not.toContain('src/a.txt');
  });

  it('陈旧 index 锁自愈：超过 10 分钟的 index-*.lock 会被清掉', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    const store = new TurnSnapshotStore({ storageDir: storage });
    const pre = await store.capture(ws, { message: 'pre', indexKey: 's' });

    const lock = join(store.repoPath(ws), 'index-s.lock');
    writeFileSync(lock, 'stale', 'utf8');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(lock, old, old);

    // 新实例：节流表为空，第一次 add 就会做一次陈旧锁检查
    const store2 = new TurnSnapshotStore({ storageDir: storage });
    write(ws, 'a.txt', 'v2');
    const post = await store2.capture(ws, { message: 'post', indexKey: 's', parent: pre.commit });
    expect(existsSync(lock)).toBe(false);
    expect(post.commit).not.toBe(pre.commit);
  });
});
