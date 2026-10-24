// W6 mission 层：批量调度单测

import { describe, expect, it } from 'vitest';
import {
  completedTaskIds,
  isBatchComplete,
  isBatchStuck,
  readyTasks,
  remainingTasks,
} from './batch.ts';
import type { MissionBacklog, SpecTask } from './types.ts';

function task(id: string, phase: string, deps: string[], status: 'done' | 'pending'): SpecTask {
  return {
    id,
    phase,
    phaseTitle: `阶段 ${phase}`,
    deps,
    deliverablesRaw: '',
    deliverables: [],
    acceptanceRaw: '',
    acceptanceCommands: [],
    dodLevel: 'S',
    status,
    specLine: 1,
  };
}

function backlog(tasks: SpecTask[]): MissionBacklog {
  return {
    schemaVersion: '1',
    generatedAt: '2026-10-24T00:00:00.000Z',
    spec: { file: 'SPEC.md', version: '1.0', hash: 'h' },
    decisions: null,
    changelog: null,
    phases: [
      { id: 'A', title: 'A', tasks: tasks.filter((t) => t.phase === 'A').map((t) => t.id) },
      { id: 'B', title: 'B', tasks: tasks.filter((t) => t.phase === 'B').map((t) => t.id) },
    ],
    tasks,
    scenarios: [],
    openQuestions: [],
    stats: { total: tasks.length, done: 0, pending: tasks.length, byPhase: {} },
  };
}

describe('readyTasks', () => {
  it('按依赖与完成集合计算就绪任务，保持 backlog 顺序', () => {
    const b = backlog([
      task('T0.1', 'A', [], 'done'),
      task('T0.2', 'A', ['T0.1'], 'pending'),
      task('T0.3', 'A', ['T0.2'], 'pending'),
    ]);
    const completed = completedTaskIds(b);
    expect(readyTasks(b, completed).map((t) => t.id)).toEqual(['T0.2']);
    const withBatch = new Set([...completed, 'T0.2']);
    expect(readyTasks(b, withBatch).map((t) => t.id)).toEqual(['T0.3']);
  });

  it('阶段过滤与 limit 生效', () => {
    const b = backlog([
      task('T0.1', 'A', [], 'pending'),
      task('T0.2', 'A', [], 'pending'),
      task('T1.1', 'B', [], 'pending'),
    ]);
    const completed = new Set<string>();
    expect(readyTasks(b, completed, { phase: 'A' }).map((t) => t.id)).toEqual(['T0.1', 'T0.2']);
    expect(readyTasks(b, completed, { phase: 'A', limit: 1 }).map((t) => t.id)).toEqual(['T0.1']);
    expect(readyTasks(b, completed, { phase: 'B' }).map((t) => t.id)).toEqual(['T1.1']);
  });
});

describe('完成与卡死判定', () => {
  it('全部完成 / 仍可推进 / 依赖成死锁', () => {
    const b = backlog([task('T0.1', 'A', [], 'done'), task('T0.2', 'A', ['T9.9'], 'pending')]);
    const done = completedTaskIds(b);
    expect(isBatchComplete(b, done)).toBe(false);
    expect(isBatchStuck(b, done)).toBe(true);
    expect(remainingTasks(b, done).map((t) => t.id)).toEqual(['T0.2']);

    const all = new Set([...done, 'T0.2']);
    expect(isBatchComplete(b, all)).toBe(true);
    expect(isBatchStuck(b, all)).toBe(false);

    const phaseB = backlog([task('T0.1', 'A', [], 'done'), task('T1.1', 'B', [], 'pending')]);
    expect(isBatchComplete(phaseB, new Set(['T0.1']), 'A')).toBe(true);
  });
});
