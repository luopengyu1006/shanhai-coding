// W6 mission 层：批量调度的就绪集与完成判定（纯逻辑）
//   依赖以 DAG 为准：任务的 deps 全部完成（CHANGELOG 已记录或本批次已通过）才可运行。

import type { MissionBacklog, SpecTask } from './types.ts';

export interface ReadyTaskOptions {
  /** 只跑某个阶段 */
  phase?: string | null;
  limit?: number;
}

/** 收集「已完成」集合：CHANGELOG 标记 done + 本批次已通过 */
export function completedTaskIds(
  backlog: MissionBacklog,
  batchCompleted: Iterable<string> = [],
): Set<string> {
  const done = new Set(backlog.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  for (const id of batchCompleted) done.add(id);
  return done;
}

/** 依赖已满足、尚未完成、可按 backlog 顺序执行的任务 */
export function readyTasks(
  backlog: MissionBacklog,
  completed: ReadonlySet<string>,
  opts: ReadyTaskOptions = {},
): SpecTask[] {
  const ready = backlog.tasks.filter((task) => {
    if (completed.has(task.id)) return false;
    if (opts.phase !== undefined && opts.phase !== null && task.phase !== opts.phase) {
      return false;
    }
    return task.deps.every((dep) => completed.has(dep));
  });
  const limit = opts.limit ?? 0;
  return limit > 0 ? ready.slice(0, limit) : ready;
}

/** 剩余未完成任务（用于判断批次是否结束 / 是否卡死） */
export function remainingTasks(
  backlog: MissionBacklog,
  completed: ReadonlySet<string>,
  phase: string | null = null,
): SpecTask[] {
  return backlog.tasks.filter(
    (task) => !completed.has(task.id) && (phase === null || task.phase === phase),
  );
}

/** 所有目标任务均完成 */
export function isBatchComplete(
  backlog: MissionBacklog,
  completed: ReadonlySet<string>,
  phase: string | null = null,
): boolean {
  return remainingTasks(backlog, completed, phase).length === 0;
}

/** 卡死检测：还有剩余任务但没有任何就绪任务 */
export function isBatchStuck(
  backlog: MissionBacklog,
  completed: ReadonlySet<string>,
  phase: string | null = null,
): boolean {
  const remaining = remainingTasks(backlog, completed, phase);
  if (remaining.length === 0) return false;
  return readyTasks(backlog, completed, { phase }).length === 0;
}
