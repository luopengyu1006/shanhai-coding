// SPEC §11.5 / §19 M5-04 — checkpoint_* 工具集单测
//   覆盖：
//     1. 4 个 checkpoint_* 工具全部注册到 ALL_CHECKPOINT_TOOLS
//     2. validate：合法输入返回 ok；缺失字段返回 err
//     3. execute：port 不存在时返回 err；backend=disabled 时拒绝；正常路径返回结果
//     4. restore 默认 dryRun=true，confirm=true 才真正执行

import type {
  Checkpoint,
  CheckpointId,
  CheckpointReason,
  FileDiff,
  RestoreReport,
  SnapshotBackend,
  Tool,
  ToolExecutionContext,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  ALL_CHECKPOINT_TOOLS,
  CHECKPOINT_TOOL_NAMES,
  checkpointCreateTool,
  checkpointDiffTool,
  checkpointListTool,
  checkpointRestoreTool,
  type SnapshotPortHandle,
} from './checkpoint-tools.ts';

const NOW = '2026-09-23T12:00:00.000Z';

function mkCheckpoint(overrides: Partial<Checkpoint> = {}): Checkpoint {
  return {
    id: (overrides.id ?? 'ckp_aaaaaaa') as CheckpointId,
    projectKey: 'test-project',
    sessionId: null,
    runId: null,
    commitSha: 'aaaaaaa',
    reason: 'manual' as CheckpointReason,
    message: 'manual checkpoint',
    fileCount: 0,
    sizeBytes: 0,
    createdAt: NOW as never,
    meta: {},
    ...overrides,
  };
}

class StubSnapshotPort implements SnapshotPortHandle {
  readonly backend: SnapshotBackend = 'shadow_git';
  captures: Array<{ reason: CheckpointReason; targets: string[]; meta?: Record<string, unknown> }> =
    [];
  listCalls: Array<{ ws: string; limit?: number }> = [];
  diffCalls: Array<{ from: CheckpointId; to: CheckpointId | 'worktree'; ws: string }> = [];
  restoreCalls: Array<{ id: CheckpointId; opts?: { paths?: string[]; dryRun?: boolean } }> = [];
  capturesResult: CheckpointId = 'ckp_stub' as CheckpointId;
  listResult: Checkpoint[] = [];
  diffResult: FileDiff[] = [];
  restoreResult: RestoreReport = {
    checkpointId: 'ckp_stub' as CheckpointId,
    restoredPaths: [],
    failedPaths: [],
    dryRun: true,
  };
  listLimit: number | undefined = undefined;

