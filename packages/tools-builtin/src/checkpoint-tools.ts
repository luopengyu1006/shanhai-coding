// SPEC §11.5 / §19 M5-04 — checkpoint_* 工具集
//   模型可主动操作快照的工具：
//     * checkpoint_create — 手动创建一个 checkpoint
//     * checkpoint_list   — 列出最近的 checkpoint
//     * checkpoint_restore — 回滚（全量或部分）
//     * checkpoint_diff   — 显示两个 checkpoint 或与 worktree 的 diff
//
// §11.5 写操作工具绝不允许裸写；restore 走 SnapshotPort.restore（受 §11.5 约束）。
// §3.2 DI：SnapshotPort 通过 ctx.services.snapshot 注入，避免直接依赖 @shanhai/guard 形成循环。
//
// 关键不变量：
//   1) backend === 'disabled' 时拒绝执行（§11.5 规范性）
//   2) restore 默认 dryRun=true 提示用户确认；显式 confirm=true 才真正回滚
//   3) restore 后由调用方负责索引失效重建（§19 M5-04 标注）

import {
  type Checkpoint,
  type CheckpointId,
  type CheckpointReason,
  err,
  type FileDiff,
  ok,
  type RestoreReport,
  type Result,
  type SnapshotPort,
  type Tool,
  ToolValidationError,
} from '@shanhai/contracts';
import { makeManifest } from './manifest.ts';

// ─── 1. SnapshotPortHandle（避免循环依赖）────────────
export interface CheckpointListItem {
  id: CheckpointId;
  reason: CheckpointReason;
  fileCount: number;
  sizeBytes: number;
  createdAt: string;
  message: string;
  meta: Record<string, unknown>;
}

export interface CheckpointDiffItem {
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  unifiedDiff?: string;
}

