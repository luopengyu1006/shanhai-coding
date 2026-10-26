// Mission desktop 服务 / IPC 装配测试
//   覆盖：计划映射 / 自动选任务 / 运行参数映射 / 批量 / 批准 / 报告 / 通道注册 / 事件转发。

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  MissionBatchInput,
  MissionBatchReport,
  MissionEvent,
  MissionRunExecution,
  MissionRunInput,
  MissionRunReport,
} from '@shanhai/cli';
import { loadMissionPlan, newMissionState, stateFilePath, writeMissionState } from '@shanhai/cli';
import type { MissionEventView } from '@shanhai/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { wrapHandler } from '../main/ipc-wrap.ts';
import {
  attachMissionIpc,
  createMissionService,
  MissionServiceError,
  toBatchView,
  toRunView,
} from './mission-handler.ts';

const SPEC = [
  '# Demo 设计文档（v1.0 基线）',
  '',
  '## 3. 分层',
  '',
  '只有 L0 可以访问数据库。',
  '',
  '## 15. 任务 DAG（阶段制）',
  '',
  '### 阶段 A：地基',
  '',
  '| ID | 依赖 | 交付 | 验收命令 |',
  '|---|---|---|---|',
  '| T0.1 | — | `check.js` | `node check.js` |',
  '| T0.2 | T0.1 | `next.js` | `node check.js` |',
  '',
  '### 15.1 计数与提交',
  '',
  '总计 **2 个任务**（阶段 A 2）。',
].join('\n');

const tempDirs: string[] = [];

async function makeWorkspace(withSpec = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'shanhai-desktop-mission-'));
  tempDirs.push(root);
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  if (withSpec) await writeFile(join(workspace, 'AgentHub.md'), SPEC, 'utf8');
  return workspace;
}

function runReport(taskId: string): MissionRunReport {
  return {
    missionCommand: 'run',
    ok: true,
    final: 'passed',
    taskId,
    phase: 'A',
    workspace: 'ws',
    dryRun: false,
    resumed: false,
    attempts: [
      { attempt: 0, prompt: 'p', agent: { status: 'completed', detail: 'ok' }, acceptance: null },
    ],
    guard: null,
    pendingDecision: null,
    phaseGate: null,
    state: {
      missionId: 'm1',
      status: 'passed',
      taskStatus: 'passed',
      attempts: 1,
      usage: { tokens: 10, costUsd: 0.001, wallMs: 100 },
      budget: { maxTokensPerTask: 0, maxUsdPerTask: 0, maxWallSecPerTask: 0 },
      humanGate: true,
      pendingDecision: null,
      approvals: 0,
      phaseGates: {},
      file: '.shanhai/mission/state/t.json',
    },
    changelog: null,
    commit: null,
    evidenceDir: null,
  };
}

