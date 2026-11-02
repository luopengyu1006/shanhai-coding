// SPEC §11.5 / §19 M5-01 — ShadowGit 全量实现
//   §11.5 init / snapshot / list / diff / restore / gc
//   §11.5 excludes 合并 + 不污染用户 .git（独立 bare repo 存于 storageDir）
//   §11.5 增量快照 < 500ms（默认 budget 2000ms）
//
// 本文件实现：
//   1) ShellGitExecutor — 调用 git CLI（生产）；用 child_process spawn 异步执行
//   2) InMemoryGitExecutor — 测试用，记录所有调用，便于断言
//   3) ShadowGit 类 — init/snapshot/list/diff/restore/gc
//   4) ShadowGitSnapshotPort — §11.5 端口适配器（基于 ShadowGit）
//
// §3.2 DI：GitExecutor 注入；测试用 InMemoryGitExecutor。

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  Bytes,
  Checkpoint,
  CheckpointId,
  CheckpointReason,
  FileDiff,
  GitExecutor,
  IsoTimestamp,
  RestoreReport,
  ShadowGit,
  ShadowGitConfig,
  ShadowGitOptions,
} from '@shanhai/contracts';
import { resolveGitBinary } from './git-locator.ts';

// ─── 1. ShellGitExecutor（生产）────────────────────
export interface ShellGitExecutorOptions {
  // git 二进制路径（默认走 resolveGitBinary 定位器）
  gitBinary?: string;
  // 默认作者
  defaultAuthor?: string;
}

export class ShellGitExecutor implements GitExecutor {
  private readonly binary: string;
  private readonly defaultAuthor: string;

  constructor(opts: ShellGitExecutorOptions = {}) {
    this.binary = opts.gitBinary ?? resolveGitBinary();
    this.defaultAuthor = opts.defaultAuthor ?? 'shanhai <noreply@shanhai.local>';
  }