export interface SnapshotPortHandle {
  readonly backend: 'shadow_git' | 'file_backup' | 'disabled';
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

export function getSnapshotPort(ctx: {
  services: { snapshot: unknown };
}): SnapshotPortHandle | null {
  const p = ctx.services.snapshot;
  if (
    p &&
    typeof p === 'object' &&
    'capture' in p &&
    'restore' in p &&
    'list' in p &&
    'diff' in p &&
    'backend' in p
  ) {
    return p as SnapshotPortHandle;
  }
  return null;
}

// ─── 2. 工具输入输出类型 ──────────────────────────────
export interface CheckpointCreateInput {
  // 默认 'manual'
  reason?: CheckpointReason;
  // 默认空数组 = 整个 worktree（按实现语义）
  paths?: string[];
  // 用户可附 note
  note?: string;
}

export interface CheckpointCreateOutput {
  checkpointId: CheckpointId;
  backend: SnapshotPortHandle['backend'];
  reason: CheckpointReason;
  pathCount: number;
  createdAt: string;
}

export interface CheckpointListInput {
  // 默认 20
  limit?: number;
  // 可选过滤
  reason?: CheckpointReason[];
}

export interface CheckpointListOutput {
  backend: SnapshotPortHandle['backend'];
  count: number;
  checkpoints: Array<{
    id: CheckpointId;
    reason: CheckpointReason;
    fileCount: number;
    sizeBytes: number;
    createdAt: string;
    message: string;
  }>;
}

export interface CheckpointRestoreInput {
  checkpointId: CheckpointId;
  // 部分回滚：只回滚指定 paths；缺省 = 全量
  paths?: string[];
  // §11.5 默认 true：只报告将受影响的文件，不实际改 worktree
  dryRun?: boolean;
  // 二次确认（缺省 false）
  confirm?: boolean;
}

export interface CheckpointRestoreOutput {
  checkpointId: CheckpointId;
  // 实际被 restore 的文件列表（dryRun 时 = 计划列表）
  restoredPaths: string[];
  failedPaths: Array<{ path: string; reason: string }>;
  dryRun: boolean;
  // true = 已执行；false = 仅预览（dryRun=true 或 confirm=false）
  executed: boolean;
}

export interface CheckpointDiffInput {
  from: CheckpointId;
  // 缺省 = 与当前 worktree 比较
  to?: CheckpointId;
  // 可选过滤 path
  pathFilter?: string;
  // 是否包含 unified diff 文本（默认 false，避免大输出）
  includeUnified?: boolean;
}

export interface CheckpointDiffOutput {
  from: CheckpointId;
  to: CheckpointId | 'worktree';
  fileCount: number;
  totalAdditions: number;
  totalDeletions: number;
  files: Array<{
    path: string;
    changeType: 'added' | 'modified' | 'deleted' | 'renamed';
    additions: number;
    deletions: number;
    unifiedDiff?: string;
  }>;
}

// ─── 3. 工具定义 ─────────────────────────────────────

export const checkpointCreateTool: Tool<CheckpointCreateInput, CheckpointCreateOutput> = {
  manifest: makeManifest({
    name: 'checkpoint_create',
    title: 'Checkpoint Create',
    description: '手动创建一个 checkpoint（snapshot）',
    whenToUse: '进入高风险操作前；用户显式要求"留个回滚点"时',
    whenNotToUse: '普通编辑——系统已自动周期性 capture',
    permission: 'read',
    stages: ['implement', 'verify', 'cleanup'],
    tags: ['checkpoint', 'snapshot'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          enum: ['run_start', 'before_write_batch', 'before_dangerous', 'manual', 'periodic'],
        },
        paths: { type: 'array' },
        note: { type: 'string' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    return ok({
      ...(i['reason'] !== undefined ? { reason: i['reason'] as CheckpointReason } : {}),
      ...(i['paths'] !== undefined ? { paths: i['paths'] as string[] } : {}),
      ...(i['note'] !== undefined ? { note: i['note'] as string } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<CheckpointCreateOutput>> {
    const port = getSnapshotPort(ctx);
    if (!port) return err(new ToolValidationError({ message: 'snapshot port not available' }));
    if (port.backend === 'disabled')
      return err(new ToolValidationError({ message: 'snapshot disabled: no backend available' }));
    const ready = await port.isReady(ctx.workspaceRoot);
    if (!ready) return err(new ToolValidationError({ message: 'snapshot port not ready' }));
    const reason: CheckpointReason = input.reason ?? 'manual';
    const targets = input.paths ?? [];
    const meta: Record<string, unknown> = {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      toolCallId: ctx.toolCallId,
      ...(input.note ? { note: input.note } : {}),
    };
    try {
      const id = await port.capture(reason, targets, meta);
      return ok({
        checkpointId: id,
        backend: port.backend,
        reason,
        pathCount: targets.length,
        createdAt: new Date().toISOString(),
      });
    } catch (e) {
      return err(e as Error) as Result<CheckpointCreateOutput>;
    }
  },
};

export const checkpointListTool: Tool<CheckpointListInput, CheckpointListOutput> = {
  manifest: makeManifest({
    name: 'checkpoint_list',
    title: 'Checkpoint List',
    description: '列出最近的 checkpoint（snapshot 时间线）',
    whenToUse: '准备回滚前先看看有哪些 checkpoint 可选',
    permission: 'read',
    stages: ['verify', 'review', 'cleanup'],
    tags: ['checkpoint', 'snapshot'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
        reason: { type: 'array' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    return ok({
      ...(i['limit'] !== undefined ? { limit: i['limit'] as number } : {}),
      ...(i['reason'] !== undefined ? { reason: i['reason'] as CheckpointReason[] } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<CheckpointListOutput>> {
    const port = getSnapshotPort(ctx);
    if (!port) return err(new ToolValidationError({ message: 'snapshot port not available' }));
    if (port.backend === 'disabled')
      return err(new ToolValidationError({ message: 'snapshot disabled: no backend available' }));
    const ready = await port.isReady(ctx.workspaceRoot);
    if (!ready) return err(new ToolValidationError({ message: 'snapshot port not ready' }));
    const limit = input.limit ?? 20;
    try {
      const list = await port.list(ctx.workspaceRoot, limit);
      const filtered = input.reason ? list.filter((c) => input.reason?.includes(c.reason)) : list;
      return ok({
        backend: port.backend,
        count: filtered.length,
        checkpoints: filtered.map((c) => ({
          id: c.id,
          reason: c.reason,
          fileCount: c.fileCount,
          sizeBytes: c.sizeBytes,
          createdAt: c.createdAt,
          message: c.message,
        })),
      });
    } catch (e) {
      return err(e as Error) as Result<CheckpointListOutput>;
    }
  },
};

export const checkpointRestoreTool: Tool<CheckpointRestoreInput, CheckpointRestoreOutput> = {
  manifest: makeManifest({
    name: 'checkpoint_restore',
    title: 'Checkpoint Restore',
    description: '从 checkpoint 回滚（全量或部分）。默认 dryRun=true 只预览。',
    whenToUse: '用户要求"撤销" / "回滚到某次保存之前" / "恢复"',
    whenNotToUse: '只是想查看差异——用 checkpoint_diff',
    permission: 'destructive',
    stages: ['verify', 'review', 'cleanup'],
    tags: ['checkpoint', 'snapshot', 'rollback'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'medium' },
    schema: {
      type: 'object',
      required: ['checkpointId'],
      properties: {
        checkpointId: { type: 'string' },
        paths: { type: 'array' },
        dryRun: { type: 'boolean' },
        confirm: { type: 'boolean' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['checkpointId'] !== 'string')
      return err(new ToolValidationError({ message: 'checkpointId required' }));
    return ok({
      checkpointId: i['checkpointId'] as CheckpointId,
      ...(i['paths'] !== undefined ? { paths: i['paths'] as string[] } : {}),
      ...(i['dryRun'] !== undefined ? { dryRun: i['dryRun'] as boolean } : {}),
      ...(i['confirm'] !== undefined ? { confirm: i['confirm'] as boolean } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<CheckpointRestoreOutput>> {
    const port = getSnapshotPort(ctx);
    if (!port) return err(new ToolValidationError({ message: 'snapshot port not available' }));
    if (port.backend === 'disabled')
      return err(new ToolValidationError({ message: 'snapshot disabled: no backend available' }));
    const ready = await port.isReady(ctx.workspaceRoot);
    if (!ready) return err(new ToolValidationError({ message: 'snapshot port not ready' }));
    // §11.5 安全性：默认 dryRun=true，只在用户显式 confirm=true 时才真正回滚
    const dryRun = input.dryRun ?? true;
    const confirm = input.confirm ?? false;
    const executed = !dryRun && confirm;
    try {
      const report = await port.restore(input.checkpointId, {
        ...(input.paths ? { paths: input.paths } : {}),
        dryRun: !executed,
      });
      return ok({
        checkpointId: report.checkpointId,
        restoredPaths: report.restoredPaths,
        failedPaths: report.failedPaths,
        dryRun: report.dryRun,
        executed,
      });
    } catch (e) {
      return err(e as Error) as Result<CheckpointRestoreOutput>;
    }
  },
};

export const checkpointDiffTool: Tool<CheckpointDiffInput, CheckpointDiffOutput> = {
  manifest: makeManifest({
    name: 'checkpoint_diff',
    title: 'Checkpoint Diff',
    description: '查看 checkpoint 与 worktree（或两个 checkpoint）的差异',
    whenToUse: '决定是否回滚前先看 diff',
    whenNotToUse: '想要完整文本内容——直接 read_file',
    permission: 'read',
    stages: ['verify', 'review'],
    tags: ['checkpoint', 'snapshot', 'diff'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['from'],
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        pathFilter: { type: 'string' },
        includeUnified: { type: 'boolean' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['from'] !== 'string')
      return err(new ToolValidationError({ message: 'from required' }));
    return ok({
      from: i['from'] as CheckpointId,
      ...(i['to'] !== undefined ? { to: i['to'] as CheckpointId } : {}),
      ...(i['pathFilter'] !== undefined ? { pathFilter: i['pathFilter'] as string } : {}),
      ...(i['includeUnified'] !== undefined
        ? { includeUnified: i['includeUnified'] as boolean }
        : {}),
    });
  },
  async execute(input, ctx): Promise<Result<CheckpointDiffOutput>> {
    const port = getSnapshotPort(ctx);
    if (!port) return err(new ToolValidationError({ message: 'snapshot port not available' }));
    if (port.backend === 'disabled')
      return err(new ToolValidationError({ message: 'snapshot disabled: no backend available' }));
    const ready = await port.isReady(ctx.workspaceRoot);
    if (!ready) return err(new ToolValidationError({ message: 'snapshot port not ready' }));
    const to: CheckpointId | 'worktree' = input.to ?? 'worktree';
    try {
      const all = await port.diff(input.from, to, ctx.workspaceRoot);
      const pathFilter = input.pathFilter;
      const filtered = pathFilter ? all.filter((f) => f.path.includes(pathFilter)) : all;
      const includeUnified = input.includeUnified ?? false;
      let totalAdditions = 0;
      let totalDeletions = 0;
      const files = filtered.map((f) => {
        totalAdditions += f.additions;
        totalDeletions += f.deletions;
        return {
          path: f.path,
          changeType: f.changeType,
          additions: f.additions,
          deletions: f.deletions,
          ...(includeUnified && f.unifiedDiff ? { unifiedDiff: f.unifiedDiff } : {}),
        };
      });
      return ok({
        from: input.from,
        to,
        fileCount: files.length,
        totalAdditions,
        totalDeletions,
        files,
      });
    } catch (e) {
      return err(e as Error) as Result<CheckpointDiffOutput>;
    }
  },
};

// ─── 4. 集合 ────────────────────────────────────────
export const CHECKPOINT_TOOL_NAMES = [
  'checkpoint_create',
  'checkpoint_list',
  'checkpoint_restore',
  'checkpoint_diff',
] as const;

export const ALL_CHECKPOINT_TOOLS: readonly Tool[] = [
  checkpointCreateTool,
  checkpointListTool,
  checkpointRestoreTool,
  checkpointDiffTool,
];

// 抑制 unused 警告（保持类型扩展点）
export type _SnapshotPortUnused = SnapshotPort;
