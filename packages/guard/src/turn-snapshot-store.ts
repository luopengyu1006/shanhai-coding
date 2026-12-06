// TurnSnapshotStore — 「一轮输入」级文件快照引擎（影子 git）
//
// 目标：为每个工作区维护一个完全独立的 git 对象库，用于捕获 / 对比 / 三方合并 /
//       还原「某次用户输入之前」的工作区状态。
//
// 与用户项目自带 git 的隔离（硬约束）：
//   1) GIT_DIR 永远指向 <storageDir>/<projectKey>/repo.git；
//   2) 只用 --git-dir / --work-tree 显式参数，绝不 cwd 到用户仓库执行 git；
//   3) 不写用户的 .git / .gitignore / .git/info/exclude / .git/config；
//   4) 通过 GIT_WORK_TREE 读取用户 .gitignore（只读），并用影子仓库的
//      info/exclude 追加内置排除（node_modules / dist / build 等）；
//   5) 启动子进程前清掉继承来的 GIT_* 环境变量，避免被外部 shell 污染。
//
// 稳定性：
//   * 所有操作按工作区串行化（内部 mutex），避免并发 git 操作互相踩 index；
//   * index 由影子仓库独占（GIT_INDEX_FILE），支持 stat 缓存（重复扫描更快）；
//   * 每个 commit 都有 refs/checkpoints/<sessionId>/<id> 引用，避免被 gc 回收；
//   * 还原后由上层做逐文件 hash 校验（本文件提供 blob 读取原语）。
//
// 性能：
//   * 捕获使用 `git add -A`（仅 stat + 变更文件重新 hash），依赖 .gitignore +
//     内置排除降低文件量；
//   * 增量捕获（capturePaths）只 add 指定路径，供一轮结束后的 post 树使用；
//   * 树相同则复用上一个 commit（空闲轮次零新增对象）。

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { CheckpointFileAction, SessionId } from '@shanhai/contracts';
import { deriveProjectKeyId } from '@shanhai/contracts/utils/project-key';
import { resolveGitBinary } from './git-locator.ts';

export interface TurnSnapshotCommit {
  commit: string;
  tree: string;
  fileCount: number;
  /** true = 与父提交树完全相同，复用了父 commit（没有新对象） */
  reused: boolean;
  /**
   * 本次捕获中被排除、内容未入库的路径（如实披露，不静默）。
   *   * oversize   — 新增/变更文件超过 largeFileThresholdBytes，内容不入对象库；
   *     已跟踪文件树里保留最后一次入库的旧版本，新文件则完全不进树。
   *   * index_error — 路径无法被 git 索引（典型：嵌套的空壳 git 仓库），
   *     自动排除后重试成功（P1 自愈）。
   */
  excluded: SnapshotExclusion[];
}

/** 快照捕获中的「诚实降级」条目：内容没进快照，但路径/大小/原因要交代清楚 */
export interface SnapshotExclusion {
  /** 工作区相对路径（git 风格 `/` 分隔，末尾不带 `/`） */
  path: string;
  /** 文件当前体积（未知 = null，如目录/异常路径） */
  bytes: number | null;
  reason: 'oversize' | 'index_error';
}

export interface SnapshotPathDiff {
  path: string;
  action: Extract<CheckpointFileAction, 'restore' | 'delete'>;
}

export interface MergeOutcome {
  /** merged = 成功合并后的内容；delete = 应删除该文件；unchanged = 保持当前；conflict = 冲突 */
  kind: 'merged' | 'delete' | 'unchanged' | 'conflict';
  content?: Buffer;
  reason?: string;
}

export interface TurnSnapshotStoreOptions {
  /** 快照存储根目录，通常是 <dataDir>/checkpoints */
  storageDir: string;
  gitBinary?: string;
  /** 追加到影子仓库 info/exclude 的规则（与内置排除合并） */
  excludes?: readonly string[];
  /** 单文件参与三方合并的上限（字节）；超过则视为冲突，避免大文件卡住 */
  maxMergeBytes?: number;
  /**
   * L2 大文件阈值（字节）：新增/变更文件 ≥ 阈值时内容不入对象库，
   *   登记 excluded、回退计划如实标注（未变的大文件零成本，不受影响）。
   *   0 = 禁用（行为与旧版完全一致）。默认 100MB。
   */
  largeFileThresholdBytes?: number;
  /** 单条 git 子进程的超时（毫秒）；超时即 kill，避免整个程序被 git 卡死 */
  gitTimeoutMs?: number;
  /** 触发对象回收的松散对象数量阈值（超过才做） */
  gcLooseObjectThreshold?: number;
  /** 触发对象回收的松散对象体积阈值（字节，超过才做） */
  gcLooseSizeThresholdBytes?: number;
  /** 对象回收的宽限期（分钟）：保护「正在捕获中、尚未建立 ref」的对象 */
  gcGraceMinutes?: number;
  logger?: (line: string) => void;
}

const DEFAULT_EXCLUDES: readonly string[] = [
  '.git',
  '.git/',
  '.shanhai/',
  'node_modules/',
  'dist/',
  'build/',
  'out/',
  'target/',
  '.venv/',
  'venv/',
  // Python 虚拟环境 / 依赖目录的各种命名形态（venv2、.venv-old、.agent-venv…）：
  //   这些目录动辄 GB 级，纳入快照会让每次捕获都扫穿磁盘且对象库暴涨。
  'venv*/',
  '.venv*/',
  '.agent-venv/',
  'site-packages/',
  '__pycache__/',
  '.tox/',
  '.nox/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.pytest_cache/',
  '.next/',
  '.nuxt/',
  '.turbo/',
  '.cache/',
  'coverage/',
  '.nyc_output/',
  '.DS_Store',
  'Thumbs.db',
];

/** 陈旧 index 锁的判定阈值：超过该时长仍未释放，视为崩溃残留 */
const STALE_LOCK_MS = 10 * 60 * 1000;

const DEFAULT_MAX_MERGE_BYTES = 2 * 1024 * 1024;

/** L2 默认阈值：100MB。模型/数据集/打包产物级；正常源码与文档永远够不到 */
const DEFAULT_LARGE_FILE_THRESHOLD_BYTES = 100 * 1024 * 1024;

/**
 * 单条 git 子进程的超时上限（毫秒）。
 *   没有超时的话，git 一旦卡住（巨量文件 / 网络盘 / 残留 index.lock），
 *   Promise 永不 resolve → 整个程序表现为「直接卡死」，且所有排队中的
 *   快照请求都被同一把 mutex 堵住。
 */
