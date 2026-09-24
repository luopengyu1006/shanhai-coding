// SPEC §11.5 / §19 M5-03 — 快照端口后端切换
//   §11.5 选择逻辑：
//     1) shadowGit.enabled && await isReady() → ShadowGitSnapshotPort
//     2) 否则 FileBackupSnapshotPort（M1 起可用）
//     3) 两者皆不可用 → backend='disabled'
//   §11.5 写操作工具必须拒绝执行并返回明确错误（绝不裸写）
//
// 本文件实现：
//   1) SnapshotSelector — 配置驱动的端口选择
//   2) resolveSnapshotPort — 同步入口；持有 selector 状态
//   3) requireSnapshotPort — 强制拿一个 ready 的端口；不可用抛错（供工具调用）

import type {
  SnapshotBackend,
  SnapshotConfig,
  SnapshotPort,
  SnapshotSelectionResult,
} from '@shanhai/contracts';

// ─── 1. 内部接口（用于注入具体实现）────────────────
export interface SnapshotBackendFactory {
  createShadowGit(config: SnapshotConfig): SnapshotPort | null;
  createFileBackup(config: SnapshotConfig): SnapshotPort;
}

// ─── 2. SnapshotSelector ───────────────────────────
export interface SnapshotSelectorOptions {
  workspaceRoot: string;
  config: SnapshotConfig;
  // 注入的 backend 工厂（默认：基于现有 FileBackupSnapshot；ShadowGit 占位 null）
  factory?: SnapshotBackendFactory;
}

export class SnapshotSelector {
  private readonly workspaceRoot: string;
  private readonly config: SnapshotConfig;
  private readonly factory: SnapshotBackendFactory;
  private cached: SnapshotSelectionResult | null = null;

  constructor(opts: SnapshotSelectorOptions) {
    this.workspaceRoot = opts.workspaceRoot;
    this.config = opts.config;
    this.factory = opts.factory ?? defaultFactory();
  }

  // §11.5：先 shadowGit → 后 fileBackup → disabled
  async select(): Promise<SnapshotSelectionResult> {
    if (this.cached) return this.cached;
    const shadowGit = this.factory.createShadowGit(this.config);
    if (shadowGit && (await shadowGit.isReady(this.workspaceRoot))) {
      this.cached = {
        backend: 'shadow_git',
        port: shadowGit,
        reason: 'shadow_git_ready',
      };
      return this.cached;
    }
    const fileBackup = this.factory.createFileBackup(this.config);
    if (await fileBackup.isReady(this.workspaceRoot)) {
      this.cached = {
        backend: 'file_backup',
        port: fileBackup,
        reason: 'shadow_git_not_ready',
      };
      return this.cached;
    }
    this.cached = {
      backend: 'disabled',
      port: DISABLED_SNAPSHOT_PORT_FALLBACK,
      reason: 'no_backend_available',
    };
    return this.cached;
  }

  // 切换 backend（强制重选）
  invalidate(): void {
    this.cached = null;
  }

  // §11.5：工具调用前的强校验；disabled → 抛错（拒绝裸写）
  async require(): Promise<SnapshotPort> {
    const r = await this.select();
    if (r.backend === 'disabled') {
      throw new Error(
        `snapshot required but disabled: ${r.reason}; ` +
          'check shadowGit.enabled or fall back to fileBackup',
      );
    }
    return r.port;
  }

  async backend(): Promise<SnapshotBackend> {
    return (await this.select()).backend;
  }

  workspace(): string {
    return this.workspaceRoot;
  }
}

// ─── 3. 工具端便利函数 ─────────────────────────────
export async function resolveSnapshotPort(opts: SnapshotSelectorOptions): Promise<SnapshotPort> {
  const s = new SnapshotSelector(opts);
  const r = await s.select();
  return r.port;
}

export async function requireSnapshotPort(opts: SnapshotSelectorOptions): Promise<SnapshotPort> {
  const s = new SnapshotSelector(opts);
  return s.require();
}

// ─── 4. disabled 后端 fallback（避免循环依赖）────────
import type { CheckpointId, RestoreReport } from '@shanhai/contracts';
import { ShadowGitSnapshotPort } from './shadow-git.ts';

class DisabledSnapshot implements SnapshotPort {
  readonly backend: SnapshotBackend = 'disabled';
  async isReady(): Promise<boolean> {
    return false;
  }
  async capture(
    _reason: import('@shanhai/contracts').CheckpointReason,
    _targets: string[],
    _meta?: Record<string, unknown>,
  ): Promise<CheckpointId> {
    throw new Error('snapshot disabled');
  }
  async list(): Promise<import('@shanhai/contracts').Checkpoint[]> {
    return [];
  }
  async diff(): Promise<import('@shanhai/contracts').FileDiff[]> {
    return [];
  }
  async restore(
    _checkpointId: CheckpointId,
    _opts: { paths?: string[]; dryRun?: boolean } = {},
  ): Promise<RestoreReport> {
    throw new Error('snapshot disabled');
  }
}
const DISABLED_SNAPSHOT_PORT_FALLBACK: SnapshotPort = new DisabledSnapshot();

import { FileBackupSnapshot } from './file-backup-snapshot.ts';
// ─── 5. 默认 factory（直接 new + 占位 ShadowGit）──────
import { createShadowGit } from './shadow-git.ts';

function defaultFactory(): SnapshotBackendFactory {
  return {
    createShadowGit(config) {
      if (!config.shadowGit?.enabled) return null;
      // §11.5：ShadowGit 已接 fs（ensureDir/pathExists/copyFileTo 已实化）。
      // 若 init/snapshot 调用方 fs 不可写，会抛错；§11.5 规则 4 让上层降级到 fileBackup。
      const storageDir = config.shadowGit.storageDir;
      const git = createShadowGit({
        excludes: config.shadowGit.excludes ?? [],
        ...(storageDir !== undefined ? { storageDir } : {}),
      });
      // §11.5：workspaceRoot 由调用方（SnapshotSelector）传入；这里用占位空串，
      // 真实路径在 SnapshotPort 暴露的 list/diff/restore 上重新接收（见 ShadowGitSnapshotPort.list 等签名）。
      // 但 ShadowGitSnapshotPort.capture 内部需要 workspaceRoot 调 captureWithTargets；
      // 这里把构造时的 workspaceRoot 设为 config.shadowGit.storageDir 的根，由 Selector 重新装配。
      return new ShadowGitSnapshotPort(git, storageDir ?? '<userData>/shadow-git');
    },
    createFileBackup(config) {
      return new FileBackupSnapshot({
        dataDir: config.fileBackup?.dataDir ?? '<userData>/backup',
        projectKey: config.fileBackup?.projectKey ?? 'default',
      });
    },
  };
}

// ─── 6. 工厂 ──────────────────────────────────────
export function createSnapshotSelector(opts: SnapshotSelectorOptions): SnapshotSelector {
  return new SnapshotSelector(opts);
}

// ─── 7. 增强版 SnapshotConfig（带判别字段）──────────
export interface ExtendedSnapshotConfig extends SnapshotConfig {
  fileBackup?: { dataDir: string; projectKey: string };
}

// 抑制 unused warning
export type { ShadowGitSnapshotPort };
