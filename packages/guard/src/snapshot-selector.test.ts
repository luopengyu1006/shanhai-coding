// SPEC §11.5 / §19 M5-03 — SnapshotSelector 单测
//   覆盖：
//     1) shadowGit.enabled + isReady → ShadowGit 优先
//     2) shadowGit 不可用 → fileBackup 兜底
//     3) 两者皆不可用 → disabled
//     4) require() 在 disabled 状态下抛错
//     5) invalidate() 重新选择

import type { CheckpointId, RestoreReport, SnapshotPort } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createSnapshotSelector,
  type SnapshotBackendFactory,
  SnapshotSelector,
} from './snapshot-selector.ts';

function mkPort(backend: 'shadow_git' | 'file_backup' | 'disabled', ready = true): SnapshotPort {
  return {
    backend,
    async isReady() {
      return ready;
    },
    async capture() {
      return 'ckp_test' as CheckpointId;
    },
    async list() {
      return [];
    },
    async diff() {
      return [];
    },
    async restore(id: CheckpointId): Promise<RestoreReport> {
      return {
        checkpointId: id,
        restoredPaths: [],
        failedPaths: [],
        dryRun: false,
      };
    },
  };
}

describe('SnapshotSelector — §11.5 端口选择', () => {
  it('shadowGit.enabled + isReady=true → shadow_git 优先', async () => {
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => mkPort('shadow_git', true),
      createFileBackup: () => mkPort('file_backup', true),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: { shadowGit: { enabled: true }, fileBackup: { dataDir: '/d', projectKey: 'p' } },
      factory,
    });
    const r = await s.select();
    expect(r.backend).toBe('shadow_git');
    expect(r.reason).toBe('shadow_git_ready');
  });

  it('shadowGit.enabled 但 isReady=false → fileBackup 兜底', async () => {
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => mkPort('shadow_git', false),
      createFileBackup: () => mkPort('file_backup', true),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: { shadowGit: { enabled: true }, fileBackup: { dataDir: '/d', projectKey: 'p' } },
      factory,
    });
    const r = await s.select();
    expect(r.backend).toBe('file_backup');
    expect(r.reason).toBe('shadow_git_not_ready');
  });

  it('shadowGit 未配置 → fileBackup', async () => {
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => null,
      createFileBackup: () => mkPort('file_backup', true),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: { fileBackup: { dataDir: '/d', projectKey: 'p' } },
      factory,
    });
    const r = await s.select();
    expect(r.backend).toBe('file_backup');
  });

  it('两者皆不可用 → disabled', async () => {
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => null,
      createFileBackup: () => mkPort('file_backup', false),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: { fileBackup: { dataDir: '/d', projectKey: 'p' } },
      factory,
    });
    const r = await s.select();
    expect(r.backend).toBe('disabled');
    expect(r.reason).toBe('no_backend_available');
  });

  it('disabled 状态下 require() 抛错', async () => {
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => null,
      createFileBackup: () => mkPort('file_backup', false),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: { fileBackup: { dataDir: '/d', projectKey: 'p' } },
      factory,
    });
    await expect(s.require()).rejects.toThrow(/snapshot required but disabled/);
  });

  it('cached：重复 select 不重新探测', async () => {
    let count = 0;
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => {
        count++;
        return mkPort('shadow_git', true);
      },
      createFileBackup: () => mkPort('file_backup', true),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: { shadowGit: { enabled: true } },
      factory,
    });
    await s.select();
    await s.select();
    expect(count).toBe(1);
  });

  it('invalidate 强制重选', async () => {
    let count = 0;
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => {
        count++;
        return mkPort('shadow_git', true);
      },
      createFileBackup: () => mkPort('file_backup', true),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: { shadowGit: { enabled: true } },
      factory,
    });
    await s.select();
    s.invalidate();
    await s.select();
    expect(count).toBe(2);
  });

  it('createSnapshotSelector 工厂', () => {
    const s = createSnapshotSelector({
      workspaceRoot: '/ws',
      config: { fileBackup: { dataDir: '/d', projectKey: 'p' } },
    });
    expect(s).toBeInstanceOf(SnapshotSelector);
  });

  it('workspace() 返回构造时 workspaceRoot', () => {
    const s = new SnapshotSelector({
      workspaceRoot: '/my/ws',
      config: {},
    });
    expect(s.workspace()).toBe('/my/ws');
  });
});