const DEFAULT_GIT_TIMEOUT_MS = 120_000;

/**
 * 对象回收的默认阈值。
 *   * count-objects -v 实测只要 32ms → 可以每次启动都跑（便宜）。
 *   * 只有松散对象真的堆积到阈值以上才做回收（真正吃 IO 的那一步）。
 */
const DEFAULT_GC_LOOSE_OBJECT_THRESHOLD = 500;
const DEFAULT_GC_LOOSE_SIZE_THRESHOLD_BYTES = 100 * 1024 * 1024;

/**
 * 对象回收的默认宽限期（分钟）。
 *
 * 为什么需要宽限期（这是 gc → prune 的核心收益）：
 *   一次 capture 的中途状态是「blob 已写进对象库，但还没 write-tree / update-ref」，
 *   这些对象只被 index 引用、没有任何 ref 指向 → 对 gc 而言是「不可达」。
 *   `git gc --prune=now` 会把它们直接删掉（实测确认），于是并发的另一轮捕获
 *   会在 write-tree 时找不到 blob → 该轮 checkpoint 失败（fail-closed 阻断写入）。
 *
 *   改用 `git prune --expire=<N>.minutes.ago` 后：
 *   刚刚写入（仍在宽限期内）的对象一律保留 → 并发捕获安全；
 *   只有「早已不可达」的对象（被删除的回退点残留）才会被回收。
 */
const DEFAULT_GC_GRACE_MINUTES = 10;

/**
 * `git add -A --ignore-errors` 的「静默失败」特征：
 *   - unable to index file <path>
 *   - failed to insert into database
 *   - insufficient permission for adding an object ...
 * 命中即说明 index 没有真正刷新，快照树不可信。
 */
const ADD_INDEX_ERROR =
  /unable to index file|failed to insert into database|insufficient permission/i;

/**
 * P1（2026-12 tela 事故）：`git add` 对「无法索引的路径」的硬错误特征。
 *   典型形态：工作区里有嵌套的空壳 git 仓库（git init 后零提交、HEAD 指向
 *   不存在的分支），`git add -A` 无法解析出 gitlink SHA → exit 1 →
 *   写前栅栏 fail-closed → 该会话所有写操作被永久阻断（实测连续失败 112 次）。
 *   自愈策略：解析出问题路径 → pathspec 排除后重试 → 成功则如实登记 exclusions。
 */
const NESTED_REPO_CHECKED_OUT = /'([^']+)' does not have a commit checked out/;
const UNABLE_TO_INDEX = /unable to index file '([^']+)'/;

