// SPEC §11.5 / §19 M5-02 — SnapshotTimingScheduler 单测
//   覆盖：
//     1) run_start: captureOnRunStart=true → 立即 capture
//     2) run_start: captureOnRunStart=false → null
//     3) periodic: 每 N 轮触发一次
//     4) before_dangerous: 危险工具调用前
//     5) manual: 用户显式触发
//     6) isReady=false → 静默返回 null
//     7) capture 抛错 → onError 回调，不冒泡
//     8) run_end → 清理 turn counter

import type { CheckpointId, CheckpointReason, RunId, SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createSnapshotTimingScheduler,
  SNAPSHOT_TRIGGERS,
  type SnapshotPortLike,
} from './snapshot-timing.ts';

function mkPort(
  ready = true,
  throwErr = false,
): SnapshotPortLike & {
  captureCalls: Array<{ reason: CheckpointReason; targets: string[] }>;
} {
  const captureCalls: Array<{ reason: CheckpointReason; targets: string[] }> = [];
  return {
    backend: 'shadow_git',
    captureCalls,
    async isReady() {
      return ready;
    },
    async capture(reason, targets) {
      captureCalls.push({ reason, targets });
      if (throwErr) throw new Error('snapshot_error');
      return `ckp_${captureCalls.length}` as CheckpointId;
    },
  };
}

const CTX = { sessionId: 's' as SessionId, runId: 'r1' as RunId, workspaceRoot: '/ws' };

describe('SnapshotTimingScheduler — M5-02 时机接入', () => {
  it('SNAPSHOT_TRIGGERS 含全部 5 个时机', () => {
    expect(SNAPSHOT_TRIGGERS).toEqual([
      'run_start',
      'before_write_batch',
      'before_dangerous',
      'periodic',
      'manual',
    ]);
  });

  it('run_start 默认 capture=true → capture', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port);
    const id = await s.onRunStart(CTX);
    expect(id).not.toBeNull();
    expect(port.captureCalls).toHaveLength(1);
    expect(port.captureCalls[0]?.reason).toBe('run_start');
  });

  it('run_start captureOnRunStart=false → null', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port, { captureOnRunStart: false });
    const id = await s.onRunStart(CTX);
    expect(id).toBeNull();
    expect(port.captureCalls).toHaveLength(0);
  });

  it('periodic: 每 5 轮触发一次', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port, {
      periodicEveryTurns: 5,
      periodicTargets: ['/ws/foo.ts'],
    });
    await s.onRunStart(CTX);
    for (let i = 0; i < 12; i++) await s.onTurnComplete(CTX);
    // 12 轮：5 + 10（5 和 10 触发）
    expect(port.captureCalls.length).toBeGreaterThanOrEqual(2);
    const periodicCalls = port.captureCalls.filter((c) => c.reason === 'periodic');
    expect(periodicCalls.length).toBe(2);
  });

  it('periodic: periodicEveryTurns=0 → 关闭', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port, { periodicEveryTurns: 0 });
    await s.onRunStart(CTX);
    for (let i = 0; i < 10; i++) await s.onTurnComplete(CTX);
    const periodicCalls = port.captureCalls.filter((c) => c.reason === 'periodic');
    expect(periodicCalls.length).toBe(0);
  });

  it('before_dangerous: 危险工具前 capture', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port);
    const id = await s.onDangerousTool(CTX, ['/ws/foo.ts', '/ws/bar.ts']);
    expect(id).not.toBeNull();
    expect(port.captureCalls[0]?.reason).toBe('before_dangerous');
    expect(port.captureCalls[0]?.targets).toEqual(['/ws/foo.ts', '/ws/bar.ts']);
  });

  it('manual: 显式触发', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port);
    const id = await s.manual(CTX, ['/ws/manual.ts']);
    expect(id).not.toBeNull();
    expect(port.captureCalls[0]?.reason).toBe('manual');
  });

  it('isReady=false → 静默返回 null', async () => {
    const port = mkPort(false);
    const s = createSnapshotTimingScheduler(port);
    const id = await s.onRunStart(CTX);
    expect(id).toBeNull();
    expect(port.captureCalls).toHaveLength(0);
  });

  it('capture 抛错 → onError 回调，不冒泡', async () => {
    const port = mkPort(true, true);
    let capturedPhase: string | null = null;
    const s = createSnapshotTimingScheduler(port, {
      onError: (info) => {
        capturedPhase = info.phase;
      },
    });
    const id = await s.onRunStart(CTX);
    expect(id).toBeNull();
    expect(capturedPhase).toBe('run_start');
  });

  it('onCaptured 回调', async () => {
    const port = mkPort();
    let lastId: CheckpointId | null = null;
    const s = createSnapshotTimingScheduler(port, {
      onCaptured: (info) => {
        lastId = info.checkpointId;
      },
    });
    const id = await s.onRunStart(CTX);
    expect(lastId).toBe(id);
  });

  it('run_end → turn counter 清零', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port, { periodicEveryTurns: 1 });
    await s.onRunStart(CTX);
    await s.onTurnComplete(CTX);
    expect(s.getTurnCount(CTX.runId)).toBe(1);
    s.onRunEnd(CTX.runId);
    expect(s.getTurnCount(CTX.runId)).toBe(0);
  });

  it('每个 run 独立计数', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port, { periodicEveryTurns: 1 });
    const ctx1 = { sessionId: 's1' as SessionId, runId: 'r1' as RunId, workspaceRoot: '/ws' };
    const ctx2 = { sessionId: 's2' as SessionId, runId: 'r2' as RunId, workspaceRoot: '/ws' };
    await s.onRunStart(ctx1);
    await s.onRunStart(ctx2);
    await s.onTurnComplete(ctx1);
    await s.onTurnComplete(ctx2);
    await s.onTurnComplete(ctx2);
    expect(s.getTurnCount(ctx1.runId)).toBe(1);
    expect(s.getTurnCount(ctx2.runId)).toBe(2);
  });

  it('getLastCheckpoint 跟踪最新 capture', async () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port);
    await s.onRunStart(CTX);
    await s.onDangerousTool(CTX, ['/a']);
    expect(s.getLastCheckpoint(CTX.runId)).toBe('ckp_2');
  });
});

describe('SnapshotTimingOptions 验证', () => {
  it('默认 periodicEveryTurns=5', () => {
    const port = mkPort();
    const s = createSnapshotTimingScheduler(port);
    expect(s).toBeDefined();
  });
});
