// SPEC §11.5 / §19 M5-02 — 快照时机接入
//   §11.5 触发时机（规范性）：
//     1) run_start        — run 启动时
//     2) before_write_batch — 写批次前（M1-13 pipeline 已实现）
//     3) before_dangerous — 危险工具调用前
//     4) periodic         — 周期（每 N 轮）
//     5) manual           — 用户显式触发
//
// 关键不变量：
//   1) snapshot.isReady() == false → 静默跳过（不阻塞主循环）
//   2) 各时机独立 fire-and-forget（snapshot.capture 异步，错误记 telemetry）
//   3) write/dangerous 工具的 capture 由 ToolPipeline 在 before_write_batch 完成；
//      本模块负责 run_start / periodic / manual 三个时机
//   4) §11.5：写操作工具绝不裸写——本模块只记录不阻断
//
// §3.2 DI：纯运行时 + SnapshotPort 注入

import type { CheckpointId, IsoTimestamp, RunId, SessionId } from '@shanhai/contracts';

// ─── 1. 端口契约（与 contracts.SnapshotPort 同形 duck-type）──
export interface SnapshotPortLike {
  readonly backend: 'shadow_git' | 'file_backup' | 'disabled';
  isReady(workspaceRoot: string): Promise<boolean>;
  capture(
    reason: import('@shanhai/contracts').CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<CheckpointId>;
}

// ─── 2. 配置 ─────────────────────────────────────────
export interface SnapshotTimingOptions {
  // 周期触发：每 N 轮（默认 5）
  periodicEveryTurns?: number;
  // 周期触发的 targets（默认空）
  periodicTargets?: string[];
  // run_start 时是否立即 capture（默认 true）
  captureOnRunStart?: boolean;
  // run_start 的 targets（默认空数组）
  runStartTargets?: string[];
  // 异常回调（用于 §15.3 telemetry）
  onError?: (info: { phase: SnapshotTrigger; error: Error; at: IsoTimestamp }) => void;
  // 成功回调（用于 UI 实时反馈 + telemetry）
  onCaptured?: (info: {
    phase: SnapshotTrigger;
    checkpointId: CheckpointId;
    at: IsoTimestamp;
  }) => void;
}

// ─── 3. Scheduler ─────────────────────────────────────
export interface RunSnapshotContext {
  sessionId: SessionId;
  runId: RunId;
  workspaceRoot: string;
  projectKey?: string;
}

export class SnapshotTimingScheduler {
  private readonly snapshot: SnapshotPortLike;
  private readonly opts: {
    periodicEveryTurns: number;
    captureOnRunStart: boolean;
    periodicTargets: string[];
    runStartTargets: string[];
    onError?: SnapshotTimingOptions['onError'];
    onCaptured?: SnapshotTimingOptions['onCaptured'];
  };
  // 每个 run 的 turn 计数（独立 key by runId）
  private readonly turnCounters = new Map<RunId, number>();
  // 每个 run 的 last checkpoint 跟踪（防止连续触发）
  private readonly lastCheckpointByRun = new Map<RunId, CheckpointId>();

  constructor(snapshot: SnapshotPortLike, opts: SnapshotTimingOptions = {}) {
    this.snapshot = snapshot;
    this.opts = {
      periodicEveryTurns: opts.periodicEveryTurns ?? 5,
      captureOnRunStart: opts.captureOnRunStart ?? true,
      periodicTargets: opts.periodicTargets ?? [],
      runStartTargets: opts.runStartTargets ?? [],
      onError: opts.onError,
      onCaptured: opts.onCaptured,
    };
  }

  // §11.5 / M5-02 run_start 时机
  async onRunStart(ctx: RunSnapshotContext): Promise<CheckpointId | null> {
    this.turnCounters.set(ctx.runId, 0);
    if (!this.opts.captureOnRunStart) return null;
    return this.capture('run_start', ctx, this.opts.runStartTargets, {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
    });
  }

  // §11.5 / M5-02 periodic 时机（每 N 轮调用）
  async onTurnComplete(ctx: RunSnapshotContext): Promise<CheckpointId | null> {
    const count = (this.turnCounters.get(ctx.runId) ?? 0) + 1;
    this.turnCounters.set(ctx.runId, count);
    if (this.opts.periodicEveryTurns <= 0) return null;
    if (count % this.opts.periodicEveryTurns !== 0) return null;
    return this.capture('periodic', ctx, this.opts.periodicTargets, {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      turnIndex: count,
    });
  }

  // §11.5 / M5-02 before_dangerous 时机（危险工具调用前）
  async onDangerousTool(ctx: RunSnapshotContext, targets: string[]): Promise<CheckpointId | null> {
    return this.capture('before_dangerous', ctx, targets, {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      reason: 'dangerous_tool',
    });
  }

  // §11.5 / M5-02 manual 时机（用户显式触发）
  async manual(ctx: RunSnapshotContext, targets: string[]): Promise<CheckpointId | null> {
    return this.capture('manual', ctx, targets, {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      reason: 'user_explicit',
    });
  }

  // §11.5 收尾：run 结束时清理计数
  onRunEnd(runId: RunId): void {
    this.turnCounters.delete(runId);
    this.lastCheckpointByRun.delete(runId);
  }

  // ─── 4. 内部 capture ─────────────────────────────
  private async capture(
    phase: SnapshotTrigger,
    ctx: RunSnapshotContext,
    targets: string[],
    meta: Record<string, unknown>,
  ): Promise<CheckpointId | null> {
    try {
      const ready = await this.snapshot.isReady(ctx.workspaceRoot);
      if (!ready) return null;
      if (targets.length === 0) {
        // 没目标时仍 capture 一个空snapshot（保留事件链）
      }
      const at = new Date().toISOString() as IsoTimestamp;
      const fullMeta = {
        ...meta,
        phase,
        capturedAt: at,
        ...(ctx.projectKey ? { projectKey: ctx.projectKey } : {}),
      };
      const id = await this.snapshot.capture(phase, targets, fullMeta);
      this.lastCheckpointByRun.set(ctx.runId, id);
      this.opts.onCaptured?.({ phase, checkpointId: id, at });
      return id;
    } catch (e) {
      const at = new Date().toISOString() as IsoTimestamp;
      this.opts.onError?.({ phase, error: e as Error, at });
      return null;
    }
  }

  // ─── 5. 状态查询 ─────────────────────────────────
  getLastCheckpoint(runId: RunId): CheckpointId | undefined {
    return this.lastCheckpointByRun.get(runId);
  }

  getTurnCount(runId: RunId): number {
    return this.turnCounters.get(runId) ?? 0;
  }
}

// ─── 6. 工厂 ─────────────────────────────────────────
export function createSnapshotTimingScheduler(
  snapshot: SnapshotPortLike,
  opts?: SnapshotTimingOptions,
): SnapshotTimingScheduler {
  return new SnapshotTimingScheduler(snapshot, opts);
}

// ─── 7. §11.5 / M5-02 各时机的语义约定 ──────────────────
export const SNAPSHOT_TRIGGERS = [
  'run_start',
  'before_write_batch',
  'before_dangerous',
  'periodic',
  'manual',
] as const;
export type SnapshotTrigger = (typeof SNAPSHOT_TRIGGERS)[number];