/** 从 stderr 解析「无法索引」的路径（去重、去尾部斜杠、归一化 `/`） */
function parseUnindexablePaths(stderr: string): string[] {
  const out = new Set<string>();
  for (const re of [NESTED_REPO_CHECKED_OUT, UNABLE_TO_INDEX]) {
    const rx = new RegExp(re.source, 'g');
    let m: RegExpExecArray | null = rx.exec(stderr);
    while (m !== null) {
      const p = (m[1] ?? '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
      if (p.length > 0) out.add(p);
      m = rx.exec(stderr);
    }
  }
  return [...out];
}

/** pathspec 排除语法：按字面处理路径（不展开 glob），git 1.9+ 支持 */
function excludePathspec(path: string): string {
  return `:(exclude,literal)${path}`;
}

/** 归一化为「可在 excluded/pathspec 之间互相比较」的相对路径（去尾部 `/`） */
function normRel(path: string): string {
  return normalizeGitPath(path).replace(/\/+$/, '');
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    // 保持队列不因异常中断
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export class TurnSnapshotStore {
  private readonly storageDir: string;
  private readonly gitBinary: string;
  private readonly excludes: readonly string[];
  private readonly maxMergeBytes: number;
  private readonly largeFileThresholdBytes: number;
  private readonly gitTimeoutMs: number;
  private readonly gcLooseObjectThreshold: number;
  private readonly gcLooseSizeThresholdBytes: number;
  private readonly gcGraceMinutes: number;
  private readonly logger: (line: string) => void;
  private readonly locks = new Map<string, Mutex>();
  private readonly readyRepos = new Set<string>();
  private gitAvailable: boolean | null = null;

  constructor(opts: TurnSnapshotStoreOptions) {
    this.storageDir = opts.storageDir;
    // 缺省走统一定位器（SHANHAI_GIT_PATH > PATH > well-known），
    //   定位失败时退回裸 'git'，由 isAvailable() 统一判定「不可用」。
    this.gitBinary = opts.gitBinary ?? resolveGitBinary();
    this.excludes = [...DEFAULT_EXCLUDES, ...(opts.excludes ?? [])];
    this.maxMergeBytes = opts.maxMergeBytes ?? DEFAULT_MAX_MERGE_BYTES;
    this.largeFileThresholdBytes =
      opts.largeFileThresholdBytes === undefined
        ? DEFAULT_LARGE_FILE_THRESHOLD_BYTES
        : opts.largeFileThresholdBytes;
    this.gitTimeoutMs = opts.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.gcLooseObjectThreshold = opts.gcLooseObjectThreshold ?? DEFAULT_GC_LOOSE_OBJECT_THRESHOLD;
    this.gcLooseSizeThresholdBytes =
      opts.gcLooseSizeThresholdBytes ?? DEFAULT_GC_LOOSE_SIZE_THRESHOLD_BYTES;
    this.gcGraceMinutes = opts.gcGraceMinutes ?? DEFAULT_GC_GRACE_MINUTES;
    this.logger = opts.logger ?? (() => undefined);
  }

  /** git 可用性（缓存结果）；false 时上层应降级为「仅提示词回退」 */
  async isAvailable(): Promise<boolean> {
    if (this.gitAvailable !== null) return this.gitAvailable;
    try {
      const r = await this.runGit(['--version']);
      this.gitAvailable = r.code === 0;
    } catch {
      this.gitAvailable = false;
    }
    return this.gitAvailable;
  }

  repoPath(workspaceRoot: string): string {
    return join(this.storageDir, sanitizeKey(deriveProjectKeyId(workspaceRoot)), 'repo.git');
  }

  /**
   * 捕获整个工作区。
   *   - parent 缺省 = 影子仓库当前 refs/heads/main
   *   - paths 缺省 = 全量 add -A；指定时只 add 这些路径（增量 post 树）
   */
  async capture(
    workspaceRoot: string,
    opts: {
      message: string;
      paths?: readonly string[];
      parent?: string | null;
      sessionId?: SessionId;
      checkpointId?: string;
      /** 索引隔离键：同一工作区的不同会话各用一份 index（避免互相污染归属） */
      indexKey: string;
      /**
       * 树与父提交相同时仍强制新建 commit。
       *   上层在「本轮发生过大文件排除」时置 true：即使树没变也要新建 commit，
       *   才能把 exclusions 元信息写进 commit message（回退预检要读它）。
       */
      forceNew?: boolean;
      /**
       * 捕获完成后把 index 复制到另一个 key。
       *   pre 捕获共用 'pre' 索引（跨会话复用 stat 缓存，省掉重复 hash），
       *   再复制给会话自己的索引，供本轮 post 增量捕获使用。
       */
      copyIndexTo?: string;
    },
  ): Promise<TurnSnapshotCommit> {
    const repo = this.repoPath(workspaceRoot);
    return this.withLock(repo, async () => {
      await this.ensureRepo(repo);
      const parent = opts.parent === undefined ? await this.head(repo) : opts.parent;
      const excluded = await this.add(workspaceRoot, repo, opts.paths ?? null, opts.indexKey);
      if (opts.copyIndexTo) this.copyIndex(repo, opts.indexKey, opts.copyIndexTo);
      const tree = await this.writeTree(repo, opts.indexKey);
      const fileCount = await this.countTree(repo, tree);
      if (parent && !opts.forceNew) {
        const parentTree = await this.commitTree(repo, parent);
        if (parentTree === tree) {
          return { commit: parent, tree, fileCount, reused: true, excluded };
        }
      }
      const args = ['commit-tree', tree, '-m', opts.message];
      if (parent) args.push('-p', parent);
      const r = await this.runGit(args, { gitDir: repo });
      if (r.code !== 0) {
        throw new Error(`git commit-tree failed: ${r.stderr.trim()}`);
      }
      const commit = r.stdout.toString('utf8').trim();
      await this.runGit(['update-ref', 'refs/heads/main', commit], { gitDir: repo });
      if (opts.sessionId && opts.checkpointId) {
        await this.runGit(
          ['update-ref', `refs/checkpoints/${opts.sessionId}/${opts.checkpointId}`, commit],
          { gitDir: repo },
        );
      }
      return { commit, tree, fileCount, reused: false, excluded };
    });
  }

  /**
   * 读取某个 commit 的完整 message（用于读回快照自带的元信息标记）。
   *   快照的 message 里携带「共享工作区 / 明确写过的路径」等标记，
   *   回退时据此判断「这个文件的改动到底归谁」——不改 DB schema。
   */
  async readCommitMessage(workspaceRoot: string, commit: string): Promise<string> {
    const repo = this.repoPath(workspaceRoot);
    return this.withLock(repo, async () => {
      const r = await this.runGit(['log', '-1', '--format=%B', commit], { gitDir: repo });
      if (r.code !== 0) return '';
      return r.stdout.toString('utf8');
    });
  }

  /** 只写 tree、不建 commit（用于计算「当前工作区」的树，供预检/校验） */
  async writeWorkingTree(
    workspaceRoot: string,
    indexKey: string,
    opts?: {
      /**
       * 先把该索引复制给 indexKey（复用 stat 缓存）。
       *
       * 为什么重要（实测）：预检（plan）每次都算「当前工作区树」，
       *   若用独立冷索引 → 本仓 697ms；先复制一份热的 pre 索引 → 79ms（快 8.8 倍）。
       *   复制的收益来自 git 的 stat 缓存：未改动的文件无需重新 hash。
       */
      copyFromIndexKey?: string;
    },
  ): Promise<{ tree: string; fileCount: number }> {
    const repo = this.repoPath(workspaceRoot);
    return this.withLock(repo, async () => {
      await this.ensureRepo(repo);
      if (opts?.copyFromIndexKey) {
        this.copyIndex(repo, opts.copyFromIndexKey, indexKey);
      }
      const excluded = await this.add(workspaceRoot, repo, null, indexKey);
      if (excluded.length > 0) {
        this.logger(`[turn-snapshot] verify 树排除 ${excluded.length} 个路径（不参与比对基线）`);
      }
      const tree = await this.writeTree(repo, indexKey);
      const fileCount = await this.countTree(repo, tree);
      return { tree, fileCount };
    });
  }

  /** 两个树之间的路径差异（--no-renames，拆成 added/deleted/modified） */
  async diffTrees(
    fromTree: string,
    toTree: string,
    workspaceRoot: string,
  ): Promise<SnapshotPathDiff[]> {
    const repo = this.repoPath(workspaceRoot);
    return this.withLock(repo, async () => {
      await this.ensureRepo(repo);
      const r = await this.runGit(['diff', '--no-renames', '--name-status', fromTree, toTree], {
        gitDir: repo,
      });
      if (r.code !== 0) {
        // 空树（root commit 之前）diff 可能报错：返回空差异，由上层判断
        this.logger(`[turn-snapshot] diff failed: ${r.stderr.trim()}`);
        return [];
      }
      const out: SnapshotPathDiff[] = [];
      for (const line of r.stdout.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const tab = line.indexOf('\t');
        if (tab < 0) continue;
        const status = line.slice(0, tab).trim();
        const rawPath = line.slice(tab + 1).trim();
        if (!rawPath) continue;
        const path = normalizeGitPath(rawPath);
        if (status.startsWith('A')) out.push({ path, action: 'delete' });
        else if (status.startsWith('D')) out.push({ path, action: 'restore' });
        else out.push({ path, action: 'restore' });
      }
      if (out.length === 0) return out;
      // 历史快照里可能残留「后来才被 .gitignore 覆盖」的路径（打包产物、文档目录等）。
      // 这些文件不属于本轮改动，也绝不该被回退动作触碰，这里按当前忽略规则过滤掉。
      const ignored = await this.ignoredPaths(
        workspaceRoot,
        repo,
        out.map((d) => d.path),
      );
      return ignored.size === 0 ? out : out.filter((d) => !ignored.has(d.path));
    });
  }

  async treeOfCommit(commit: string, workspaceRoot: string): Promise<string> {
    const repo = this.repoPath(workspaceRoot);
    return this.commitTree(repo, commit);
  }

  async pathExistsInCommit(workspaceRoot: string, commit: string, path: string): Promise<boolean> {
    const repo = this.repoPath(workspaceRoot);
    const r = await this.runGit(['cat-file', '-e', `${commit}:${gitPath(path)}`], {
      gitDir: repo,
    });
    return r.code === 0;
  }

  async readBlob(workspaceRoot: string, commit: string, path: string): Promise<Buffer | null> {
    const repo = this.repoPath(workspaceRoot);
    const r = await this.runGit(['cat-file', 'blob', `${commit}:${gitPath(path)}`], {
      gitDir: repo,
      buffer: true,
    });
    if (r.code !== 0) return null;
    return r.stdout;
  }

  /** 读取工作区当前文件；不存在 / 非普通文件 → null */
  readWorkFile(workspaceRoot: string, path: string): Buffer | null {
    const abs = safeJoin(workspaceRoot, path);
    if (!abs) return null;
    try {
      const st = statSync(abs);
      if (!st.isFile()) return null;
      return readFileSync(abs);
    } catch {
      return null;
    }
  }

  /** 按目标 commit 还原指定路径；commit 中不存在则删除工作区文件 */
  async restorePaths(
    workspaceRoot: string,
    commit: string,
    paths: readonly string[],
    indexKey: string,
  ): Promise<{ restored: string[]; deleted: string[]; failed: string[] }> {
    const restored: string[] = [];
    const deleted: string[] = [];
    const failed: string[] = [];
    const repo = this.repoPath(workspaceRoot);
    return this.withLock(repo, async () => {
      await this.ensureRepo(repo);
      for (const path of paths) {
        const exists = await this.pathExistsInCommit(workspaceRoot, commit, path);
        if (exists) {
          const r = await this.runGit(['checkout', commit, '--', gitPath(path)], {
            gitDir: repo,
            workTree: workspaceRoot,
            indexKey,
          });
          if (r.code === 0) restored.push(path);
          else failed.push(path);
        } else {
          const abs = safeJoin(workspaceRoot, path);
          if (!abs) {
            failed.push(path);
            continue;
          }
          try {
            rmSync(abs, { force: true });
            deleted.push(path);
          } catch {
            failed.push(path);
          }
        }
      }
      return { restored, deleted, failed };
    });
  }

  /** 把单个文件内容写回工作区（三方合并结果） */
  writeWorkFile(workspaceRoot: string, path: string, content: Buffer): boolean {
    const abs = safeJoin(workspaceRoot, path);
    if (!abs) return false;
    try {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      return true;
    } catch {
      return false;
    }
  }

  deleteWorkFile(workspaceRoot: string, path: string): boolean {
    const abs = safeJoin(workspaceRoot, path);
    if (!abs) return false;
    try {
      rmSync(abs, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 三方合并：把「base→theirs」的变更应用到 ours 上。
   *   - base/theirs/ours 为 null 表示该版本中文件不存在
   *   - 返回 delete = 应删除；unchanged = 保持当前；conflict = 需要用户手工处理
   */
  async mergeThreeWay(
    workspaceRoot: string,
    base: Buffer | null,
    ours: Buffer | null,
    theirs: Buffer | null,
  ): Promise<MergeOutcome> {
    if (bufEq(base, ours)) {
      if (theirs === null) return { kind: 'delete' };
      return { kind: 'merged', content: theirs };
    }
    if (bufEq(base, theirs)) {
      return { kind: 'unchanged' };
    }
    // 任一侧从/到「不存在」都不是可自动合并的文本场景：
    //   - theirs=null 且 ours 已被改过 → 删除会造成数据丢失 → conflict
    //   - base=null（本轮删除了文件）且 ours 已重建 → 覆盖会造成数据丢失 → conflict
    if (base === null || theirs === null || ours === null) {
      return { kind: 'conflict', reason: 'add/delete 冲突' };
    }
    if (isBinary(base) || isBinary(ours) || isBinary(theirs)) {
      return { kind: 'conflict', reason: '二进制文件无法自动合并' };
    }
    if (
      base.length > this.maxMergeBytes ||
      ours.length > this.maxMergeBytes ||
      theirs.length > this.maxMergeBytes
    ) {
      return { kind: 'conflict', reason: '文件过大，未自动合并' };
    }
    const repo = this.repoPath(workspaceRoot);
    const dir = join(repo, 'merge-tmp');
    mkdirSync(dir, { recursive: true });
    const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const oursPath = join(dir, `${tag}.ours`);
    const basePath = join(dir, `${tag}.base`);
    const theirsPath = join(dir, `${tag}.theirs`);
    writeFileSync(oursPath, ours);
    writeFileSync(basePath, base);
    writeFileSync(theirsPath, theirs);
    try {
      const r = await this.runGit(['merge-file', '-p', oursPath, basePath, theirsPath]);
      // exit code 0 = 干净；>0 = 冲突数；<0 / 255 = 执行错误
      if (r.code === 0) return { kind: 'merged', content: r.stdout };
      if (r.code > 0 && r.code < 128) {
        return { kind: 'conflict', reason: '同一区域被双方修改' };
      }
      return { kind: 'conflict', reason: `merge-file 失败（exit=${r.code}）` };
    } finally {
      for (const p of [oursPath, basePath, theirsPath]) {
        try {
          unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** 全量还原到某个 commit（安全快照回滚用） */
  async restoreFull(
    workspaceRoot: string,
    commit: string,
    indexKey: string,
  ): Promise<{ ok: boolean; deleted: string[]; mismatched: string[] }> {
    const repo = this.repoPath(workspaceRoot);
    return this.withLock(repo, async () => {
      await this.ensureRepo(repo);
      const targetTree = await this.commitTree(repo, commit);
      await this.add(workspaceRoot, repo, null, indexKey);
      const currentTree = await this.writeTree(repo, indexKey);
      const diff = await this.diffTreesRaw(repo, targetTree, currentTree);
      const checkout = await this.runGit(['checkout', commit, '--', '.'], {
        gitDir: repo,
        workTree: workspaceRoot,
        indexKey,
      });
      const mismatched: string[] = [];
      if (checkout.code !== 0) {
        this.logger(`[turn-snapshot] restore checkout failed: ${checkout.stderr.trim()}`);
      }
      const deleted: string[] = [];
      for (const entry of diff) {
        if (entry.status !== 'A') continue;
        const abs = safeJoin(workspaceRoot, entry.path);
        if (!abs) {
          mismatched.push(entry.path);
          continue;
        }
        try {
          rmSync(abs, { force: true });
          deleted.push(entry.path);
        } catch {
          mismatched.push(entry.path);
        }
      }
      await this.add(workspaceRoot, repo, null, indexKey);
      const afterTree = await this.writeTree(repo, indexKey);
      return { ok: afterTree === targetTree, deleted, mismatched };
    });
  }

  /** 删除某会话的全部 ref（会话删除时调用；对象交给后续 gc） */
  async dropSessionRefs(workspaceRoot: string, sessionId: SessionId): Promise<number> {
    const repo = this.repoPath(workspaceRoot);
    if (!existsSync(repo)) return 0;
    return this.withLock(repo, async () => {
      const prefix = `refs/checkpoints/${sessionId}/`;
      const r = await this.runGit(['for-each-ref', '--format=%(refname)', prefix], {
        gitDir: repo,
      });
      if (r.code !== 0) return 0;
      const refs = r.stdout
        .toString('utf8')
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      let removed = 0;
      for (const ref of refs) {
        const del = await this.runGit(['update-ref', '-d', ref], { gitDir: repo });
        if (del.code === 0) removed += 1;
      }
      return removed;
    });
  }

  /**
   * 相对某个 commit 的工作区改动路径（含新增的未跟踪文件）。
   *   供「不透明写入」的 post 捕获使用：只 add 真正变过的路径，
   *   避免每轮都做一次全量 `git add -A`（大仓库会反复扫穿工作区）。
   */
  async changedPaths(workspaceRoot: string, commit: string, indexKey: string): Promise<string[]> {
    const repo = this.repoPath(workspaceRoot);
    return this.withLock(repo, async () => {
      await this.ensureRepo(repo);
      const out = new Set<string>();
      // 1) 已跟踪文件：commit 树 vs 工作区（index 只提供 stat 缓存）
      const diff = await this.runGit(
        ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=all', commit, '--'],
        { gitDir: repo, workTree: workspaceRoot, indexKey },
      );
      if (diff.code === 0) {
        for (const p of splitNulPaths(diff.stdout)) out.add(p);
      } else {
        this.logger(`[turn-snapshot] changedPaths diff failed: ${diff.stderr.trim()}`);
      }
      // 2) 新增文件（未跟踪）：git diff 不会列出它们
      const untracked = await this.runGit(
        ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'],
        { gitDir: repo, workTree: workspaceRoot, indexKey },
      );
      if (untracked.code === 0) {
        for (const p of splitNulPaths(untracked.stdout)) out.add(p);
      }
      return [...out];
    });
  }

  /**
   * 清理影子仓库：删除不可达的松散对象。
   *
   * 为什么不用 `git gc --prune=now`（旧行为）：
   *   * gc 会 repack 全部可达对象 → 实测 1291 个松散对象耗时 1019ms、
   *     并重写 4.4MB 磁盘 → 这就是「创建 checkpoint 时电脑卡几十秒」的元凶；
   *   * prune 只删「不可达」的松散对象 → 实测 96ms，且不做大块写入。
   *   影子仓库的体积增长来源就是「被删除的回退点留下的不可达对象」，
   *   prune 正好回收它们；对象是否打包成 pack 只影响磁盘布局，不影响正确性。
   *
   * 阈值触发（§C）：
   *   count-objects -v 实测仅 32ms，可以每次维护都跑；
   *   只有松散对象真的堆积到阈值以上才做回收（那一步才吃 IO）。
   *
   * 宽限期（并发安全）：
   *   一次 capture 的中途态是「blob 已进对象库、但还没有 ref 指向」，
   *   对 prune 而言是不可达的 → `--expire=now` 会把它们删掉，
   *   于是并发捕获的另一轮会在 write-tree 时找不到 blob 而失败。
   *   `--expire=<N>.minutes.ago` 保留仍在宽限期内的对象 → 并发安全。
   */
  async gcProject(projectKey: string): Promise<void> {
    const repo = join(this.storageDir, sanitizeKey(projectKey), 'repo.git');
    if (!existsSync(repo)) return;
    await this.withLock(repo, async () => {
      const stats = await this.looseObjectStats(repo);
      if (!stats) return;
      const overCount = stats.count > this.gcLooseObjectThreshold;
      const overSize = stats.sizeBytes > this.gcLooseSizeThresholdBytes;
      if (!overCount && !overSize) {
        this.logger(
          `[turn-snapshot] gc skipped for ${projectKey}: loose=${stats.count} (${stats.sizeBytes}B) below threshold`,
        );
        return;
      }
      const expire = `${this.gcGraceMinutes}.minutes.ago`;
      const r = await this.runGit(['prune', `--expire=${expire}`], { gitDir: repo });
      if (r.code !== 0) {
        this.logger(`[turn-snapshot] prune failed for ${projectKey}: ${r.stderr.trim()}`);
        return;
      }
      this.logger(
        `[turn-snapshot] pruned unreachable objects for ${projectKey} (loose=${stats.count}, expire=${expire})`,
      );
    });
  }

  /** 松散对象数量与体积（count-objects -v；实测 32ms） */
  private async looseObjectStats(
    repo: string,
  ): Promise<{ count: number; sizeBytes: number } | null> {
    const r = await this.runGit(['count-objects', '-v'], { gitDir: repo });
    if (r.code !== 0) {
      this.logger(`[turn-snapshot] count-objects failed: ${r.stderr.trim()}`);
      return null;
    }
    let count = 0;
    let sizeKiB = 0;
    for (const line of r.stdout.toString('utf8').split('\n')) {
      const t = line.trim();
      if (t.startsWith('count:')) count = parseInt(t.slice('count:'.length).trim(), 10) || 0;
      else if (t.startsWith('size:')) sizeKiB = parseInt(t.slice('size:'.length).trim(), 10) || 0;
    }
    return { count, sizeBytes: sizeKiB * 1024 };
  }

  /**
   * 删除数据库里已无任何回退点的项目仓库（孤儿目录）。
   *   keepProjectKeys = turn_checkpoint 表中仍存在的 project_key。
   *   只删 repo.git，保留同目录下的 journal 等文件，避免破坏崩溃恢复。
   */
  async pruneOrphanRepos(keepProjectKeys: readonly string[]): Promise<string[]> {
    const keep = new Set(keepProjectKeys.map((k) => sanitizeKey(k)));
    let dirs: string[] = [];
    try {
      dirs = readdirSync(this.storageDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return [];
    }
    const removed: string[] = [];
    for (const dir of dirs) {
      if (keep.has(dir)) continue;
      const repo = join(this.storageDir, dir, 'repo.git');
      if (!existsSync(repo)) continue;
      try {
        rmSync(repo, { recursive: true, force: true });
        removed.push(dir);
      } catch (e) {
        this.logger(`[turn-snapshot] prune ${dir} failed: ${(e as Error).message}`);
      }
    }
    return removed;
  }

  // ─── 内部：git 基础操作 ─────────────────────────────

  private async ensureRepo(repo: string): Promise<void> {
    if (this.readyRepos.has(repo)) return;
    // 以 HEAD 判定仓库完整：目录存在但初始化中断（如上次崩溃）时也重新 init
    if (!existsSync(join(repo, 'HEAD'))) {
      mkdirSync(repo, { recursive: true });
      const init = await this.runGit(['init', '--bare', repo]);
      if (init.code !== 0) throw new Error(`git init failed: ${init.stderr.trim()}`);
    }
    const infoDir = join(repo, 'info');
    mkdirSync(infoDir, { recursive: true });
    const excludePath = join(infoDir, 'exclude');
    const content = `${this.excludes.join('\n')}\n`;
    let current = '';
    try {
      current = readFileSync(excludePath, 'utf8');
    } catch {
      current = '';
    }
    if (current !== content) writeFileSync(excludePath, content, 'utf8');
    // 影子仓库配置：独立、确定、不被用户 git 配置影响
    const configs: ReadonlyArray<readonly [string, string]> = [
      ['core.bare', 'false'],
      ['core.autocrlf', 'false'],
      ['core.filemode', 'false'],
      ['core.safecrlf', 'false'],
      ['core.quotepath', 'false'],
      ['core.longpaths', 'true'],
      ['gc.auto', '0'],
    ];
    for (const [key, value] of configs) {
      await this.runGit(['config', key, value], { gitDir: repo });
    }
    this.readyRepos.add(repo);
  }

  private async add(
    workspaceRoot: string,
    repo: string,
    paths: readonly string[] | null,
    indexKey: string,
  ): Promise<SnapshotExclusion[]> {
    this.repairStaleIndexLocks(repo);
    const exclusions: SnapshotExclusion[] = [];
    const excludedPaths = new Set<string>();
    const record = (list: readonly SnapshotExclusion[]): void => {
      for (const e of list) {
        if (excludedPaths.has(e.path)) continue;
        excludedPaths.add(e.path);
        exclusions.push(e);
      }
    };

    // ── L2 大文件预筛：新增/变更且 ≥ 阈值 → 内容不入对象库，登记后如实披露。
    //    未变的旧大文件零成本（stat 缓存），不受影响；已删除的路径不参与、照常处理。
    if (this.largeFileThresholdBytes > 0) {
      const candidates =
        paths !== null
          ? paths.map(normRel)
          : (await this.changedCandidates(workspaceRoot, repo, indexKey)).map(normRel);
      record(this.pickOversize(workspaceRoot, candidates));
    }

    /** 构造并执行 add；extraExcludes = 无法索引的异常路径（P1 自愈重试用） */
    const run = async (
      extraExcludes: readonly string[],
      ignoreErrors: boolean,
    ): Promise<GitResult> => {
      const args = ['add', '-A'];
      if (ignoreErrors) args.push('--ignore-errors');
      if (paths !== null) {
        if (paths.length === 0) return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
        const skip = new Set([...excludedPaths, ...extraExcludes.map(normRel)]);
        const kept = paths.filter((p) => !skip.has(normRel(p)));
        if (kept.length === 0) return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
        args.push('--', ...kept.map(gitPath));
      } else {
        const all = [...excludedPaths, ...extraExcludes.map(normRel)];
        args.push('--', '.', ...all.map(excludePathspec));
      }
      return this.runGit(args, { gitDir: repo, workTree: workspaceRoot, indexKey });
    };

    let r = await run([], true);
    if (r.code !== 0) {
      // P1：解析「无法索引的嵌套仓库/异常路径」→ 排除后严格重试一次（不再吞错误）。
      //   这是 tela 事故的根因路径：单个空壳仓库毒化整个 add，让该会话所有
      //   写操作被写前栅栏持续阻断（实测连续失败 112 次）。
      const bad = parseUnindexablePaths(r.stderr);
      if (bad.length === 0) {
        throw new Error(`git add failed: ${r.stderr.trim()}`);
      }
      const strict = await run(bad, false);
      if (strict.code !== 0) {
        throw new Error(
          `git add failed: ${strict.stderr.trim() || r.stderr.trim()}` +
            `；已尝试自动排除异常路径仍失败: ${bad.join(', ')}（请检查工作区是否包含损坏/空壳的嵌套 git 仓库）`,
        );
      }
      record(bad.map((p) => ({ path: p, bytes: null, reason: 'index_error' as const })));
      this.logger(
        `[turn-snapshot] 自动排除无法索引的路径并重试成功: ${bad.join(', ')}` +
          '（通常是工作区里的空壳/损坏嵌套 git 仓库，建议修复或删除）',
      );
      r = strict;
    } else if (r.stderr.trim().length > 0) {
      this.logger(`[turn-snapshot] git add warnings: ${r.stderr.trim().slice(0, 400)}`);
      // --ignore-errors 会把「有文件没能写进对象库」也吞成 exit=0：
      //   这时 index 里仍是旧内容，write-tree 得到的树看起来「没变化」，
      //   capture 会误判 reused（复用父提交），后续回退就拿着过期基线比对。
      //   全量快照遇到这种情况改为严格重试，失败则抛错（上层 fail-closed）。
      //   严格重试也失败时，再做一次「解析异常路径 → 排除重试」的自愈（同 P1）。
      if (paths === null && ADD_INDEX_ERROR.test(r.stderr)) {
        let strict = await run([], false);
        if (strict.code !== 0) {
          const bad = parseUnindexablePaths(strict.stderr);
          if (bad.length > 0) {
            strict = await run(bad, false);
            if (strict.code === 0) {
              record(bad.map((p) => ({ path: p, bytes: null, reason: 'index_error' as const })));
              this.logger(
                `[turn-snapshot] 严格重试失败，自动排除异常路径后成功: ${bad.join(', ')}`,
              );
            }
          }
          if (strict.code !== 0) {
            throw new Error(`git add failed: ${strict.stderr.trim() || r.stderr.trim()}`);
          }
        }
      }
    }
    if (paths === null) await this.pruneIgnoredTracked(workspaceRoot, repo, indexKey);
    return exclusions;
  }

  /**
   * L2：按阈值筛出「候选中超大的文件」。公开给上层在 post 捕获前预筛，保证排除
   *   信息能在构建 commit message 之前就位（回退预检靠 message 里的元信息读回）。
   *   只做 lstat，不读内容。
   */
  pickOversize(workspaceRoot: string, candidates: readonly string[]): SnapshotExclusion[] {
    const out: SnapshotExclusion[] = [];
    if (this.largeFileThresholdBytes <= 0) return out;
    for (const p of candidates) {
      const rel = normRel(p);
      if (rel === '' || rel === '.' || rel === './') continue;
      const abs = safeJoin(workspaceRoot, rel);
      if (!abs) continue;
      try {
        const st = statSync(abs);
        if (st.isFile() && st.size >= this.largeFileThresholdBytes) {
          out.push({ path: rel, bytes: st.size, reason: 'oversize' });
        }
      } catch {
        // 文件可能刚好被删除/正被重写：不参与排除，交给 add 的正常流程处理
      }
    }
    return out;
  }

  /**
   * 全量 add 前枚举「add 将要重新 hash 的路径」= 索引内已跟踪的变更 + 全部未跟踪文件。
   *   全部走 -z + stat 缓存，不做内容 hash（与 changedPaths 同一套枚举原语）。
   */
  private async changedCandidates(
    workspaceRoot: string,
    repo: string,
    indexKey: string,
  ): Promise<string[]> {
    const out = new Set<string>();
    const diff = await this.runGit(
      ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=all', '--'],
      { gitDir: repo, workTree: workspaceRoot, indexKey },
    );
    if (diff.code === 0) {
      for (const p of splitNulPaths(diff.stdout)) out.add(p);
    } else {
      this.logger(`[turn-snapshot] oversize 枚举 diff 失败: ${diff.stderr.trim().slice(0, 200)}`);
    }
    const untracked = await this.runGit(
      ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'],
      { gitDir: repo, workTree: workspaceRoot, indexKey },
    );
    if (untracked.code === 0) {
      for (const p of splitNulPaths(untracked.stdout)) out.add(p);
    }
    return [...out];
  }

  /**
   * 全量快照前剔除「已在 index 里、但按当前规则应被忽略」的条目。
   *
   * 为什么必须做：shadow index 是长期复用的。某个文件曾经没被 .gitignore 覆盖
   * （或被显式 pathspec add 进来）之后，即使后来加了忽略规则，`git add -A`
   * 也不会把它从 index 里删掉（文件还在磁盘上），于是：
   *   * 「当前工作区树」比 pre/ask 快照多出这些幽灵文件 → 回退预检把它们列为
   *     「本轮新增，需删除」（用户看到一堆没碰过的文件，甚至打包产物 / 其他目录）；
   *   * 不同 index（pre / verify / 会话）之间的漂移还会让 diff 反向，
   *     把别的会话的改动当成「本轮改动」列进回退清单。
   * 这里按 git 自己的忽略判定把它们从 index 中移除，让树只反映「当前可跟踪文件」。
   */
  private async pruneIgnoredTracked(
    workspaceRoot: string,
    repo: string,
    indexKey: string,
  ): Promise<void> {
    const listed = await this.runGit(
      ['ls-files', '-i', '-c', '--exclude-standard', '-z', '--', '.'],
      { gitDir: repo, workTree: workspaceRoot, indexKey },
    );
    if (listed.code !== 0) return;
    const stale = splitNulPaths(listed.stdout);
    if (stale.length === 0) return;
    const removed = await this.runGit(
      ['update-index', '--force-remove', '--', ...stale.map(gitPath)],
      { gitDir: repo, workTree: workspaceRoot, indexKey },
    );
    if (removed.code !== 0) {
      this.logger(
        `[turn-snapshot] prune ignored index entries failed: ${removed.stderr.trim().slice(0, 200)}`,
      );
      return;
    }
    this.logger(
      `[turn-snapshot] pruned ${stale.length} stale ignored index entr${
        stale.length === 1 ? 'y' : 'ies'
      }`,
    );
  }

  /** 按当前 .gitignore / exclude 规则筛出「现在应当被忽略」的路径 */
  private async ignoredPaths(
    workspaceRoot: string,
    repo: string,
    paths: readonly string[],
  ): Promise<Set<string>> {
    const empty = new Set<string>();
    if (paths.length === 0) return empty;
    const r = await this.runGit(['check-ignore', '--no-index', '-z', '--stdin'], {
      gitDir: repo,
      workTree: workspaceRoot,
      input: Buffer.from(`${paths.map(gitPath).join('\0')}\0`, 'utf8'),
    });
    // exit 1 = 没有任何路径命中忽略规则，属于正常结果
    if (r.code !== 0 && r.code !== 1) return empty;
    const matched = splitNulPaths(r.stdout);
    return matched.length === 0 ? empty : new Set(matched.map((p) => normalizeGitPath(p)));
  }

  /** 共享 pre index → 会话 index（stat 缓存复用；不改动源 index） */
  private copyIndex(repo: string, fromKey: string, toKey: string): void {
    const from = join(repo, `index-${sanitizeKey(fromKey)}`);
    const to = join(repo, `index-${sanitizeKey(toKey)}`);
    if (from === to || !existsSync(from)) return;
    try {
      copyFileSync(from, to);
    } catch (e) {
      // 复制失败不影响正确性：后续 add 会按需重建索引（只是慢一点）
      this.logger(`[turn-snapshot] copy index failed: ${(e as Error).message}`);
    }
  }

  private readonly lockRepairAt = new Map<string, number>();

  /**
   * 自愈陈旧 index 锁：进程崩溃后 index-xxx.lock 会残留，之后所有 add/write-tree
   *   都会报 "index.lock exists"。超过 10 分钟未释放的锁视为残留并删除。
   *   每分钟最多检查一次，避免每次 add 都 readdir。
   */
  private repairStaleIndexLocks(repo: string): void {
    const now = Date.now();
    const last = this.lockRepairAt.get(repo) ?? 0;
    if (now - last < 60_000) return;
    this.lockRepairAt.set(repo, now);
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(repo, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.startsWith('index') || !e.name.endsWith('.lock')) continue;
      const p = join(repo, e.name);
      try {
        if (now - statSync(p).mtimeMs > STALE_LOCK_MS) {
          unlinkSync(p);
          this.logger(`[turn-snapshot] removed stale index lock: ${e.name}`);
        }
      } catch {
        /* ignore */
      }
    }
  }

  private async writeTree(repo: string, indexKey: string): Promise<string> {
    const r = await this.runGit(['write-tree'], { gitDir: repo, indexKey });
    if (r.code !== 0) throw new Error(`git write-tree failed: ${r.stderr.trim()}`);
    const tree = r.stdout.toString('utf8').trim();
    if (!/^[0-9a-f]{40,64}$/.test(tree)) {
      throw new Error(`git write-tree returned invalid tree: ${tree}`);
    }
    return tree;
  }

  private async commitTree(repo: string, commit: string): Promise<string> {
    const r = await this.runGit(['rev-parse', `${commit}^{tree}`], { gitDir: repo });
    if (r.code !== 0) throw new Error(`git rev-parse failed: ${r.stderr.trim()}`);
    return r.stdout.toString('utf8').trim();
  }

  private async head(repo: string): Promise<string | null> {
    const r = await this.runGit(['rev-parse', '--verify', 'refs/heads/main'], { gitDir: repo });
    if (r.code !== 0) return null;
    const sha = r.stdout.toString('utf8').trim();
    return sha.length > 0 ? sha : null;
  }

  private async countTree(repo: string, tree: string): Promise<number> {
    const r = await this.runGit(['ls-tree', '-r', '--name-only', '-z', tree], { gitDir: repo });
    if (r.code !== 0) return 0;
    let count = 0;
    for (const byte of r.stdout) {
      if (byte === 0) count += 1;
    }
    return count;
  }

  private async diffTreesRaw(
    repo: string,
    fromTree: string,
    toTree: string,
  ): Promise<Array<{ path: string; status: string }>> {
    const r = await this.runGit(['diff', '--no-renames', '--name-status', fromTree, toTree], {
      gitDir: repo,
    });
    if (r.code !== 0) return [];
    const out: Array<{ path: string; status: string }> = [];
    for (const line of r.stdout.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      out.push({
        status: line.slice(0, tab).trim(),
        path: normalizeGitPath(line.slice(tab + 1).trim()),
      });
    }
    return out;
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    let lock = this.locks.get(key);
    if (!lock) {
      lock = new Mutex();
      this.locks.set(key, lock);
    }
    return lock.run(fn);
  }

  private runGit(
    args: readonly string[],
    opts: {
      gitDir?: string;
      workTree?: string;
      indexKey?: string;
      buffer?: boolean;
      input?: Buffer;
    } = {},
  ): Promise<GitResult> {
    const full: string[] = [];
    // 强制关闭 pager / prompts，避免子进程挂起
    full.push('--no-pager');
    if (opts.gitDir) full.push('--git-dir', opts.gitDir);
    if (opts.workTree) full.push('--work-tree', opts.workTree);
    full.push(
      '-c',
      'core.bare=false',
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.filemode=false',
      '-c',
      'core.safecrlf=false',
      '-c',
      'core.quotepath=false',
      ...args,
    );
    return new Promise((resolvePromise, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of [
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_INDEX_FILE',
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
        'GIT_NAMESPACE',
        'GIT_PREFIX',
      ]) {
        delete env[key];
      }
      env['GIT_TERMINAL_PROMPT'] = '0';
      env['GIT_OPTIONAL_LOCKS'] = '0';
      env['GIT_AUTHOR_NAME'] = 'shanhai';
      env['GIT_AUTHOR_EMAIL'] = 'noreply@shanhai.local';
      env['GIT_COMMITTER_NAME'] = 'shanhai';
      env['GIT_COMMITTER_EMAIL'] = 'noreply@shanhai.local';
      if (opts.gitDir) {
        // 每个「影子仓库 × 会话」独立 index：
        //   - 不碰用户 index
        //   - stat 缓存可复用（重复扫描更快）
        //   - 多会话并行时各自的 index 互不污染，post 树才能精确归属本轮
        const key = sanitizeKey(opts.indexKey ?? 'default');
        env['GIT_INDEX_FILE'] = join(opts.gitDir, `index-${key}`);
      }
      const child = spawn(this.gitBinary, full, {
        // cwd 固定在工作区，保证 `-- .` 这类 pathspec 相对工作区根解析；
        // GIT_DIR 已显式指定，git 不会向上发现用户仓库。
        cwd: opts.workTree ?? process.cwd(),
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      let err = '';
      let settled = false;
      // 超时兜底：git 卡死时必须主动 kill，否则 Promise 永不 resolve，
      //   整个 checkpoint 链路（同一把 workspace mutex）会被永久堵死。
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.logger(
          `[turn-snapshot] git ${args[0] ?? '?'} timed out after ${this.gitTimeoutMs}ms, killing`,
        );
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        resolvePromise({
          code: 124,
          stdout: Buffer.concat(out),
          stderr: `${err}\ngit timed out after ${this.gitTimeoutMs}ms: ${args.join(' ')}`.trim(),
        });
      }, this.gitTimeoutMs);
      // 不让超时定时器拖住进程退出
      if (typeof timer.unref === 'function') timer.unref();
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => {
        err += d.toString();
      });
      child.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({
          code: code ?? 1,
          stdout: Buffer.concat(out),
          stderr: err,
        });
      });
      if (opts.input) child.stdin.end(opts.input);
      else child.stdin.end();
    });
  }
}

// ─── helpers ─────────────────────────────────────────

function sanitizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function normalizeGitPath(path: string): string {
  return path.replace(/\\/g, '/');
}

/** 解析 `-z` 输出（NUL 分隔，路径可能带引号/空格） */
function splitNulPaths(buf: Buffer): string[] {
  return buf
    .toString('utf8')
    .split('\u0000')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map(normalizeGitPath);
}

/** git 命令中的路径统一用 `/`；Windows 也接受 */
function gitPath(path: string): string {
  return path.replace(/\\/g, '/');
}

function safeJoin(workspaceRoot: string, relPath: string): string | null {
  const root = resolve(workspaceRoot);
  const abs = resolve(root, relPath);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) return null;
  return abs;
}

function bufEq(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

function isBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8000);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** 稳定内容 hash（供上层逐文件校验） */
export function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}
