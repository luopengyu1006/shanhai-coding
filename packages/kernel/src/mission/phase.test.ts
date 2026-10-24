// W5 mission 层：阶段进度 / 闭环 / 门禁命令解析单测

import { describe, expect, it } from 'vitest';
import { computePhaseProgress, isPhaseClosedWith, resolvePhaseGateCommands } from './phase.ts';
import type { MissionBacklog, SpecTask } from './types.ts';

function task(id: string, phase: string, status: 'done' | 'pending'): SpecTask {
  return {
    id,
    phase,
    phaseTitle: `阶段 ${phase}`,
    deps: [],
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
      { id: 'A', title: '地基', tasks: tasks.filter((t) => t.phase === 'A').map((t) => t.id) },
      { id: 'B', title: '骨架', tasks: tasks.filter((t) => t.phase === 'B').map((t) => t.id) },
    ],
    tasks,
    scenarios: [],
    openQuestions: [],
    stats: { total: tasks.length, done: 0, pending: tasks.length, byPhase: {} },
  };
}

describe('computePhaseProgress', () => {
  it('统计完成/待办、闭环与下一个未完成阶段', () => {
    const progress = computePhaseProgress(
      backlog([
        task('T0.1', 'A', 'done'),
        task('T0.2', 'A', 'pending'),
        task('T1.1', 'B', 'pending'),
      ]),
    );
    expect(progress[0]).toMatchObject({
      phase: 'A',
      total: 2,
      done: 1,
      pending: 1,
      closed: false,
      nextPhase: 'B',
    });
    expect(progress[1]).toMatchObject({
      phase: 'B',
      total: 1,
      done: 0,
      closed: false,
      nextPhase: null,
    });
  });

  it('全部完成时 closed=true 且 nextPhase=null', () => {
    const progress = computePhaseProgress(
      backlog([task('T0.1', 'A', 'done'), task('T1.1', 'B', 'done')]),
    );
    expect(progress.every((p) => p.closed)).toBe(true);
    expect(progress.every((p) => p.nextPhase === null)).toBe(true);
  });
});

describe('isPhaseClosedWith', () => {
  it('当前任务视为已完成，其余任务均 done 才闭环', () => {
    const b = backlog([task('T0.1', 'A', 'pending'), task('T0.2', 'A', 'done')]);
    expect(isPhaseClosedWith(b, 'A', 'T0.1')).toBe(true);
    expect(isPhaseClosedWith(b, 'A', 'T0.9')).toBe(false);
  });

  it('未知阶段 / 空阶段 → false', () => {
    const b = backlog([task('T0.1', 'A', 'done')]);
    expect(isPhaseClosedWith(b, 'Z', 'T0.1')).toBe(false);
    expect(isPhaseClosedWith(b, 'A', 'T0.1')).toBe(true);
  });
});

describe('resolvePhaseGateCommands', () => {
  it('优先阶段专属，其次 * 兜底，未配置返回空', () => {
    const gates = { A: ['pytest tests/'], '*': ['ruff check .'] };
    expect(resolvePhaseGateCommands(gates, 'A')).toEqual(['pytest tests/']);
    expect(resolvePhaseGateCommands(gates, 'B')).toEqual(['ruff check .']);
    expect(resolvePhaseGateCommands({}, 'A')).toEqual([]);
    expect(resolvePhaseGateCommands(null, 'A')).toEqual([]);
  });

  it('返回副本，调用方修改不污染配置', () => {
    const gates = { A: ['x'] };
    const out = resolvePhaseGateCommands(gates, 'A');
    out.push('y');
    expect(gates.A).toEqual(['x']);
  });
});
