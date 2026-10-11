// SPEC §11.5 / §19 M5-01 — SnapshotPort + ShadowGit 类型定义

//   §11.5 规范性：写操作工具不得直接依赖 ShadowGit，必须依赖 SnapshotPort。
//   §11.5 两个实现：ShadowGitSnapshotPort（M5-01）+ FileBackupSnapshotPort（M1 起可用）
//   §11.5 选择逻辑：shadowGit.enabled && isReady() → 前者；否则后者；
//     两者皆不可用 → backend='disabled'，写操作工具拒绝执行。
//   §10.4 规则 3 / §47：probeUncommitted 检测 SIGKILL 残留的 pending capture 标记

import type { Checkpoint, CheckpointReason } from './checkpoint.ts';
import type { Bytes, CheckpointId, IsoTimestamp, RunId } from './ids.ts';

export type SnapshotBackend = 'shadow_git' | 'file_backup' | 'disabled';

export interface PendingCaptureMarker {
  checkpointId: CheckpointId;
  startedAt: IsoTimestamp;
  reason: CheckpointReason;
  targets: readonly string[];
  workspaceRoot: string;
}

export interface SnapshotPort {
  readonly backend: SnapshotBackend;
  isReady(workspaceRoot: string): Promise<boolean>;
  capture(
    reason: CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<CheckpointId>;
  // M5-04：checkpoint_list 工具需要
  list(workspaceRoot: string, limit?: number): Promise<Checkpoint[]>;
  // M5-04：checkpoint_diff 工具需要
  diff(
    from: CheckpointId,
    to: CheckpointId | 'worktree',
    workspaceRoot: string,
  ): Promise<FileDiff[]>;
  restore(
    checkpointId: CheckpointId,
    opts?: { paths?: string[]; dryRun?: boolean },
  ): Promise<RestoreReport>;
  // §10.4 规则 3 / §47：检测未提交 capture（进程被 SIGKILL 时 pending 标记残留）
  //   返回值：null（无未提交）/ PendingCaptureMarker（标记存在）
  probeUncommitted?(): Promise<PendingCaptureMarker | null>;
  // §10.4 规则 3 / §47：清除未提交标记（用户决定保留/回滚 后调）
  clearUncommitted?(): Promise<void>;
}

export interface RestoreReport {
  checkpointId: CheckpointId;
  restoredPaths: string[];
  failedPaths: Array<{ path: string; reason: string }>;
  dryRun: boolean;
}

export interface ShadowGit {
  init(workspaceRoot: string): Promise<void>;
  snapshot(reason: CheckpointReason, meta?: Record<string, unknown>): Promise<Checkpoint>;
  list(workspaceRoot: string, limit?: number): Promise<Checkpoint[]>;
  diff(
    from: CheckpointId,
    to: CheckpointId | 'worktree',
    workspaceRoot: string,
  ): Promise<FileDiff[]>;
  restore(
    checkpointId: CheckpointId,
    workspaceRoot: string,
    opts: { paths?: string[]; dryRun?: boolean },
  ): Promise<RestoreReport>;
  gc(workspaceRoot: string, keepDays: number, keepMax: number): Promise<number>;
}

export interface FileDiff {
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  unifiedDiff?: string;
}

export interface ShadowGitOptions {
  // §11.5 excludes：合并到 .gitignore-like 规则
  excludes: string[];
  // 默认 keepDays=7, keepMax=50
  defaultKeepDays?: number;
  defaultKeepMax?: number;
  // 快照存储位置（默认 <userData>/shadow-git/<projectKey>/）
  storageDir?: string;
  // 增量快照预算（ms）
  incrementalBudgetMs?: number;
  // 注入的 git CLI 调用（生产用 simple-git 或 exec；测试可 mock）
  gitExec?: GitExecutor;
}

export interface GitExecutor {
  init(cwd: string): Promise<void>;
  add(cwd: string, paths: string[]): Promise<void>;
  commit(cwd: string, message: string, author?: string): Promise<string>;
  log(
    cwd: string,
    limit?: number,
  ): Promise<Array<{ sha: string; message: string; timestamp: string; files: string[] }>>;
  diff(cwd: string, from: string, to?: string, path?: string): Promise<string>;
  checkout(cwd: string, sha: string, paths?: string[]): Promise<void>;
  branch(cwd: string): Promise<string>;
  // §11.5 ShadowGit.gc 接真（ADR-0020）：执行 reflog expire + gc --prune=now，
  //   返回被清理的 commit SHA 列表。`olderThan` 为 ISO 时间戳。
  //   该语义升级前返回 `string[]`（早期 Mock 与占位均假设），现扩展为带计数。
  gc(cwd: string, olderThan: string): Promise<{ expiredShas: string[] }>;
  addRemote(cwd: string, name: string, url: string): Promise<void>;
  status(cwd: string): Promise<Array<{ path: string; status: string }>>;
}

export interface ShadowGitConfig {
  enabled: boolean;
  storageDir?: string;
  excludes?: string[];
  defaultKeepDays?: number;
  defaultKeepMax?: number;
}

export interface FileBackupConfig {
  dataDir: string;
  projectKey: string;
}

export interface SnapshotConfig {
  shadowGit?: ShadowGitConfig;
  fileBackup?: FileBackupConfig;
}

// ─── §11.5 决策辅助 ─────────────────────────────────
export interface SnapshotSelectionResult {
  backend: SnapshotBackend;
  port: SnapshotPort;
  reason: string;
}

export async function selectSnapshotPort(opts: {
  shadowGit?: ShadowGitSnapshotPortLike | null;
  fileBackup?: SnapshotPort | null;
  workspaceRoot: string;
}): Promise<SnapshotSelectionResult> {
  if (opts.shadowGit && (await opts.shadowGit.isReady(opts.workspaceRoot))) {
    return {
      backend: 'shadow_git',
      port: opts.shadowGit,
      reason: 'shadow_git_ready',
    };
  }
  if (opts.fileBackup && (await opts.fileBackup.isReady(opts.workspaceRoot))) {
    return {
      backend: 'file_backup',
      port: opts.fileBackup,
      reason: 'shadow_git_not_ready',
    };
  }
  return {
    backend: 'disabled',
    port: DISABLED_SNAPSHOT_PORT,
    reason: 'no_backend_available',
  };
}

// 不暴露具体类，避免循环依赖；用鸭子类型约束
interface ShadowGitSnapshotPortLike {
  backend: 'shadow_git';
  isReady(workspaceRoot: string): Promise<boolean>;
  capture(
    reason: CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<CheckpointId>;
  list(workspaceRoot: string, limit?: number): Promise<Checkpoint[]>;
  diff(
    from: CheckpointId,
    to: CheckpointId | 'worktree',
    workspaceRoot: string,
  ): Promise<FileDiff[]>;
  restore(
    checkpointId: CheckpointId,
    opts?: { paths?: string[]; dryRun?: boolean },
  ): Promise<RestoreReport>;
}

// §11.5 disabled 端口：所有写操作工具必须拒绝执行
class DisabledSnapshotPort implements SnapshotPort {
  readonly backend: SnapshotBackend = 'disabled';
  async isReady(): Promise<boolean> {
    return false;
  }
  async capture(): Promise<CheckpointId> {
    throw new Error('snapshot disabled: no backend available');
  }
  async list(): Promise<Checkpoint[]> {
    return [];
  }
  async diff(): Promise<FileDiff[]> {
    return [];
  }
  async restore(): Promise<RestoreReport> {
    throw new Error('snapshot disabled: no backend available');
  }
}
export const DISABLED_SNAPSHOT_PORT: SnapshotPort = new DisabledSnapshotPort();

// ─── §11.5 健康检查 ─────────────────────────────────
export interface SnapshotHealthCheck {
  ok: boolean;
  backend: SnapshotBackend;
  issues: string[];
  estimatedSnapshotMs?: number;
}

export async function healthCheckSnapshotPort(
  port: SnapshotPort,
  workspaceRoot: string,
): Promise<SnapshotHealthCheck> {
  const issues: string[] = [];
  if (port.backend === 'disabled') {
    issues.push('snapshot_disabled');
    return { ok: false, backend: 'disabled', issues };
  }
  try {
    const ready = await port.isReady(workspaceRoot);
    if (!ready) issues.push('not_ready');
    return { ok: ready, backend: port.backend, issues };
  } catch (e) {
    issues.push(`error:${(e as Error).message}`);
    return { ok: false, backend: port.backend, issues };
  }
}

export type _BytesUnused = Bytes;
export type _IsoTimestampUnused = IsoTimestamp;
export type _RunIdUnused = RunId;
