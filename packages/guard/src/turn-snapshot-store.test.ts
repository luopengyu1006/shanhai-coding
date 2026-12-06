import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deriveProjectKeyId } from '@shanhai/contracts/utils/project-key';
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

function writeBin(root: string, rel: string, buf: Buffer): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, buf);
}

function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

/** 影子仓库里的松散对象数量（count-objects -v） */
function looseObjectCount(repo: string): number {
  const r = spawnSync('git', ['--git-dir', repo, 'count-objects', '-v'], { encoding: 'utf8' });
  if (r.status !== 0) return -1;
  for (const line of r.stdout.split('\n')) {
    const t = line.trim();
    if (t.startsWith('count:')) return parseInt(t.slice('count:'.length).trim(), 10) || 0;
  }
  return -1;
}

/**
 * 在影子仓库里写一个「不可达」的松散对象（hash-object 不建 ref）。
 *   这正是「被删除的回退点残留」和「并发捕获中途态」两类对象的形态。
 */
function writeUnreachableObject(repo: string, content: string): void {
  const r = spawnSync('git', ['--git-dir', repo, 'hash-object', '-w', '--stdin'], {
    input: content,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`hash-object failed: ${r.stderr}`);
}

/** 把影子仓库里所有松散对象的 mtime 往前推（模拟「早已不可达」的老对象） */
function ageLooseObjects(repo: string, minutes: number): void {
  const root = join(repo, 'objects');
  const stack = [root];
  const old = new Date(Date.now() - minutes * 60 * 1000);
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        try {
          utimesSync(p, old, old);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (!dir) continue;
    // Windows 上被 kill 的 git 子进程可能仍短暂占用 index-*.lock，
    //   一次 rmSync 会 EBUSY → 重试几次，仍失败则忽略（临时目录残留不影响断言）。
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          break;
        } catch {
          /* ignore */
        }
      }
    }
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

  it('git 子进程卡死 → 超时 kill，不让快照永久挂起', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    // 让 `git add` 走一个会挂起的 filter 进程（模拟巨量文件 / 网络盘 / 卡死的 git）
    write(ws, '.gitattributes', '*.txt filter=hang\n');
    const store = new TurnSnapshotStore({ storageDir: storage, gitTimeoutMs: 2_000 });
    const repo = store.repoPath(ws);
    // 先建影子仓库，再把 filter 指向一个会挂起的命令（模拟巨量文件 / 网络盘 / 卡死的 git）
    mkdirSync(repo, { recursive: true });
    spawnSync('git', ['init', '--bare', repo], { stdio: 'ignore' });
    spawnSync('git', ['--git-dir', repo, 'config', 'filter.hang.process', 'ping -n 30 127.0.0.1'], {
      stdio: 'ignore',
    });

    const started = Date.now();
    // 不设外部超时：若内部超时机制失效，这条用例会一直挂着（测试框架会超时报错）
    await expect(store.capture(ws, { message: 'hang', indexKey: 's' })).rejects.toThrow(
      /git add failed|timeout/i,
    );
    const elapsed = Date.now() - started;
    // 必须在超时窗口内返回（留足余量给 filter 子进程回收）
    expect(elapsed).toBeLessThan(25_000);
  });

  // ─── §A：verify 索引复用 ──────────────────────────────────────

  it('writeWorkingTree 复用来源索引的 stat 缓存 → 结果与冷索引一致', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    write(ws, 'b.txt', 'keep');
    const store = new TurnSnapshotStore({ storageDir: storage });

    // 先做一次 pre 捕获（index-pre 变热）
    const pre = await store.capture(ws, { message: 'pre', indexKey: 'pre' });
    write(ws, 'a.txt', 'v2');

    // 冷 verify（独立索引）
    const cold = await store.writeWorkingTree(ws, 'verify-cold');
    // 热 verify（复制自 pre）
    const warm = await store.writeWorkingTree(ws, 'verify-warm', { copyFromIndexKey: 'pre' });

    // 两者必须得到完全相同的树（复用只影响速度，不影响结果）
    expect(warm.tree).toBe(cold.tree);
    expect(warm.fileCount).toBe(cold.fileCount);
    // 且与 pre 的差异正确反映本轮改动
    const diff = await store.diffTrees(pre.tree, warm.tree, ws);
    expect(diff.map((d) => d.path)).toEqual(['a.txt']);
  });

  // ─── §B+§C：阈值触发 + 宽限期 ────────────────────────────────

  it('松散对象未超阈值 → 跳过回收（不做 IO）', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    const store = new TurnSnapshotStore({
      storageDir: storage,
      gcLooseObjectThreshold: 10_000,
      gcLooseSizeThresholdBytes: 1024 * 1024 * 1024,
    });
    await store.capture(ws, { message: 'pre', indexKey: 's' });
    const repo = store.repoPath(ws);
    const before = looseObjectCount(repo);

    await store.gcProject(deriveProjectKeyId(ws));

    // 阈值远未达到 → 不做回收，对象数不变
    expect(looseObjectCount(repo)).toBe(before);
  });

  it('松散对象超阈值但仍在宽限期内 → 不删（保护并发捕获中的对象）', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    const store = new TurnSnapshotStore({
      storageDir: storage,
      gcLooseObjectThreshold: 1,
      gcLooseSizeThresholdBytes: 1,
      gcGraceMinutes: 60,
    });
    await store.capture(ws, { message: 'pre', indexKey: 's' });
    const repo = store.repoPath(ws);
    // 造一个「不可达但刚写入」的对象（= 并发捕获中途态的形态）
    writeUnreachableObject(repo, 'in-flight-object');
    const before = looseObjectCount(repo);
    expect(before).toBeGreaterThan(1);

    await store.gcProject(deriveProjectKeyId(ws));

    // 宽限期内 → 刚写入的对象必须保留
    expect(looseObjectCount(repo)).toBe(before);
  });

  it('松散对象超阈值且已超宽限期 → 被回收', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    const store = new TurnSnapshotStore({
      storageDir: storage,
      gcLooseObjectThreshold: 1,
      gcLooseSizeThresholdBytes: 1,
      gcGraceMinutes: 10,
    });
    await store.capture(ws, { message: 'pre', indexKey: 's' });
    const repo = store.repoPath(ws);
    writeUnreachableObject(repo, 'ancient-unreachable-object');
    const before = looseObjectCount(repo);
    expect(before).toBeGreaterThan(1);
    // 把所有松散对象改成 30 分钟前 → 超出 10 分钟宽限期
    ageLooseObjects(repo, 30);

    await store.gcProject(deriveProjectKeyId(ws));

    // 早已不可达的对象被回收
    expect(looseObjectCount(repo)).toBeLessThan(before);
  });

  it('回收后仍可正常捕获与还原（prune 不破坏可用快照）', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    const store = new TurnSnapshotStore({
      storageDir: storage,
      gcLooseObjectThreshold: 1,
      gcLooseSizeThresholdBytes: 1,
      gcGraceMinutes: 10,
    });
    const pre = await store.capture(ws, { message: 'pre', indexKey: 'pre' });
    writeUnreachableObject(store.repoPath(ws), 'garbage');
    ageLooseObjects(store.repoPath(ws), 30);

    await store.gcProject(deriveProjectKeyId(ws));

    // pre 快照（可达）必须完好，回退仍然可用
    write(ws, 'a.txt', 'v2');
    const plan = await store.diffTrees(
      pre.tree,
      (await store.writeWorkingTree(ws, 'verify', { copyFromIndexKey: 'pre' })).tree,
      ws,
    );
    expect(plan.map((d) => d.path)).toEqual(['a.txt']);
    const restored = await store.restorePaths(ws, pre.commit, ['a.txt'], 's1');
    expect(restored.restored).toEqual(['a.txt']);
    expect(read(ws, 'a.txt')).toBe('v1');
  });

  // ─── P1 + L2：快照韧性（嵌套空仓库 / 超大文件） ───────────────
  //   背景：2026-12 tela 事故 —— 工作区里出现一个 git init 后零提交的空壳仓库，
  //   `git add -A` 无法解析 gitlink SHA → exit 1 → 写前栅栏 fail-closed，
  //   该会话 112 次写操作全部被 E_CHECKPOINT_REQUIRED 拦死。

  /** 在工作区内嵌套一个「git init 后零提交」的空壳仓库（= tela 事故形态） */
  function initEmptyNestedRepo(root: string, rel: string): void {
    const dir = join(root, rel);
    mkdirSync(dir, { recursive: true });
    const r = spawnSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
    if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`);
  }

  it('嵌套的空壳 git 仓库：自动排除后捕获成功，如实登记，连续捕获稳定（tela 回归）', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'a.txt', 'v1');
    write(ws, 'src/b.txt', 'b1');
    initEmptyNestedRepo(ws, 'github/tela');
    const logs: string[] = [];
    const store = new TurnSnapshotStore({ storageDir: storage, logger: (l) => logs.push(l) });

    const cap = await store.capture(ws, { message: 'pre', indexKey: 's' });
    // 不再抛错；异常路径被如实登记（不静默）
    expect(cap.excluded).toEqual([{ path: 'github/tela', bytes: null, reason: 'index_error' }]);
    expect(cap.commit).toBeTruthy();
    // 正常文件照常入树
    const blobA = await store.readBlob(ws, cap.commit, 'a.txt');
    expect(blobA?.toString('utf8')).toBe('v1');
    expect(logs.some((l) => l.includes('自动排除无法索引的路径'))).toBe(true);

    // 第二次捕获同样稳定（实时判定、无持久化状态；树未变 → 复用父提交）
    const cap2 = await store.capture(ws, {
      message: 'post',
      indexKey: 's',
      parent: cap.commit,
    });
    expect(cap2.excluded.map((e) => e.path)).toEqual(['github/tela']);
    expect(cap2.reused).toBe(true);
  });

  it('嵌套空仓库 + 未跟踪目录里的超大文件同时存在：两类排除互不干扰', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'code/app.js', 'app');
    initEmptyNestedRepo(ws, 'vendor/broken');
    writeBin(ws, 'models/weights.bin', Buffer.alloc(2048, 1));
    const store = new TurnSnapshotStore({ storageDir: storage, largeFileThresholdBytes: 1024 });

    const cap = await store.capture(ws, { message: 'pre', indexKey: 's' });
    const byPath = Object.fromEntries(cap.excluded.map((e) => [e.path, e.reason]));
    expect(byPath['models/weights.bin']).toBe('oversize');
    expect(byPath['vendor/broken']).toBe('index_error');
    const blob = await store.readBlob(ws, cap.commit, 'code/app.js');
    expect(blob?.toString('utf8')).toBe('app');
  });

  it('L2 新增的超大文件不进树；同批小文件照常入树', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'small.txt', 'tiny');
    writeBin(ws, 'artifact/model.bin', Buffer.alloc(2048, 1));
    const store = new TurnSnapshotStore({ storageDir: storage, largeFileThresholdBytes: 1024 });

    const cap = await store.capture(ws, { message: 'pre', indexKey: 's' });
    expect(cap.excluded).toEqual([{ path: 'artifact/model.bin', bytes: 2048, reason: 'oversize' }]);
    expect(await store.readBlob(ws, cap.commit, 'small.txt')).not.toBeNull();
    expect(await store.readBlob(ws, cap.commit, 'artifact/model.bin')).toBeNull();
  });

  it('L2 已跟踪文件改成超大内容：树保留最后入库的旧版本，捕获不失败', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    write(ws, 'big.txt', 'small-v1');
    const store = new TurnSnapshotStore({ storageDir: storage, largeFileThresholdBytes: 1024 });

    const pre = await store.capture(ws, { message: 'pre', indexKey: 's' });
    writeBin(ws, 'big.txt', Buffer.alloc(2048, 1));

    const post = await store.capture(ws, {
      message: 'post',
      indexKey: 's',
      parent: pre.commit,
    });
    expect(post.excluded.map((e) => e.path)).toEqual(['big.txt']);
    // 树里是旧版本（未吞新内容、也未静默当没变化处理失败）
    expect((await store.readBlob(ws, post.commit, 'big.txt'))?.toString('utf8')).toBe('small-v1');
    expect(await store.diffTrees(pre.tree, post.tree, ws)).toEqual([]);
    // 还原语义仍成立：把旧版本写回去
    const restored = await store.restorePaths(ws, pre.commit, ['big.txt'], 's');
    expect(restored.restored).toEqual(['big.txt']);
    expect(read(ws, 'big.txt')).toBe('small-v1');
  });

  it('阈值=0：完全关闭 L2，大文件照常入树（旧行为兼容）', async () => {
    const ws = makeTemp('sh-ws-');
    const storage = makeTemp('sh-store-');
    writeBin(ws, 'artifact/model.bin', Buffer.alloc(2048, 1));
    const store = new TurnSnapshotStore({
      storageDir: storage,
      largeFileThresholdBytes: 0,
    });

    const cap = await store.capture(ws, { message: 'pre', indexKey: 's' });
    expect(cap.excluded).toEqual([]);
    expect(await store.readBlob(ws, cap.commit, 'artifact/model.bin')).not.toBeNull();
  });
});
