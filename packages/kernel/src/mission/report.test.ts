// W5 mission 层：mission report 渲染单测

import { describe, expect, it } from 'vitest';
import { type MissionReportInput, renderMissionReport } from './report.ts';

const base: MissionReportInput = {
  specFile: 'AgentHub.md',
  version: '1.2',
  generatedAt: '2026-10-24T00:00:00.000Z',
  phases: [
    { phase: 'A', title: '地基', total: 2, done: 2, pending: 0, closed: true, nextPhase: 'B' },
    { phase: 'B', title: '骨架', total: 1, done: 0, pending: 1, closed: false, nextPhase: null },
  ],
  gates: {
    A: { status: 'passed', commands: ['pytest tests/'], at: '2026-10-24T00:00:00.000Z' },
  },
  tasks: [
    {
      id: 'T0.1',
      phase: 'A',
      status: 'done',
      attempts: 1,
      lastOutcome: 'passed',
      failedCommands: [],
      tokens: 1200,
      costUsd: 0.012,
      wallMs: 30_000,
    },
    {
      id: 'T1.1',
      phase: 'B',
      status: 'pending',
      attempts: 0,
      lastOutcome: null,
      failedCommands: [],
      tokens: 0,
      costUsd: 0,
      wallMs: 0,
    },
  ],
  batches: [],
  usage: { tokens: 1200, costUsd: 0.012, wallMs: 30_000 },
  openQuestions: [{ id: 'Q1', question: 'LLM 用哪家？', blockingTasks: ['T0.2'] }],
  states: [{ taskId: 'T0.1', status: 'passed', humanGate: true, approvals: 0, pendingKind: null }],
};

describe('renderMissionReport', () => {
  it('包含标题、进度、阶段门禁、任务与用量', () => {
    const md = renderMissionReport(base);
    expect(md).toContain('# Mission Report — AgentHub.md v1.2');
    expect(md).toContain('任务进度：1/2');
    expect(md).toContain('| A | 地基 | 2/2 | passed |');
    expect(md).toContain('| B | 骨架 | 0/1 | — |');
    expect(md).toContain('| T0.1 | A | done | 1 | passed |');
    expect(md).toContain('1,200 tokens');
    expect(md).toContain('## 待确认问题');
    expect(md).toContain('Q1');
  });

  it('未配置 gate 的阶段显示 skipped 说明；失败命令列出', () => {
    const md = renderMissionReport({
      ...base,
      gates: {
        A: { status: 'failed', commands: ['pytest tests/'], failedCommands: ['pytest tests/'] },
        B: { status: 'skipped', commands: [] },
      },
    });
    expect(md).toContain('| A | 地基 | 2/2 | failed |');
    expect(md).toContain('失败命令：`pytest tests/`');
    expect(md).toContain('skipped（未配置 gate 命令）');
  });

  it('表格单元格中的竖线被转义', () => {
    const md = renderMissionReport({
      ...base,
      phases: [
        { phase: 'A', title: 'a|b', total: 1, done: 0, pending: 1, closed: false, nextPhase: null },
      ],
      gates: {},
    });
    expect(md).toContain('| A | a\\|b | 0/1 | — |');
  });

  it('任务最近失败会带出失败命令', () => {
    const md = renderMissionReport({
      ...base,
      tasks: [
        {
          id: 'T0.3',
          phase: 'A',
          status: 'pending',
          attempts: 2,
          lastOutcome: 'acceptance_failed',
          failedCommands: ['pytest tests/integration/test_migrations.py'],
          tokens: 10,
          costUsd: 0,
          wallMs: 1000,
        },
      ],
    });
    expect(md).toContain(
      '| T0.3 | A | pending | 2 | acceptance_failed (pytest tests/integration/test_migrations.py) |',
    );
  });

  it('批次区块列出状态与失败明细', () => {
    const md = renderMissionReport({
      ...base,
      batches: [
        {
          batchId: '2026-10-24T00-00-00-000Z-abcd',
          status: 'stopped',
          phase: 'A',
          parallel: 2,
          createdAt: '2026-10-24T00:00:00.000Z',
          total: 2,
          passed: 1,
          failures: [{ taskId: 'T0.2', final: 'blocked', message: '合并冲突' }],
        },
      ],
    });
    expect(md).toContain('## 批次');
    expect(md).toContain('| 2026-10-24T00-00-00-000Z-abcd | stopped | A | 2 | 1/2 |');
    expect(md).toContain('T0.2 → blocked — 合并冲突');
  });
});
