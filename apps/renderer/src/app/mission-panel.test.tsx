// Mission 面板（纯展示）单元测试
//   覆盖：空态 / 计划摘要 / 任务状态推导 / 最近结果 / 报告 / 过程日志。

import type { MissionPlanView, MissionRunView } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MissionPanel, type MissionPanelProps } from './mission-panel.tsx';

function basePlan(over: Partial<MissionPlanView> = {}): MissionPlanView {
  return {
    ok: true,
    error: null,
    workspaceRoot: 'D:/demo',
    specFile: 'AgentHub.md',
    decisionsFile: 'DECISIONS.md',
    changelogFile: null,
    version: 'v1.0',
    lockedSections: ['3'],
    phases: [{ id: 'A', title: '地基', total: 2, done: 1 }],
    tasks: [
      {
        id: 'T0.1',
        phase: 'A',
        phaseTitle: '地基',
        deps: [],
        deliverables: ['check.js'],
        acceptanceCommands: ['node check.js'],
        dodLevel: 'S',
        status: 'done',
        state: {
          status: 'passed',
          attempts: 1,
          lastOutcome: 'passed',
          tokens: 10,
          costUsd: 0.001,
          pendingDecisionKind: null,
        },
      },
      {
        id: 'T0.2',
        phase: 'A',
        phaseTitle: '地基',
        deps: ['T0.1'],
        deliverables: ['next.js'],
        acceptanceCommands: ['node check.js'],
        dodLevel: 'S',
        status: 'pending',
        state: null,
      },
    ],
    stats: { total: 2, done: 1, pending: 1 },
    scenarios: [{ id: 1, title: '全链路' }],
    openQuestions: [],
    issues: [],
    drift: null,
    config: {
      humanGate: true,
      budget: { maxTokens: 0, maxUsd: 0, maxWallSec: 0 },
      models: { planner: null, executor: null, repair: null },
      phaseGates: { A: ['node check.js'] },
    },
    baselineFile: null,
    ...over,
  };
}

const RUN: MissionRunView = {
  ok: true,
  final: 'passed',
  taskId: 'T0.2',
  phase: 'A',
  dryRun: false,
  resumed: false,
  attempts: 1,
  guard: null,
  pendingDecision: null,
  phaseGate: null,
  state: {
    status: 'passed',
    attempts: 1,
    usage: { tokens: 1200, costUsd: 0.0032, wallMs: 4200 },
    budget: { maxTokens: 0, maxUsd: 0, maxWallSec: 0 },
    humanGate: true,
    phaseGates: {},
  },
};

function baseProps(over: Partial<MissionPanelProps> = {}): MissionPanelProps {
  return {
    workspaceRoot: 'D:/demo',
    plan: basePlan(),
    loading: false,
    busyLabel: null,
    running: false,
    error: null,
    events: [],
    lastRun: null,
    report: null,
    history: null,
    historyLoading: false,
    humanGateMode: 'inherit',
    pendingTaskId: null,
    onHumanGateModeChange: () => undefined,
    onRefresh: () => undefined,
    onRunNext: () => undefined,
    onRunTask: () => undefined,
    onRunPhase: () => undefined,
    onRunAll: () => undefined,
    onApprove: () => undefined,
    onAbort: () => undefined,
    onReport: () => undefined,
    onLoadHistory: () => undefined,
    onPickDoc: () => undefined,
    onClearEvents: () => undefined,
    ...over,
  };
}

