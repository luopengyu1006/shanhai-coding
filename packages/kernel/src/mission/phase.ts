// W5 mission 层：阶段进度与阶段门禁（纯逻辑）
//   阶段门禁语义：某阶段所有任务完成后，必须在进入下一阶段前通过一次「全量 gate」。
//   gate 命令来自 mission 配置（phaseGates），未配置则记录为 skipped（不臆造命令）。

import type { MissionBacklog, MissionPhase } from './types.ts';

export type PhaseGateStatus = 'pending' | 'passed' | 'failed' | 'skipped';

export interface PhaseProgress {
  phase: string;
  title: string;
  total: number;
  done: number;
  pending: number;
  /** 所有任务均已完成 */
  closed: boolean;
  /** 下一个还有未完成任务的阶段 id；没有则 null */
  nextPhase: string | null;
}

export function computePhaseProgress(backlog: MissionBacklog): PhaseProgress[] {
  const byId = new Map(backlog.tasks.map((t) => [t.id, t]));
  const progresses = backlog.phases.map((phase) => {
    const tasks = phase.tasks.map((id) => byId.get(id)).filter((t) => t !== undefined);
    const done = tasks.filter((t) => t.status === 'done').length;
    return {
      phase: phase.id,
      title: phase.title,
      total: tasks.length,
      done,
      pending: tasks.length - done,
      closed: tasks.length > 0 && done === tasks.length,
      nextPhase: null as string | null,
    };
  });
  for (let i = 0; i < progresses.length; i += 1) {
    const current = progresses[i];
    if (current === undefined) continue;
    const next = progresses.slice(i + 1).find((p) => p.pending > 0);
    current.nextPhase = next?.phase ?? null;
  }
  return progresses;
}

/** 阶段是否会在指定任务完成后闭环（该任务尚未写入 backlog 状态时使用） */
export function isPhaseClosedWith(
  backlog: MissionBacklog,
  phase: string,
  completedTaskId: string,
): boolean {
  const phaseDef = backlog.phases.find((p) => p.id === phase);
  if (phaseDef === undefined || phaseDef.tasks.length === 0) return false;
  const byId = new Map(backlog.tasks.map((t) => [t.id, t]));
  return phaseDef.tasks.every((id) => id === completedTaskId || byId.get(id)?.status === 'done');
}

/** 阶段 id → gate 命令；支持 `*` 作为所有阶段的默认 */
export function resolvePhaseGateCommands(
  gates: Readonly<Record<string, readonly string[]>> | null | undefined,
  phase: string,
): string[] {
  if (gates === null || gates === undefined) return [];
  const specific = gates[phase];
  if (specific !== undefined) return [...specific];
  const fallback = gates['*'];
  return fallback !== undefined ? [...fallback] : [];
}

export function phaseOf(phases: readonly MissionPhase[], phaseId: string): MissionPhase | null {
  return phases.find((p) => p.id === phaseId) ?? null;
}
