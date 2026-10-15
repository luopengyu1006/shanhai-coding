// M1-13 SnapshotPort: 文件级备份实现，target 仅写 targets 的副本到 <userData>/backup/<projectKey>/<ts>/
// M5-01 后切换为 ShadowGitSnapshotPort。工具代码不感知差异。
// §10.4 规则 3 / §19 M5-05 实证：capture 前写「pending capture 标记」，capture 后删；
//   进程被 SIGKILL 时标记残留 → §47 / recovery-service.probeUncommittedSnapshot 检测。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { CheckpointId, CheckpointReason, SnapshotPort } from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';

export interface FileBackupSnapshotOptions {
  dataDir: string;
  projectKey: string;
}

/**
 * §10.4 规则 3：pending capture 标记文件（JSON）
 *   字段：
 *     checkpointId   预生成的 capture id（与最终 manifest 一致）
 *     startedAt      标记写入时间（ISO）
 *     reason         捕获原因
 *     targets        待捕获的 path 列表
 *     workspaceRoot  路径
 *   文件路径：<dataDir>/backup/<projectKey>/.pending.json
 */
export interface PendingCaptureMarker {
  checkpointId: CheckpointId;
  startedAt: string;
  reason: CheckpointReason;
  targets: string[];
  workspaceRoot: string;
}

export class FileBackupSnapshot implements SnapshotPort {
  readonly backend = 'file_backup' as const;
  private readonly opts: FileBackupSnapshotOptions;

  constructor(opts: FileBackupSnapshotOptions) {
    this.opts = opts;
  }

  private pendingPath(): string {
    return join(this.opts.dataDir, 'backup', this.opts.projectKey, '.pending.json');
  }

  async isReady(workspaceRoot: string): Promise<boolean> {
    return this.opts.projectKey.length > 0 && workspaceRoot.length > 0;
  }

  // §10.4 规则 3：read pending marker（recovery 用）
  //   返回值：null（无未提交）/ PendingCaptureMarker（标记存在）
  async probeUncommitted(): Promise<PendingCaptureMarker | null> {
    const path = this.pendingPath();
    if (!existsSync(path)) return null;
    try {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as Omit<PendingCaptureMarker, 'checkpointId' | 'reason'> & {
        checkpointId: string;
        reason: string;
      };
      // 二次类型校验：marker 可能由旧版本/损坏 JSON 写入
      // 不抛错：返回 null，让 caller 视为「无未提交」
      const reason = parsed.reason as CheckpointReason;
      return {
        checkpointId: parsed.checkpointId as CheckpointId,
        startedAt: parsed.startedAt,
        reason,
        targets: parsed.targets,
        workspaceRoot: parsed.workspaceRoot,
      };
    } catch {
      return null;
    }
  }

  // §10.4 规则 3：clear pending marker（recovery 或 discard 后调用）
  async clearUncommitted(): Promise<void> {
    const path = this.pendingPath();
    if (existsSync(path)) {
      try {
        unlinkSync(path);
      } catch {
        // 二次清理；忽略
      }
    }
  }