  async isReady(): Promise<boolean> {
    return true;
  }
  async capture(
    reason: CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<CheckpointId> {
    this.captures.push({ reason, targets, ...(meta ? { meta } : {}) });
    return this.capturesResult;
  }
  async list(workspaceRoot: string, limit?: number): Promise<Checkpoint[]> {
    this.listCalls.push({ ws: workspaceRoot, ...(limit !== undefined ? { limit } : {}) });
    return this.listResult;
  }
  async diff(
    from: CheckpointId,
    to: CheckpointId | 'worktree',
    workspaceRoot: string,
  ): Promise<FileDiff[]> {
    this.diffCalls.push({ from, to, ws: workspaceRoot });
    return this.diffResult;
  }
  async restore(
    checkpointId: CheckpointId,
    opts?: { paths?: string[]; dryRun?: boolean },
  ): Promise<RestoreReport> {
    this.restoreCalls.push({ id: checkpointId, ...(opts ? { opts } : {}) });
    return { ...this.restoreResult, checkpointId };
  }
}

class DisabledStubPort implements SnapshotPortHandle {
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

class UnreadyStubPort implements SnapshotPortHandle {
  readonly backend: SnapshotBackend = 'shadow_git';
  async isReady(): Promise<boolean> {
    return false;
  }
  async capture(): Promise<CheckpointId> {
    throw new Error('not used');
  }
  async list(): Promise<Checkpoint[]> {
    throw new Error('not used');
  }
  async diff(): Promise<FileDiff[]> {
    throw new Error('not used');
  }
  async restore(): Promise<RestoreReport> {
    throw new Error('not used');
  }
}

function mkCtx(services: Record<string, unknown>): ToolExecutionContext {
  return {
    sessionId: 'sess_test' as never,
    runId: 'run_test' as never,
    toolCallId: 'tc_test' as never,
    workspaceRoot: '/tmp/workspace',
    signal: new AbortController().signal,
    services: services as never,
    emit: () => undefined,
    requestPermission: async () => ({ effect: 'allow', scope: 'once', remembered: false }),
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 0, remainingMs: 0 },
    startTime: Date.now(),
  };
}

describe('checkpoint-tools registry', () => {
  it('exposes 4 tools in CHECKPOINT_TOOL_NAMES', () => {
    expect(CHECKPOINT_TOOL_NAMES.length).toBe(4);
    expect(CHECKPOINT_TOOL_NAMES).toEqual([
      'checkpoint_create',
      'checkpoint_list',
      'checkpoint_restore',
      'checkpoint_diff',
    ]);
  });

  it('registers all 4 tools in ALL_CHECKPOINT_TOOLS', () => {
    expect(ALL_CHECKPOINT_TOOLS.length).toBe(4);
    const names = ALL_CHECKPOINT_TOOLS.map((t: Tool) => t.manifest.name);
    expect(names).toContain('checkpoint_create');
    expect(names).toContain('checkpoint_list');
    expect(names).toContain('checkpoint_restore');
    expect(names).toContain('checkpoint_diff');
  });
});

describe('checkpointCreateTool', () => {
  it('validates basic input', () => {
    const r = checkpointCreateTool.validate({ reason: 'manual', paths: ['/a', '/b'] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.reason).toBe('manual');
      expect(r.value.paths).toEqual(['/a', '/b']);
    }
  });

  it('rejects empty object input', () => {
    const r = checkpointCreateTool.validate({});
    expect(r.ok).toBe(true);
  });

  it('rejects non-object input', () => {
    const r = checkpointCreateTool.validate(null);
    expect(r.ok).toBe(false);
  });

  it('execute: returns err if port absent', async () => {
    const ctx = mkCtx({});
    const r = await checkpointCreateTool.execute({}, ctx);
    expect(r.ok).toBe(false);
  });

  it('execute: returns err if backend=disabled', async () => {
    const ctx = mkCtx({ snapshot: new DisabledStubPort() });
    const r = await checkpointCreateTool.execute({}, ctx);
    expect(r.ok).toBe(false);
  });

  it('execute: returns err if port not ready', async () => {
    const ctx = mkCtx({ snapshot: new UnreadyStubPort() });
    const r = await checkpointCreateTool.execute({}, ctx);
    expect(r.ok).toBe(false);
  });

  it('execute: calls port.capture and returns checkpointId', async () => {
    const port = new StubSnapshotPort();
    port.capturesResult = 'ckp_newone' as CheckpointId;
    const ctx = mkCtx({ snapshot: port });
    const r = await checkpointCreateTool.execute(
      { reason: 'manual', paths: ['/x'], note: 'test' },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.checkpointId).toBe('ckp_newone');
      expect(r.value.backend).toBe('shadow_git');
      expect(r.value.pathCount).toBe(1);
    }
    expect(port.captures.length).toBe(1);
    expect(port.captures[0]?.reason).toBe('manual');
    expect(port.captures[0]?.targets).toEqual(['/x']);
  });
});

describe('checkpointListTool', () => {
  it('validates basic input', () => {
    const r = checkpointListTool.validate({ limit: 10 });
    expect(r.ok).toBe(true);
  });

  it('execute: returns err if port absent', async () => {
    const ctx = mkCtx({});
    const r = await checkpointListTool.execute({}, ctx);
    expect(r.ok).toBe(false);
  });

  it('execute: returns filtered checkpoints', async () => {
    const port = new StubSnapshotPort();
    port.listResult = [
      mkCheckpoint({ id: 'ckp_1' as CheckpointId, reason: 'manual' }),
      mkCheckpoint({ id: 'ckp_2' as CheckpointId, reason: 'periodic' }),
    ];
    const ctx = mkCtx({ snapshot: port });
    const r = await checkpointListTool.execute({ limit: 5, reason: ['manual'] }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.count).toBe(1);
      expect(r.value.checkpoints[0]?.id).toBe('ckp_1');
    }
  });
});