describe('MissionPanel', () => {
  it('未绑定工作区 → 空态提示', () => {
    const html = renderToStaticMarkup(
      <MissionPanel {...baseProps({ workspaceRoot: null, plan: null })} />,
    );
    expect(html).toContain('未绑定工作区');
    expect(html).toContain('尚未加载任务书');
    expect(html).toContain('mission-controls');
  });

  it('计划就绪 → 摘要 / 阶段进度 / 任务状态', () => {
    const html = renderToStaticMarkup(<MissionPanel {...baseProps()} />);
    expect(html).toContain('v1.0');
    expect(html).toContain('1/2');
    expect(html).toContain('T0.1');
    expect(html).toContain('T0.2');
    expect(html).toContain('已完成');
    expect(html).toContain('就绪');
    expect(html).toContain('node check.js');
    expect(html).toContain('阶段门禁：A');
  });

  it('规格错误 → 展示错误码与信息', () => {
    const html = renderToStaticMarkup(
      <MissionPanel
        {...baseProps({
          plan: basePlan({
            ok: false,
            error: { code: 'E_MISSION_SPEC_NOT_FOUND', message: '未找到规格文件' },
          }),
        })}
      />,
    );
    expect(html).toContain('E_MISSION_SPEC_NOT_FOUND');
    expect(html).toContain('未找到规格文件');
  });

  it('运行结果 + 报告 + 事件日志', () => {
    const html = renderToStaticMarkup(
      <MissionPanel
        {...baseProps({
          lastRun: RUN,
          report: {
            file: '.shanhai/mission/report.md',
            generatedAt: '2026-10-24T00:00:00.000Z',
            markdown: '# Mission 报告',
            stats: { total: 2, done: 1, pending: 1, gates: {} },
          },
          events: [
            {
              kind: 'mission.attempt.finished',
              ts: '2026-10-24T01:02:03.000Z',
              taskId: 'T0.2',
              data: { outcome: 'passed' },
            },
          ],
        })}
      />,
    );
    expect(html).toContain('mission-last-run');
    expect(html).toContain('pass');
    expect(html).toContain('1200 tok');
    expect(html).toContain('mission-report-block');
    expect(html).toContain('# Mission 报告');
    expect(html).toContain('mission.attempt.finished');
    expect(html).toContain('01:02:03');
  });

  it('待人审任务 → 批准按钮可用提示', () => {
    const html = renderToStaticMarkup(
      <MissionPanel
        {...baseProps({
          plan: basePlan({
            tasks: basePlan().tasks.map((task) =>
              task.id === 'T0.2'
                ? {
                    ...task,
                    state: {
                      status: 'awaiting_human',
                      attempts: 1,
                      lastOutcome: 'blocked',
                      tokens: 0,
                      costUsd: 0,
                      pendingDecisionKind: 'phase_gate',
                    },
                  }
                : task,
            ),
          }),
          pendingTaskId: 'T0.2',
        })}
      />,
    );
    expect(html).toContain('待人审');
    expect(html).toContain('待批准：T0.2');
    expect(html).toContain('mission-approve');
  });

  it('中止按钮：运行中启用，空闲时禁用', () => {
    const idle = renderToStaticMarkup(<MissionPanel {...baseProps()} />);
    expect(idle).toMatch(/data-testid="mission-abort"[^>]*disabled/);

    const running = renderToStaticMarkup(
      <MissionPanel {...baseProps({ running: true, busyLabel: '执行 T0.1' })} />,
    );
    expect(running).not.toMatch(/data-testid="mission-abort"[^>]*disabled/);
    expect(running).toContain('中止运行');
  });

  it('执行历史页 → 尝试记录 / 失败命令 / 批次', () => {
    const html = renderToStaticMarkup(
      <MissionPanel
        {...baseProps({
          initialTab: 'history',
          history: {
            workspaceRoot: 'D:/demo',
            stateDir: '.shanhai/mission/state',
            batchDir: '.shanhai/mission/batches',
            tasks: [
              {
                taskId: 'T0.1',
                status: 'failed',
                updatedAt: '2026-10-24T01:02:03.000Z',
                evidenceDir: '.shanhai/mission/runs/T0.1',
                pendingDecision: null,
                attempts: [
                  {
                    attempt: 0,
                    outcome: 'acceptance_failed',
                    agentStatus: 'completed',
                    acceptanceOk: false,
                    failedCommands: ['node check.js'],
                    tokens: 123,
                    costUsd: 0.002,
                    wallMs: 2500,
                    startedAt: '2026-10-24T01:00:00.000Z',
                    finishedAt: '2026-10-24T01:00:02.500Z',
                  },
                  {
                    attempt: 1,
                    outcome: 'interrupted',
                    agentStatus: 'interrupted',
                    acceptanceOk: null,
                    failedCommands: [],
                    tokens: 45,
                    costUsd: 0.001,
                    wallMs: 1000,
                    startedAt: '2026-10-24T01:01:00.000Z',
                    finishedAt: '2026-10-24T01:01:01.000Z',
                  },
                ],
              },
            ],
            batches: [
              {
                batchId: 'batch-1234567890',
                status: 'stopped',
                phase: 'A',
                parallel: 1,
                createdAt: '2026-10-24T00:00:00.000Z',
                updatedAt: '2026-10-24T00:10:00.000Z',
                tasks: [
                  { taskId: 'T0.1', final: 'failed', worktree: null, branch: null, message: null },
                ],
              },
            ],
          },
        })}
      />,
    );
    expect(html).toContain('mission-history');
    expect(html).toContain('T0.1');
    expect(html).toContain('#1');
    expect(html).toContain('验收失败');
    expect(html).toContain('已中断');
    expect(html).toContain('node check.js');
    expect(html).toContain('2.5s');
    expect(html).toContain('batch-1234567890');
    expect(html).toContain('T0.1:failed');
  });
});