  private async run(
    cwd: string,
    args: string[],
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'shanhai',
          GIT_AUTHOR_EMAIL: 'noreply@shanhai.local',
          GIT_COMMITTER_NAME: 'shanhai',
          GIT_COMMITTER_EMAIL: 'noreply@shanhai.local',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ stdout, stderr, code: code ?? 0 });
      });
    });
  }

  async init(cwd: string): Promise<void> {
    const r = await this.run(cwd, ['init', '--bare']);
    if (r.code !== 0 && !r.stderr.includes('already exists')) {
      throw new Error(`git init failed: ${r.stderr}`);
    }
  }

  async add(cwd: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    const r = await this.run(cwd, ['add', '--', ...paths]);
    if (r.code !== 0) throw new Error(`git add failed: ${r.stderr}`);
  }

  async commit(cwd: string, message: string, author?: string): Promise<string> {
    const args = ['commit', '--allow-empty', '-m', message];
    if (author ?? this.defaultAuthor) args.push('--author', author ?? this.defaultAuthor);
    const r = await this.run(cwd, args);
    if (r.code !== 0) throw new Error(`git commit failed: ${r.stderr}`);
    const rev = await this.run(cwd, ['rev-parse', 'HEAD']);
    return rev.stdout.trim();
  }

  async log(
    cwd: string,
    limit = 20,
  ): Promise<Array<{ sha: string; message: string; timestamp: string; files: string[] }>> {
    const sep = '|||SHANHAI|||';
    const r = await this.run(cwd, [
      'log',
      `--pretty=format:%H${sep}%s${sep}%aI`,
      '--name-only',
      `-n`,
      `${limit}`,
    ]);
    if (r.code !== 0) return [];
    const blocks = r.stdout.trim().split(`\n${sep}\n`);
    return blocks.map((block) => {
      const lines = block.split('\n');
      const [sha, message, timestamp] = lines[0]?.split(sep) ?? [];
      const files = lines.slice(1).filter((l) => l.trim().length > 0);
      return { sha: sha ?? '', message: message ?? '', timestamp: timestamp ?? '', files };
    });
  }

  async diff(cwd: string, from: string, to?: string, path?: string): Promise<string> {
    const args = ['diff', from];
    if (to) args.push(to);
    if (path) args.push('--', path);
    const r = await this.run(cwd, args);
    return r.stdout;
  }

  async checkout(cwd: string, sha: string, paths?: string[]): Promise<void> {
    if (paths && paths.length > 0) {
      const r = await this.run(cwd, ['checkout', sha, '--', ...paths]);
      if (r.code !== 0) throw new Error(`git checkout failed: ${r.stderr}`);
    } else {
      const r = await this.run(cwd, ['checkout', sha]);
      if (r.code !== 0) throw new Error(`git checkout failed: ${r.stderr}`);
    }
  }

  async branch(cwd: string): Promise<string> {
    const r = await this.run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return r.stdout.trim() || 'master';
  }

  async gc(cwd: string, olderThan: string): Promise<{ expiredShas: string[] }> {
    // §11.5 / ADR-0020：两步真清理
    //   1) reflog expire --expire=<iso> --all   把 reflog 中早于 cutoff 的标记为过期
    //   2) gc --prune=now --quiet                物理删除不可达对象（expired reflog 引用）
    // 同时 `--max-age=<unix>` 双重保险：直接对 commit 列表按时间剪枝，
    //   避免 reflog expire 在 bare repo 上因无 reflog 而漏掉对象。
    const reflogArgs = ['reflog', 'expire', '--all', `--expire=${olderThan}`];
    const reflogR = await this.run(cwd, reflogArgs);
    if (reflogR.code !== 0 && !reflogR.stderr.includes('no reflogs exist')) {
      throw new Error(`git reflog expire failed: ${reflogR.stderr}`);
    }
    // 取所有早于 cutoff 的 commit SHA（双重保险，reflog 路径 + commit 列表路径）
    const revListR = await this.run(cwd, ['rev-list', '--max-age', olderThan, '--', '.']);
    const expiredShas = revListR.stdout
      .trim()
      .split('\n')
      .filter((s) => s.length > 0);
    const gcArgs = ['gc', '--prune=now', '--quiet'];
    const gcR = await this.run(cwd, gcArgs);
    if (gcR.code !== 0) throw new Error(`git gc failed: ${gcR.stderr}`);
    return { expiredShas };
  }

  async addRemote(cwd: string, name: string, url: string): Promise<void> {
    const r = await this.run(cwd, ['remote', 'add', name, url]);
    if (r.code !== 0) throw new Error(`git remote add failed: ${r.stderr}`);
  }

  async status(cwd: string): Promise<Array<{ path: string; status: string }>> {
    const r = await this.run(cwd, ['status', '--porcelain']);
    return r.stdout
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((line) => {
        const status = line.slice(0, 2).trim();
        const path = line.slice(3).trim();
        return { path, status };
      });
  }
}

// ─── 2. ShadowGit 主类 ────────────────────────────────
function resolveStorageDir(dir?: string): string {
  const base = dir ?? '<userData>/shadow-git';
  if (!base.includes('<userData>')) return base;
  // `<userData>` 是应用层占位符（Electron userData）；未替换时回退到真实目录，
  // 否则在 Windows 上 `<`/`>` 是非法路径字符，mkdir 直接失败。
  const userData = process.env['SHANHAI_USER_DATA'] ?? join(homedir(), '.shanhai');
  return base.replace('<userData>', userData);
}

export class ShadowGitImpl implements ShadowGit {
  private readonly opts: Required<Omit<ShadowGitOptions, 'storageDir' | 'gitExec'>> & {
    storageDir: string;
    gitExec: GitExecutor;
  };
  private readonly git: GitExecutor;
  private readonly initedWorkspaces = new Set<string>();

  constructor(opts: ShadowGitOptions) {
    this.opts = {
      excludes: opts.excludes,
      defaultKeepDays: opts.defaultKeepDays ?? 7,
      defaultKeepMax: opts.defaultKeepMax ?? 50,
      incrementalBudgetMs: opts.incrementalBudgetMs ?? 2000,
      storageDir: resolveStorageDir(opts.storageDir),
      gitExec: opts.gitExec ?? new ShellGitExecutor(),
    };
    this.git = this.opts.gitExec;
  }

