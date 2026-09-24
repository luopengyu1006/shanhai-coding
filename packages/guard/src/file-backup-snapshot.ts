// M1-13 SnapshotPort: 文件级备份实现，target 仅写 targets 的副本到 <userData>/backup/<projectKey>/<ts>/
// M5-01 后切换为 ShadowGitSnapshotPort。工具代码不感知差异。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { SnapshotPort } from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts';

export interface FileBackupSnapshotOptions {
  dataDir: string;
  projectKey: string;
}

export class FileBackupSnapshot implements SnapshotPort {
  readonly backend = 'file_backup' as const;
  private readonly opts: FileBackupSnapshotOptions;

  constructor(opts: FileBackupSnapshotOptions) {
    this.opts = opts;
  }

  async isReady(workspaceRoot: string): Promise<boolean> {
    return this.opts.projectKey.length > 0 && workspaceRoot.length > 0;
  }

  async capture(
    reason: import('@shanhai/contracts').CheckpointReason,
    targets: string[],
    _meta?: Record<string, unknown>,
  ): Promise<import('@shanhai/contracts').CheckpointId> {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const id = `ckp_${ts}_${sha256Hex(targets.join('|')).slice(0, 8)}`;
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
