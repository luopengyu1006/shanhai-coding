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

describe('SnapshotSelector — §11.5 / §19 M5-03 验收实证', () => {
  // M5-03 验收第 4 条：首次 init 期间写操作安全
  //   isReady()=false 时，pipeline 端（tool-pipeline.ts:152）跳过 capture，
  //   写工具仍正常返回；这里验证 selector 不抛错、不阻塞调用方。
  it('disabled 状态下 select() 不抛错（init 期间可观测）', async () => {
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
    // §11.5 规则 4：disabled 状态本身不抛，仅 require() 时抛（拒绝裸写）
    expect(() => r.port).not.toThrow();
  });

  // M5-03 验收第 5 条：切换过程无需改动任何工具代码
  //   同一 Selector + 同一后端接口，shadow_git ↔ file_backup 切换
  //   仅通过工厂差异即可，调用方（pipeline / orchestrator）不需感知
  it('shadow_git ↔ file_backup 切换调用方无感', async () => {
    let phase: 'shadow' | 'file' = 'shadow';
    const factory: SnapshotBackendFactory = {
      createShadowGit: () => (phase === 'shadow' ? mkPort('shadow_git', true) : null),
      createFileBackup: () => mkPort('file_backup', true),
    };
    const s = new SnapshotSelector({
      workspaceRoot: '/ws',
      config: {
        shadowGit: { enabled: true },
        fileBackup: { dataDir: '/d', projectKey: 'p' },
      },
      factory,
    });

    // 阶段 1：shadow_git
    const r1 = await s.select();
    expect(r1.backend).toBe('shadow_git');

    // 阶段 2：影子仓库不可写（模拟 userData 满 / fs read-only）→ 回落 file_backup
    phase = 'file';
    s.invalidate();
    const r2 = await s.select();
    expect(r2.backend).toBe('file_backup');

    // 两阶段暴露的 port 都是 SnapshotPort（同一接口），调用方调用方式不变
    expect(typeof r1.port.isReady).toBe('function');
    expect(typeof r2.port.isReady).toBe('function');
    expect(typeof r1.port.capture).toBe('function');
    expect(typeof r2.port.capture).toBe('function');
  });

  // 验收回归：写工具 pipeline 端在 backend=disabled 时不抛、不裸写
  //   （语义：pipeline 调用 capture 前先 isReady=false → return undefined，不调 capture）
  it('disabled 端口的 capture 抛「snapshot disabled」以防止裸写', async () => {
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
    // §11.5：写工具 pipeline 端按 isReady() 判定；万一绕过 isReady 直接 capture，
    //   disabled 端口必须抛错（绝不裸写）。
    await expect(r.port.capture('before_write_batch', ['/tmp/x'])).rejects.toThrow(
      /snapshot disabled/,
    );
  });
});