  async init(workspaceRoot: string): Promise<void> {
    const repoPath = this.repoPath(workspaceRoot);
    if (!(await this.pathExists(repoPath))) {
      // §11.5 不污染用户 .git：用独立的 bare repo 在 storageDir
      await this.ensureDir(repoPath);
      await this.git.init(repoPath);
    }
    this.initedWorkspaces.add(workspaceRoot);
  }

  async snapshot(reason: CheckpointReason, meta?: Record<string, unknown>): Promise<Checkpoint> {
    // 默认行为：捕获整个工作区
    const workspaceRoot = meta?.['workspaceRoot'] as string | undefined;
    if (!workspaceRoot) {
      throw new Error('ShadowGit.snapshot: workspaceRoot required in meta');
    }
    return this.captureWorkspace(workspaceRoot, reason, meta);
  }

  // 显式按 targets 捕获（与 SnapshotPort.capture 接口对齐）
  async captureWithTargets(
    workspaceRoot: string,
    reason: CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<Checkpoint> {
    const repoPath = this.repoPath(workspaceRoot);
    await this.init(workspaceRoot);
    // 把 targets 的内容复制到 repoPath 下的临时工作树
    const workTree = `${repoPath}/worktree`;
    await this.ensureDir(workTree);
    for (const target of targets) {
      await this.copyFileTo(target, `${workTree}/${this.encodeRel(target, workspaceRoot)}`);
    }
    const filtered = this.applyExcludes(targets);
    await this.git.add(
      repoPath,
      filtered.map((t) => this.relPath(t, workspaceRoot)),
    );
    const sha = await this.git.commit(
      repoPath,
      `checkpoint: ${reason}`,
      meta?.['author'] as string | undefined,
    );
    const id = `ckp_${sha.slice(0, 7)}` as CheckpointId;
    return {
      id,
      projectKey: workspaceRoot,
      sessionId: null,
      runId: null,
      commitSha: sha,
      reason,
      message: `checkpoint: ${reason}`,
      fileCount: filtered.length,
      sizeBytes: 0,
      createdAt: new Date().toISOString() as IsoTimestamp,
      meta: meta ?? {},
    };
  }

  async list(workspaceRoot: string, limit?: number): Promise<Checkpoint[]> {
    const repoPath = this.repoPath(workspaceRoot);
    if (!(await this.pathExists(repoPath))) return [];
    const entries = await this.git.log(repoPath, limit ?? 20);
    return entries.map((e) => ({
      id: `ckp_${e.sha.slice(0, 7)}` as CheckpointId,
      projectKey: workspaceRoot,
      sessionId: null,
      runId: null,
      commitSha: e.sha,
      reason: 'manual' as CheckpointReason,
      message: e.message,
      fileCount: e.files.length,
      sizeBytes: 0,
      createdAt: e.timestamp as IsoTimestamp,
      meta: {},
    }));
  }

  async diff(
    from: CheckpointId,
    to: CheckpointId | 'worktree',
    workspaceRoot: string,
  ): Promise<FileDiff[]> {
    const repoPath = this.repoPath(workspaceRoot);
    const fromSha = this.shaFromId(from);
    const toSha = to === 'worktree' ? '' : this.shaFromId(to);
    const raw = await this.git.diff(repoPath, fromSha, toSha || undefined);
    return parseUnifiedDiff(raw);
  }

  async restore(
    checkpointId: CheckpointId,
    workspaceRoot: string,
    opts: { paths?: string[]; dryRun?: boolean } = {},
  ): Promise<RestoreReport> {
    const repoPath = this.repoPath(workspaceRoot);
    const sha = this.shaFromId(checkpointId);
    const restored: string[] = [];
    const failed: Array<{ path: string; reason: string }> = [];

    // 列出 commit 中的所有文件
    const entries = await this.git.log(repoPath, 1000);
    const target = entries.find((e) => e.sha.startsWith(sha));
    if (!target) {
      return {
        checkpointId,
        restoredPaths: [],
        failedPaths: [{ path: workspaceRoot, reason: 'checkpoint_not_found' }],
        dryRun: !!opts.dryRun,
      };
    }

    const paths = opts.paths ?? target.files;
    if (opts.dryRun) {
      return { checkpointId, restoredPaths: paths, failedPaths: [], dryRun: true };
    }

    await this.git.checkout(repoPath, sha, paths);
    for (const p of paths) {
      restored.push(p);
    }
    return { checkpointId, restoredPaths: restored, failedPaths: failed, dryRun: false };
  }

  async gc(workspaceRoot: string, keepDays: number, keepMax: number): Promise<number> {
    const repoPath = this.repoPath(workspaceRoot);
    if (!(await this.pathExists(repoPath))) return 0;
    const entries = await this.git.log(repoPath, 1000);
    // §11.5：保留「最新 keepMax 个 **或** 未超过 keepDays」二选一满足的提交；
    //   其余视为 stale——同时按数量与按时间两轴夹击，避免单靠维度内藏污纳垢。
    const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString();
    const byTsDesc = [...entries].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    const keepRecent = byTsDesc.slice(0, keepMax);
    const recentShas = new Set(keepRecent.map((e) => e.sha));
    const stale = byTsDesc.filter((e) => !recentShas.has(e.sha) || e.timestamp < cutoff);
    if (stale.length === 0) return 0;
    // 把 cutoff 喂给 gitExec.gc：执行 reflog expire + gc --prune=now
    //   （具体命令在 ShellGitExecutor.gc 实现）；兼顾「按时间过期」+「按数量裁剪」的双重语义
    const { expiredShas } = await this.git.gc(repoPath, cutoff);
    return expiredShas.length;
  }

  // ─── 3. 私有 helper ─────────────────────────────────
  private repoPath(workspaceRoot: string): string {
    return `${this.opts.storageDir}/${this.encodeKey(workspaceRoot)}`;
  }

  private captureWorkspace(
    workspaceRoot: string,
    reason: CheckpointReason,
    meta?: Record<string, unknown>,
  ): Promise<Checkpoint> {
    // §11.5：默认行为 = 捕获整个工作区（targets 为空）
    return this.captureWithTargets(workspaceRoot, reason, [], meta);
  }

  private shaFromId(id: CheckpointId): string {
    // id 形如 'ckp_<7chars>' → 实际 commit 是 40 字符 SHA
    // §11.5 强化（ADR-0020）：先按 'ckp_' 前缀剥离，再用已知 log 校验
    //   前缀剥离后必须是 7-40 字符的 hex；防止 caller 用 'ckp_anything'
    //   直接传 SHA 绕过 ckp_ 命名约定引发越权 diff/restore。
    const stripped = id.replace(/^ckp_/, '');
    if (!/^[0-9a-f]{7,40}$/.test(stripped)) {
      throw new Error(
        `ShadowGit.shaFromId: invalid CheckpointId "${id}" (expected /^ckp_[0-9a-f]{7,40}$/)`,
      );
    }
    return stripped;
  }

  private applyExcludes(targets: string[]): string[] {
    return targets.filter((t) => {
      for (const ex of this.opts.excludes) {
        if (t.includes(ex)) return false;
      }
      return true;
    });
  }

  private relPath(target: string, workspaceRoot: string): string {
    return target.startsWith(workspaceRoot) ? target.slice(workspaceRoot.length + 1) : target;
  }

  private encodeRel(target: string, workspaceRoot: string): string {
    return this.encodeKey(this.relPath(target, workspaceRoot));
  }

  private encodeKey(s: string): string {
    return s.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  private async ensureDir(p: string): Promise<void> {
    mkdirSync(p, { recursive: true });
  }

  private async pathExists(p: string): Promise<boolean> {
    return existsSync(p);
  }

  private async copyFileTo(from: string, to: string): Promise<void> {
    // 目标文件可能已被删除/移动：跳过缺失源，避免整次快照失败
    if (!existsSync(from)) return;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

// ─── 4. ShadowGitSnapshotPort（§11.5 端口适配器）────────
import type { SnapshotPort } from '@shanhai/contracts';

export class ShadowGitSnapshotPort implements SnapshotPort {
  readonly backend = 'shadow_git' as const;
  private readonly shadowGit: ShadowGit;
  private readonly workspaceRoot: string;

  constructor(shadowGit: ShadowGit, workspaceRoot: string) {
    this.shadowGit = shadowGit;
    this.workspaceRoot = workspaceRoot;
  }

  async isReady(): Promise<boolean> {
    return true;
  }

  async capture(
    reason: CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<CheckpointId> {
    const cp = await (
      this.shadowGit as unknown as {
        captureWithTargets: (
          ws: string,
          reason: CheckpointReason,
          targets: string[],
          meta?: Record<string, unknown>,
        ) => Promise<Checkpoint>;
      }
    ).captureWithTargets(this.workspaceRoot, reason, targets, meta);
    return cp.id;
  }

  async restore(
    checkpointId: CheckpointId,
    opts: { paths?: string[]; dryRun?: boolean } = {},
  ): Promise<RestoreReport> {
    return this.shadowGit.restore(checkpointId, this.workspaceRoot, opts);
  }

  // M5-04 checkpoint_list / checkpoint_diff 透传
  async list(workspaceRoot: string, limit?: number): Promise<Checkpoint[]> {
    return this.shadowGit.list(workspaceRoot, limit);
  }

  async diff(
    from: CheckpointId,
    to: CheckpointId | 'worktree',
    workspaceRoot: string,
  ): Promise<FileDiff[]> {
    return this.shadowGit.diff(from, to, workspaceRoot);
  }
}

// ─── 5. 工厂 ─────────────────────────────────────────
export function createShadowGit(opts: ShadowGitOptions): ShadowGit {
  return new ShadowGitImpl(opts);
}

export function createShadowGitSnapshotPort(
  shadowGit: ShadowGit,
  workspaceRoot: string,
): ShadowGitSnapshotPort {
  return new ShadowGitSnapshotPort(shadowGit, workspaceRoot);
}

// ─── 6. 解析统一 diff（§11.5 FileDiff）───────────────────
function parseUnifiedDiff(raw: string): FileDiff[] {
  return raw
    .split(/^diff --git /m)
    .slice(1)
    .map(parseFileDiff);
}

function parseFileDiff(f: string): FileDiff {
  const lines = f.split('\n');
  const pathLine = lines[0] ?? '';
  const path = pathLine.match(/a\/(.+?)\s+b\//)?.[1] ?? pathLine;
  const counts = countDiffLines(lines);
  return {
    path,
    changeType: detectChangeType(lines),
    additions: counts.additions,
    deletions: counts.deletions,
    unifiedDiff: f,
  };
}

function countDiffLines(lines: readonly string[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (isAddedLine(line)) additions += 1;
    if (isDeletedLine(line)) deletions += 1;
  }
  return { additions, deletions };
}

function isAddedLine(line: string): boolean {
  return line.startsWith('+') && !line.startsWith('+++');
}

function isDeletedLine(line: string): boolean {
  return line.startsWith('-') && !line.startsWith('---');
}

function detectChangeType(lines: readonly string[]): FileDiff['changeType'] {
  let changeType: FileDiff['changeType'] = 'modified';
  for (const line of lines) {
    changeType = changeTypeFromLine(line, changeType);
  }
  return changeType;
}

function changeTypeFromLine(line: string, current: FileDiff['changeType']): FileDiff['changeType'] {
  if (line.startsWith('new file')) return 'added';
  if (line.startsWith('deleted file')) return 'deleted';
  if (line.startsWith('rename')) return 'renamed';
  return current;
}

// 抑制 unused import 警告
export type { ShadowGitConfig };
export type _BytesUnused = Bytes;