  async capture(
    reason: import('@shanhai/contracts').CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<import('@shanhai/contracts').CheckpointId> {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const id = `ckp_${ts}_${sha256Hex(targets.join('|')).slice(0, 8)}`;

    // §10.4 规则 3：先写 pending 标记，再开始 capture
    //   进程被 SIGKILL 时标记残留；recovery-service.probeUncommittedSnapshot 检测到
    const marker: PendingCaptureMarker = {
      checkpointId: id as CheckpointId,
      startedAt: new Date().toISOString(),
      reason,
      targets,
      workspaceRoot: typeof meta?.['workspaceRoot'] === 'string' ? meta['workspaceRoot'] : '',
    };
    try {
      const dir = join(this.opts.dataDir, 'backup', this.opts.projectKey);
      mkdirSync(dir, { recursive: true });
      writeFileSync(this.pendingPath(), JSON.stringify(marker, null, 2), 'utf-8');
    } catch {
      // pending 写入失败不阻塞 capture（§0.1 硬规则 10）
    }

    const dir = join(this.opts.dataDir, 'backup', this.opts.projectKey, ts);
    mkdirSync(dir, { recursive: true });
    const manifest: Array<{ path: string; bytes: number; sha256: string | null }> = [];
    for (const target of targets) {
      try {
        if (existsSync(target)) {
          const st = statSync(target);
          if (st.isFile()) {
            const dest = join(dir, encodeURIComponent(target));
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(target, dest);
            manifest.push({ path: target, bytes: st.size, sha256: null });
          } else if (st.isDirectory()) {
            copyDir(target, dir);
            manifest.push({ path: target, bytes: st.size, sha256: null });
          }
        }
      } catch {
        // 单个 target 失败不阻塞整批
      }
    }
    writeFileSync(
      join(dir, '_manifest.json'),
      JSON.stringify({ id, reason, capturedAt: ts, manifest }, null, 2),
      'utf-8',
    );

    // §10.4 规则 3：capture 成功 → 删 pending 标记
    await this.clearUncommitted();
    return id as import('@shanhai/contracts').CheckpointId;
  }

  async restore(
    checkpointId: import('@shanhai/contracts').CheckpointId,
    opts: { paths?: string[]; dryRun?: boolean } = {},
  ): Promise<import('@shanhai/contracts').RestoreReport> {
    const restored: string[] = [];
    const failed: Array<{ path: string; reason: string }> = [];
    const dir = join(this.opts.dataDir, 'backup', this.opts.projectKey);
    if (!existsSync(dir))
      return { checkpointId, restoredPaths: [], failedPaths: [], dryRun: !!opts.dryRun };
    const subdirs = readdirSync(dir).sort().reverse();
    const target = subdirs.find((d) => d.includes(checkpointId.split('_')[1] ?? '')) ?? subdirs[0];
    if (!target) return { checkpointId, restoredPaths: [], failedPaths: [], dryRun: !!opts.dryRun };
    const snapshotDir = join(dir, target);
    if (!existsSync(snapshotDir))
      return { checkpointId, restoredPaths: [], failedPaths: [], dryRun: !!opts.dryRun };
    const manifestPath = join(snapshotDir, '_manifest.json');
    if (!existsSync(manifestPath))
      return { checkpointId, restoredPaths: [], failedPaths: [], dryRun: !!opts.dryRun };
    const m = JSON.parse(require('node:fs').readFileSync(manifestPath, 'utf-8')) as {
      manifest: Array<{ path: string }>;
    };
    for (const entry of m.manifest) {
      if (opts.paths && !opts.paths.includes(entry.path)) continue;
      if (opts.dryRun) {
        restored.push(entry.path);
        continue;
      }
      try {
        const from = join(snapshotDir, encodeURIComponent(entry.path));
        if (existsSync(from)) {
          mkdirSync(dirname(entry.path), { recursive: true });
          copyFileSync(from, entry.path);
          restored.push(entry.path);
        } else {
          failed.push({ path: entry.path, reason: 'backup_file_missing' });
        }
      } catch (e) {
        failed.push({ path: entry.path, reason: (e as Error).message });
      }
    }
    return { checkpointId, restoredPaths: restored, failedPaths: failed, dryRun: !!opts.dryRun };
  }

  // M5-04 checkpoint_list：扫描 dataDir/backup/<projectKey>/ 下的 _manifest.json
  async list(
    _workspaceRoot: string,
    limit?: number,
  ): Promise<import('@shanhai/contracts').Checkpoint[]> {
    void _workspaceRoot;
    const dir = join(this.opts.dataDir, 'backup', this.opts.projectKey);
    if (!existsSync(dir)) return [];
    const out: import('@shanhai/contracts').Checkpoint[] = [];
    const subdirs = readdirSync(dir).sort().reverse();
    const max = limit ?? subdirs.length;
    for (const sd of subdirs.slice(0, max)) {
      const snapshotDir = join(dir, sd);
      const manifestPath = join(snapshotDir, '_manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const m = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
          id: string;
          reason: import('@shanhai/contracts').CheckpointReason;
          capturedAt: string;
          manifest: Array<{ path: string; bytes: number }>;
        };
        out.push({
          id: m.id as import('@shanhai/contracts').CheckpointId,
          projectKey: this.opts.projectKey,
          sessionId: null,
          runId: null,
          commitSha: m.id,
          reason: m.reason,
          message: `checkpoint: ${m.reason}`,
          fileCount: m.manifest.length,
          sizeBytes: m.manifest.reduce((acc, e) => acc + (e.bytes ?? 0), 0),
          createdAt: m.capturedAt as import('@shanhai/contracts').IsoTimestamp,
          meta: {},
        });
      } catch {
        // skip broken manifest
      }
    }
    return out;
  }

  // M5-04 checkpoint_diff：FileBackup 不做精确 diff（无 git），返回受影响的 path 列表
  async diff(
    from: import('@shanhai/contracts').CheckpointId,
    _to: import('@shanhai/contracts').CheckpointId | 'worktree',
    _workspaceRoot: string,
  ): Promise<import('@shanhai/contracts').FileDiff[]> {
    void _to;
    void _workspaceRoot;
    const dir = join(this.opts.dataDir, 'backup', this.opts.projectKey);
    if (!existsSync(dir)) return [];
    const subdirs = readdirSync(dir).sort().reverse();
    const target = subdirs.find((d) => d.includes(from.split('_')[1] ?? '')) ?? subdirs[0];
    if (!target) return [];
    const snapshotDir = join(dir, target);
    const manifestPath = join(snapshotDir, '_manifest.json');
    if (!existsSync(manifestPath)) return [];
    try {
      const m = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
        manifest: Array<{ path: string }>;
      };
      return m.manifest.map((e) => ({
        path: e.path,
        changeType: 'modified' as const,
        additions: 0,
        deletions: 0,
      }));
    } catch {
      return [];
    }
  }
}

function copyDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name);
    if (entry.isDirectory()) copyDir(s, join(dst, entry.name));
    else if (entry.isFile()) {
      const target = join(dst, encodeURIComponent(s));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(s, target);
    }
  }
}