function batchReport(): MissionBatchReport {
  return {
    missionCommand: 'batch',
    ok: true,
    final: 'completed',
    status: 'completed',
    phase: 'A',
    parallel: 1,
    tasks: [{ taskId: 'T0.1', final: 'passed', worktree: null, branch: null, message: null }],
    state: { batchId: 'b1', file: '.shanhai/mission/batches/b1.json' },
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('desktop mission service · plan', () => {
  it('编译规格并映射阶段 / 任务 / 配置', async () => {
    const workspace = await makeWorkspace();
    const service = createMissionService({ getWorkspaceRoot: () => workspace });

    const plan = await service.plan({});

    expect(plan.ok).toBe(true);
    expect(plan.error).toBeNull();
    expect(plan.specFile).toBe('AgentHub.md');
    expect(plan.version).toContain('1.0');
    expect(plan.phases).toEqual([{ id: 'A', title: '地基', total: 2, done: 0 }]);
    expect(plan.tasks.map((task) => [task.id, task.status, task.state])).toEqual([
      ['T0.1', 'pending', null],
      ['T0.2', 'pending', null],
    ]);
    expect(plan.stats).toEqual({ total: 2, done: 0, pending: 2 });
    expect(plan.config.humanGate).toBe(true);
    expect(plan.baselineFile).toBeNull();
  });

  it('缺少规格 → ok=false + E_MISSION_SPEC_NOT_FOUND', async () => {
    const workspace = await makeWorkspace(false);
    const service = createMissionService({ getWorkspaceRoot: () => workspace });

    const plan = await service.plan({});

    expect(plan.ok).toBe(false);
    expect(plan.error?.code).toBe('E_MISSION_SPEC_NOT_FOUND');
  });

  it('未绑定工作区 → E_MISSION_WORKSPACE', async () => {
    const service = createMissionService({ getWorkspaceRoot: () => null });
    await expect(service.plan({})).rejects.toMatchObject({ code: 'E_MISSION_WORKSPACE' });
  });
});

describe('desktop mission service · run / batch / approve', () => {
  it('run 映射参数、转发过程事件、返回紧凑视图', async () => {
    const workspace = await makeWorkspace();
    const calls: MissionRunInput[] = [];
    const events: MissionEventView[] = [];
    const service = createMissionService({
      getWorkspaceRoot: () => workspace,
      onEvent: (event) => events.push(event),
      deps: {
        runTask: async (input) => {
          calls.push(input);
          input.onEvent?.({
            kind: 'mission.attempt.finished',
            ts: '2026-10-24T00:00:00.000Z',
            taskId: input.taskId,
            data: { outcome: 'passed' },
          } as MissionEvent);
          return { report: runReport(input.taskId), exitCode: 0, result: null };
        },
      },
    });

    const result = await service.run({
      workspaceRoot: workspace,
      taskId: 'T0.1',
      humanGate: false,
      budget: { maxTokens: 1000, maxUsd: 0.5, maxWallSec: 60 },
    });

    const input = calls[0];
    expect(input?.cwd).toBe(workspace);
    expect(input?.workspace).toBe(workspace);
    expect(input?.taskId).toBe('T0.1');
    expect(input?.writeChangelog).toBe(true);
    expect(input?.resume).toBe(false);
    expect(input?.humanGate).toBe(false);
    expect(input?.budget).toEqual({ maxTokens: 1000, maxUsd: 0.5, maxWallSec: 60 });
    expect(input?.baselinePath).toBeNull();
    expect(result.final).toBe('passed');
    expect(result.attempts).toBe(1);
    expect(result.state?.usage.tokens).toBe(10);
    expect(events[0]?.kind).toBe('mission.attempt.finished');
    expect(events[0]?.taskId).toBe('T0.1');
  });

  it('taskId=null 时自动选择第一个就绪任务', async () => {
    const workspace = await makeWorkspace();
    const calls: MissionRunInput[] = [];
    const service = createMissionService({
      getWorkspaceRoot: () => workspace,
      deps: {
        runTask: async (input) => {
          calls.push(input);
          return { report: runReport(input.taskId), exitCode: 0, result: null };
        },
      },
    });

    await service.run({ workspaceRoot: workspace, taskId: null });

    expect(calls[0]?.taskId).toBe('T0.1');
  });

  it('batch 映射阶段 / all / 批大小 / 并行度', async () => {
    const workspace = await makeWorkspace();
    const calls: MissionBatchInput[] = [];
    const service = createMissionService({
      getWorkspaceRoot: () => workspace,
      deps: {
        runBatch: async (input) => {
          calls.push(input);
          return { report: batchReport(), exitCode: 0 };
        },
      },
    });

    const result = await service.batch({
      workspaceRoot: workspace,
      phase: 'A',
      all: false,
      maxTasks: 3,
      parallel: 99,
    });

    expect(calls[0]?.phase).toBe('A');
    expect(calls[0]?.all).toBe(false);
    expect(calls[0]?.maxTasks).toBe(3);
    expect(calls[0]?.parallel).toBe(8);
    expect(result.final).toBe('completed');
    expect(result.tasks[0]?.taskId).toBe('T0.1');
  });

  it('approve 需要 taskId 且以 resume 模式调用', async () => {
    const workspace = await makeWorkspace();
    const calls: MissionRunInput[] = [];
    const service = createMissionService({
      getWorkspaceRoot: () => workspace,
      deps: {
        approveTask: async (input) => {
          calls.push(input);
          return { report: runReport(input.taskId), exitCode: 0, result: null };
        },
      },
    });

    await expect(service.approve({ workspaceRoot: workspace })).rejects.toBeInstanceOf(
      MissionServiceError,
    );

    await service.approve({ workspaceRoot: workspace, taskId: 'T0.2' });
    expect(calls[0]?.taskId).toBe('T0.2');
    expect(calls[0]?.resume).toBe(true);
    expect(calls[0]?.writeChangelog).toBe(true);
  });

  it('abort 中止运行；空闲时返回 aborted=false；运行中拒绝并发', async () => {
    const workspace = await makeWorkspace();
    let seen: AbortSignal | null = null;
    const service = createMissionService({
      getWorkspaceRoot: () => workspace,
      deps: {
        runTask: async (input) => {
          seen = input.signal ?? null;
          if (seen === null) throw new Error('signal missing');
          return await new Promise<MissionRunExecution>((resolve) => {
            seen?.addEventListener(
              'abort',
              () => {
                resolve({
                  report: { ...runReport(input.taskId), final: 'interrupted' },
                  exitCode: 5,
                  result: null,
                });
              },
              { once: true },
            );
          });
        },
      },
    });

    const pending = service.run({ workspaceRoot: workspace, taskId: 'T0.1' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(service.run({ workspaceRoot: workspace, taskId: 'T0.2' })).rejects.toMatchObject({
      code: 'E_MISSION_BUSY',
    });
    expect(await service.abort()).toEqual({ aborted: true });
    expect((await pending).final).toBe('interrupted');
    expect(await service.abort()).toEqual({ aborted: false });
  });

  it('report 生成 Markdown 并返回统计', async () => {
    const workspace = await makeWorkspace();
    const service = createMissionService({ getWorkspaceRoot: () => workspace });

    const report = await service.report({ workspaceRoot: workspace });

    expect(report.file).toContain('report.md');
    expect(report.markdown).toContain('#');
    expect(report.stats.total).toBe(2);
    expect(report.stats.done).toBe(0);
  });
});

describe('desktop mission service · 报告映射', () => {
  it('toRunView 把门禁 / 待决 / 预算映射为视图', () => {
    const report = runReport('T0.1');
    const view = toRunView({
      ...report,
      guard: {
        violations: [
          {
            code: 'E_GUARD_TESTS_MODIFIED',
            path: 'tests/x.test.ts',
            detail: 'tests changed',
          },
        ],
        summary: '1 项',
      },
      pendingDecision: {
        kind: 'phase_gate',
        phase: 'A',
        commands: ['node check.js'],
        detail: '阶段 A 门禁待批准',
        createdAt: '2026-10-24T00:00:00.000Z',
      },
      phaseGate: {
        phase: 'A',
        status: 'failed',
        commands: ['node check.js'],
        failedCommands: ['node check.js'],
      },
    });

    expect(view.guard?.codes).toEqual(['E_GUARD_TESTS_MODIFIED']);
    expect(view.pendingDecision).toEqual({
      kind: 'phase_gate',
      phase: 'A',
      commands: ['node check.js'],
    });
    expect(view.phaseGate?.failedCommands).toEqual(['node check.js']);
    expect(view.state?.budget.maxTokens).toBe(0);
  });

  it('toBatchView 保留批次任务明细', () => {
    const view = toBatchView(batchReport());
    expect(view).toMatchObject({
      final: 'completed',
      status: 'completed',
      phase: 'A',
      parallel: 1,
    });
    expect(view.tasks).toEqual([
      { taskId: 'T0.1', final: 'passed', worktree: null, branch: null, message: null },
    ]);
  });
});

describe('desktop mission service · 持久化历史', () => {
  it('读取 state 与 batches，返回 attempt 明细', async () => {
    const workspace = await makeWorkspace();
    const loaded = await loadMissionPlan({
      cwd: workspace,
      specPath: null,
      decisionsPath: null,
      changelogPath: null,
      lockedSectionIds: null,
    });
    const ref = { cwd: workspace, specAbs: loaded.specAbs, workspace, taskId: 'T0.1' };
    const state = newMissionState({
      ref,
      spec: loaded.plan.backlog.spec,
      budget: { maxTokensPerTask: 0, maxUsdPerTask: 0, maxWallSecPerTask: 0 },
      humanGate: true,
      baselinePath: null,
      evidenceDir: '.shanhai/mission/runs/T0.1',
    });
    state.status = 'failed';
    state.task.status = 'failed';
    state.usage = { tokens: 123, costUsd: 0.002, wallMs: 2500 };
    state.task.attempts.push({
      attempt: 0,
      startedAt: '2026-10-24T01:00:00.000Z',
      finishedAt: '2026-10-24T01:00:02.500Z',
      outcome: 'acceptance_failed',
      agentStatus: 'completed',
      acceptanceOk: false,
      failedCommands: ['node check.js'],
      signature: 'sig',
      guardViolations: 0,
      usage: { tokens: 123, costUsd: 0.002, wallMs: 2500 },
    });
    await writeMissionState(stateFilePath(ref), state);

    const batchDir = join(workspace, '.shanhai', 'mission', 'batches');
    await mkdir(batchDir, { recursive: true });
    await writeFile(
      join(batchDir, 'b1.json'),
      JSON.stringify({
        batchId: 'b1',
        specHash: loaded.plan.backlog.spec.hash,
        workspace,
        status: 'stopped',
        phase: 'A',
        parallel: 1,
        createdAt: '2026-10-24T00:00:00.000Z',
        updatedAt: '2026-10-24T00:10:00.000Z',
        tasks: [{ taskId: 'T0.1', final: 'failed', worktree: null, branch: null, message: 'boom' }],
      }),
      'utf8',
    );

    const history = await serviceFor(workspace).history({});

    expect(history.stateDir).toContain('.shanhai');
    expect(history.tasks).toHaveLength(1);
    expect(history.tasks[0]).toMatchObject({
      taskId: 'T0.1',
      status: 'failed',
      evidenceDir: '.shanhai/mission/runs/T0.1',
    });
    expect(history.tasks[0]?.attempts[0]).toMatchObject({
      attempt: 0,
      outcome: 'acceptance_failed',
      acceptanceOk: false,
      failedCommands: ['node check.js'],
      tokens: 123,
      wallMs: 2500,
    });
    expect(history.batches).toHaveLength(1);
    expect(history.batches[0]).toMatchObject({ batchId: 'b1', status: 'stopped', phase: 'A' });
    expect(history.batches[0]?.tasks[0]?.message).toBe('boom');
  });
});

function serviceFor(workspace: string) {
  return createMissionService({ getWorkspaceRoot: () => workspace });
}

describe('desktop mission service · IPC 装配', () => {
  it('注册 8 条通道并走 envelope 回包', async () => {
    const workspace = await makeWorkspace();
    // 第二个目录：验证任务书跟随 renderer 传入的会话目录，而不是主进程 activeRoot
    const sessionWorkspace = await makeWorkspace();
    const handlers = new Map<string, (event: unknown, envelope: unknown) => unknown>();
    const service = createMissionService({ getWorkspaceRoot: () => workspace });

    attachMissionIpc({
      ipcMain: {
        handle(channel, listener) {
          handlers.set(channel, listener as (event: unknown, envelope: unknown) => unknown);
        },
      },
      wrapHandler: wrapHandler as never,
      service,
      pickDoc: async () => ({ cancelled: false, path: '/tmp/AgentHub.md' }),
    });

    expect([...handlers.keys()].sort()).toEqual([
      'shanhai.mission.abort',
      'shanhai.mission.approve',
      'shanhai.mission.batch',
      'shanhai.mission.history',
      'shanhai.mission.pickDoc',
      'shanhai.mission.plan',
      'shanhai.mission.report',
      'shanhai.mission.run',
    ]);

    const planHandler = handlers.get('shanhai.mission.plan');
    const envelope = {
      channel: 'shanhai.mission.plan',
      requestId: 'r1',
      // renderer 传入的会话目录优先于主进程 activeRoot
      params: { workspaceRoot: sessionWorkspace },
      at: '2026-10-24T00:00:00.000Z',
    };
    const response = (await planHandler?.({}, envelope)) as {
      ok: boolean;
      result: { ok: boolean; workspaceRoot: string };
    };
    expect(response.ok).toBe(true);
    expect(response.result.ok).toBe(true);
    expect(response.result.workspaceRoot).toBe(sessionWorkspace);

    const pickHandler = handlers.get('shanhai.mission.pickDoc');
    const picked = (await pickHandler?.(
      {},
      { ...envelope, channel: 'shanhai.mission.pickDoc', params: { kind: 'spec' } },
    )) as { result: { cancelled: boolean; path: string } };
    expect(picked.result).toEqual({ cancelled: false, path: '/tmp/AgentHub.md' });
  });
});