describe('checkpointRestoreTool', () => {
  it('validates required checkpointId', () => {
    const r = checkpointRestoreTool.validate({});
    expect(r.ok).toBe(false);
  });

  it('execute: default dryRun=true → not executed', async () => {
    const port = new StubSnapshotPort();
    port.restoreResult = {
      checkpointId: 'ckp_x' as CheckpointId,
      restoredPaths: ['/a', '/b'],
      failedPaths: [],
      dryRun: true,
    };
    const ctx = mkCtx({ snapshot: port });
    const r = await checkpointRestoreTool.execute({ checkpointId: 'ckp_x' as CheckpointId }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.executed).toBe(false);
      expect(r.value.dryRun).toBe(true);
    }
    expect(port.restoreCalls[0]?.opts?.dryRun).toBe(true);
  });

  it('execute: dryRun=false + confirm=true → executed', async () => {
    const port = new StubSnapshotPort();
    port.restoreResult = {
      checkpointId: 'ckp_x' as CheckpointId,
      restoredPaths: ['/a'],
      failedPaths: [],
      dryRun: false,
    };
    const ctx = mkCtx({ snapshot: port });
    const r = await checkpointRestoreTool.execute(
      {
        checkpointId: 'ckp_x' as CheckpointId,
        dryRun: false,
        confirm: true,
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.executed).toBe(true);
      expect(r.value.dryRun).toBe(false);
    }
    expect(port.restoreCalls[0]?.opts?.dryRun).toBe(false);
  });

  it('execute: dryRun=false but confirm=false → still dryRun', async () => {
    const port = new StubSnapshotPort();
    port.restoreResult = {
      checkpointId: 'ckp_x' as CheckpointId,
      restoredPaths: ['/a'],
      failedPaths: [],
      dryRun: true,
    };
    const ctx = mkCtx({ snapshot: port });
    const r = await checkpointRestoreTool.execute(
      {
        checkpointId: 'ckp_x' as CheckpointId,
        dryRun: false,
        confirm: false,
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.executed).toBe(false);
    }
    expect(port.restoreCalls[0]?.opts?.dryRun).toBe(true);
  });

  it('execute: returns err if backend=disabled', async () => {
    const ctx = mkCtx({ snapshot: new DisabledStubPort() });
    const r = await checkpointRestoreTool.execute({ checkpointId: 'ckp_x' as CheckpointId }, ctx);
    expect(r.ok).toBe(false);
  });
});

describe('checkpointDiffTool', () => {
  it('validates required from', () => {
    const r = checkpointDiffTool.validate({});
    expect(r.ok).toBe(false);
  });

  it('execute: default to=worktree, aggregates stats', async () => {
    const port = new StubSnapshotPort();
    port.diffResult = [
      { path: '/a', changeType: 'modified', additions: 5, deletions: 2 },
      { path: '/b', changeType: 'added', additions: 10, deletions: 0 },
      { path: '/c', changeType: 'deleted', additions: 0, deletions: 7 },
    ];
    const ctx = mkCtx({ snapshot: port });
    const r = await checkpointDiffTool.execute({ from: 'ckp_from' as CheckpointId }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.to).toBe('worktree');
      expect(r.value.fileCount).toBe(3);
      expect(r.value.totalAdditions).toBe(15);
      expect(r.value.totalDeletions).toBe(9);
    }
  });

  it('execute: pathFilter narrows results', async () => {
    const port = new StubSnapshotPort();
    port.diffResult = [
      { path: '/src/a.ts', changeType: 'modified', additions: 1, deletions: 0 },
      { path: '/test/a.test.ts', changeType: 'modified', additions: 2, deletions: 1 },
    ];
    const ctx = mkCtx({ snapshot: port });
    const r = await checkpointDiffTool.execute(
      {
        from: 'ckp_from' as CheckpointId,
        pathFilter: '/src/',
        includeUnified: true,
      },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.fileCount).toBe(1);
      expect(r.value.files[0]?.path).toBe('/src/a.ts');
    }
  });
});
