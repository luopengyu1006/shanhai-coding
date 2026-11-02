// W6 mission 层：批量连跑 + 并行 worktree 执行 + 合并门禁
//   串行：按 DAG 就绪集逐个调用单任务闭环（阶段门禁照常生效）。
//   并行：每个任务一个 git worktree 独立执行，通过后合并回主工作区并复跑验收。
//   约束：并行要求目标仓库干净、humanGate=off、未配置阶段门禁（否则语义不清晰）。

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { locateGit, resolveGitBinary } from '@shanhai/guard';
import {
  appendChangelogEntry,
  type ChangelogEntry,
  type CommandResult,
  completedTaskIds,
  describeAcceptance,
  formatCommitMessage,
  isBatchComplete,
  isBatchStuck,
  readyTasks,
  type SpecTask,
} from '@shanhai/kernel';
import { displayPath, loadMissionPlan } from './mission.ts';
import { loadMissionConfig } from './mission-config.ts';
import { emitMissionEvent } from './mission-events.ts';
import {
  type MissionFinal,
  MissionRunError,
  type MissionRunExecution,
  type MissionRunInput,
  runMissionTask,
} from './mission-run.ts';
import { stateFilePath } from './mission-state.ts';

const execFileP = promisify(execFile);
const GIT_IDENTITY = ['-c', 'user.name=shanhai-mission', '-c', 'user.email=mission@shanhai.local'];

export interface MissionBatchInput extends Omit<MissionRunInput, 'taskId' | 'writeChangelog'> {
  /** 只跑某个阶段；null = 全部 */
  phase: string | null;
  /** 显式声明「全部任务」；false 时必须给出 phase（由 CLI 保证） */
  all: boolean;
  /** 本批次最多跑多少个任务；0 = 不限 */
  maxTasks: number;
  /** 并行度；1 = 串行 */
  parallel: number;
}

export interface BatchTaskResult {
  taskId: string;
  final: MissionFinal | 'error' | 'dry_run';
  worktree: string | null;
  branch: string | null;
  message: string | null;
}

export interface MissionBatchReport {
  missionCommand: 'batch';
  ok: boolean;
  final: 'completed' | 'stopped' | 'dry_run';
  /** 聚合状态：completed / stuck / max_tasks / 具体阻断原因 */
  status: string;
  phase: string | null;
  parallel: number;
  tasks: BatchTaskResult[];
  state: { batchId: string; file: string } | null;
}

export interface MissionBatchExecution {
  report: MissionBatchReport;
  exitCode: number;
}

interface BatchStateFile {
  schemaVersion: '1';
  batchId: string;
  specHash: string;
  workspace: string;
  phase: string | null;
  parallel: number;
  status: string;
  createdAt: string;
  updatedAt: string;
  tasks: BatchTaskResult[];
}

export async function runMissionBatch(input: MissionBatchInput): Promise<MissionBatchExecution> {
  const loaded = await loadMissionPlan({
    cwd: input.cwd,
    specPath: input.specPath,
    decisionsPath: input.decisionsPath,
    changelogPath: input.changelogPath,
    lockedSectionIds: input.lockedSectionIds,
  });
  const { plan } = loaded;
  if (!plan.ok) {
    const message = plan.issues
      .filter((i) => i.level === 'error')
      .map((i) => i.message)
      .join('; ');
    throw new MissionRunError('E_MISSION_SPEC_INVALID', `规格校验未通过：${message}`);
  }
  if (input.phase !== null && !plan.backlog.phases.some((p) => p.id === input.phase)) {
    throw new MissionRunError('E_MISSION_PHASE_NOT_FOUND', `规格里没有阶段 ${input.phase}`);
  }
  const workspace = resolve(input.workspace);
  if (!existsSync(workspace)) {
    throw new MissionRunError('E_MISSION_WORKSPACE_NOT_FOUND', `工作区不存在：${input.workspace}`);
  }
  const config = await loadMissionConfig(input.cwd);
  const humanGate = input.humanGate ?? config.humanGate;
  if (input.parallel > 1) {
    if (humanGate) {
      throw new MissionRunError(
        'E_MISSION_PARALLEL_GATE_CONFLICT',
        '并行模式要求 --human-gate off（阶段/契约闸门与并行合并语义冲突）',
      );
    }
    if (Object.keys(config.phaseGates).length > 0) {
      throw new MissionRunError(
        'E_MISSION_PARALLEL_GATE_CONFLICT',
        '并行模式暂不支持阶段门禁配置；请先用串行批次跑完阶段边界',
      );
    }
    await assertGitReady(workspace);
  }

  const completed = completedTaskIds(plan.backlog);
  const phase = input.phase;
  if (input.dryRun) {
    const wouldRun = readyTasks(plan.backlog, completed, {
      phase,
      limit: input.maxTasks > 0 ? input.maxTasks : 0,
    });
    return {
      report: {
        missionCommand: 'batch',
        ok: true,
        final: 'dry_run',
        status: 'dry_run',
        phase,
        parallel: input.parallel,
        tasks: wouldRun.map((task) => ({
          taskId: task.id,
          final: 'dry_run' as const,
          worktree: null,
          branch: null,
          message: null,
        })),
        state: null,
      },
      exitCode: 0,
    };
  }

  const batchId = `${stamp(new Date())}-${randomUUID().slice(0, 4)}`;
  const statePath = join(input.cwd, '.shanhai', 'mission', 'batches', `${batchId}.json`);
  const state: BatchStateFile = {
    schemaVersion: '1',
    batchId,
    specHash: plan.backlog.spec.hash,
    workspace,
    phase,
    parallel: input.parallel,
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    tasks: [],
  };
  await writeBatchState(statePath, state);

  const results: BatchTaskResult[] = [];
  let status = 'running';
  let processed = 0;
  const totalTargets = plan.backlog.tasks.filter(
    (task) => phase === null || task.phase === phase,
  ).length;
  const remainingTargets = plan.backlog.tasks.filter(
    (task) => !completed.has(task.id) && (phase === null || task.phase === phase),
  ).length;
  emitMissionEvent(input.onEvent, 'mission.batch.started', null, {
    phase,
    parallel: input.parallel,
    remaining: remainingTargets,
  });

  while (true) {
    if (input.signal?.aborted === true) {
      status = 'interrupted';
      break;
    }
    if (isBatchComplete(plan.backlog, completed, phase)) {
      status = 'completed';
      break;
    }
    if (isBatchStuck(plan.backlog, completed, phase)) {
      status = 'stuck';
      break;
    }
    const remainingSlots =
      input.maxTasks > 0 ? input.maxTasks - processed : Number.MAX_SAFE_INTEGER;
    if (remainingSlots <= 0) {
      status = 'max_tasks';
      break;
    }
    const width = Math.max(1, Math.min(input.parallel, remainingSlots));
    const ready = readyTasks(plan.backlog, completed, { phase, limit: width });
    if (ready.length === 0) {
      status = 'stuck';
      break;
    }

    if (input.parallel > 1 && ready.length > 1) {
      const round = await runParallelRound({
        input,
        batchId,
        tasks: ready,
        workspace,
        specAbs: loaded.specAbs,
      });
      results.push(...round);
      state.tasks = results;
      state.updatedAt = new Date().toISOString();
      await writeBatchState(statePath, state);

      let stopped = false;
      for (const item of round) {
        processed += 1;
        if (item.final === 'passed') {
          completed.add(item.taskId);
        } else {
          status = item.final === 'error' ? 'error' : item.final;
          stopped = true;
        }
        emitMissionEvent(input.onEvent, 'mission.batch.task', item.taskId, {
          final: item.final,
          message: item.message,
          completed: completed.size,
        });
        if (stopped) break;
      }
      if (stopped) break;
      continue;
    }

    const task = ready[0];
    if (task === undefined) {
      status = 'stuck';
      break;
    }
    const result = await runOneSerialTask(input, task);
    processed += 1;
    results.push(result.record);
    state.tasks = results;
    state.updatedAt = new Date().toISOString();
    await writeBatchState(statePath, state);
    emitMissionEvent(input.onEvent, 'mission.batch.task', task.id, {
      final: result.record.final,
      message: result.record.message,
      completed: completed.size + (result.record.final === 'passed' ? 1 : 0),
    });

    if (result.execution.report.final === 'passed') {
      completed.add(task.id);
      continue;
    }
    status = result.execution.report.final;
    break;
  }

  state.status = status;
  state.updatedAt = new Date().toISOString();
  await writeBatchState(statePath, state);
  emitMissionEvent(input.onEvent, 'mission.batch.finished', null, {
    status,
    completed: completed.size,
    total: totalTargets,
  });

  const final: MissionBatchReport['final'] = status === 'completed' ? 'completed' : 'stopped';
  return {
    report: {
      missionCommand: 'batch',
      ok: final === 'completed',
      final,
      status,
      phase,
      parallel: input.parallel,
      tasks: results,
      state: { batchId, file: displayPath(input.cwd, statePath) },
    },
    exitCode: exitCodeForStatus(status),
  };
}

async function runOneSerialTask(
  input: MissionBatchInput,
  task: SpecTask,
): Promise<{ record: BatchTaskResult; execution: MissionRunExecution }> {
  try {
    const execution = await runMissionTask(subInput(input, task.id));
    return {
      record: {
        taskId: task.id,
        final: execution.report.final,
        worktree: null,
        branch: null,
        message: null,
      },
      execution,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      record: { taskId: task.id, final: 'error', worktree: null, branch: null, message },
      execution: {
        report: {
          missionCommand: 'run',
          ok: false,
          final: 'failed',
          taskId: task.id,
          phase: task.phase,
          workspace: resolve(input.workspace),
          dryRun: false,
          resumed: false,
          attempts: [],
          guard: null,
          pendingDecision: null,
          phaseGate: null,
          state: null,
          changelog: null,
          commit: null,
          evidenceDir: null,
        },
        exitCode: 1,
        result: null,
      },
    };
  }
}

async function runParallelRound(args: {
  input: MissionBatchInput;
  batchId: string;
  tasks: SpecTask[];
  workspace: string;
  specAbs: string;
}): Promise<BatchTaskResult[]> {
  const { input, batchId, tasks, workspace, specAbs } = args;
  const prepared = await Promise.all(
    tasks.map(async (task) => {
      const worktree = join(tmpdir(), `shanhai-mt-${batchId}-${task.id}`);
      const branch = `mission/${batchId.slice(-8)}-${task.id}`;
      try {
        await git(workspace, ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD']);
        const evidenceDir = join('.shanhai', 'mission', 'runs', batchId, task.id);
        const execution = await runMissionTask({
          ...subInput(input, task.id),
          workspace: worktree,
          commit: false,
          writeChangelog: false,
          evidenceDir,
        });
        return { task, worktree, branch, execution };
      } catch (e) {
        return {
          task,
          worktree,
          branch,
          execution: null,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }),
  );

  const out: BatchTaskResult[] = [];
  for (const item of prepared) {
    if (item.execution === null) {
      out.push({
        taskId: item.task.id,
        final: 'error',
        worktree: item.worktree,
        branch: item.branch,
        message: item.error ?? '并行子任务异常',
      });
      continue;
    }
    const passed = item.execution.report.final === 'passed';
    if (!passed) {
      out.push({
        taskId: item.task.id,
        final: item.execution.report.final,
        worktree: item.worktree,
        branch: item.branch,
        message: '子任务未通过验收，worktree 保留供排查',
      });
      continue;
    }

    const merged = await mergeOne(item.task, item.worktree, item.branch, workspace, input, batchId);
    out.push(merged);
    if (merged.final === 'passed') {
      await removeSubState(input.cwd, specAbs, item.worktree, item.task.id);
      await cleanupWorktree(workspace, item.worktree, item.branch);
    }
  }
  return out;
}

/** 合并门禁：先合并，再在主工作区复跑该任务验收，最后写 CHANGELOG */
async function mergeOne(
  task: SpecTask,
  worktree: string,
  branch: string,
  workspace: string,
  input: MissionBatchInput,
  batchId: string,
): Promise<BatchTaskResult> {
  // worktree 内先提交（无改动则跳过）
  const status = (await git(worktree, ['status', '--porcelain'])).trim();
  if (status.length > 0) {
    await git(worktree, [...GIT_IDENTITY, 'add', '-A']);
    await git(worktree, [...GIT_IDENTITY, 'commit', '-q', '-m', formatCommitMessage(task)]);
  }
  try {
    await git(workspace, [
      ...GIT_IDENTITY,
      'merge',
      '--no-ff',
      '-m',
      `mission(batch ${batchId}): merge ${branch}`,
      branch,
    ]);
  } catch (e) {
    await git(workspace, ['merge', '--abort']);
    return {
      taskId: task.id,
      final: 'blocked',
      worktree,
      branch,
      message: `合并冲突：${clip(e instanceof Error ? e.message : String(e), 300)}`,
    };
  }

  const results = await runCommands(
    task.acceptanceCommands,
    workspace,
    input.timeoutSec > 0 ? input.timeoutSec : 600,
  );
  const failed = results.filter((r) => r.exitCode !== 0);
  if (failed.length > 0) {
    return {
      taskId: task.id,
      final: 'failed',
      worktree,
      branch,
      message: `合并后验收失败：${failed.map((r) => r.command).join(', ')}`,
    };
  }

  await appendChangelogIn(workspace, task);
  if (input.commit) {
    const changelog = await git(workspace, ['status', '--porcelain', '--', 'CHANGELOG.md']);
    if (changelog.trim().length > 0) {
      await git(workspace, [...GIT_IDENTITY, 'add', '--', 'CHANGELOG.md']);
      await git(workspace, [
        ...GIT_IDENTITY,
        'commit',
        '-q',
        '-m',
        `mission(${task.id}): changelog`,
      ]);
    }
  }
  return { taskId: task.id, final: 'passed', worktree: null, branch: null, message: null };
}

function subInput(input: MissionBatchInput, taskId: string): MissionRunInput {
  return {
    cwd: input.cwd,
    specPath: input.specPath,
    decisionsPath: input.decisionsPath,
    changelogPath: input.changelogPath,
    lockedSectionIds: input.lockedSectionIds,
    taskId,
    workspace: input.workspace,
    dataDir: input.dataDir,
    dryRun: false,
    maxRepair: input.maxRepair,
    timeoutSec: input.timeoutSec,
    commit: input.commit,
    writeChangelog: true,
    // 批次级 evidence 目录按 taskId 隔离，避免多任务覆盖同一份 result.json / attempt 证据
    evidenceDir: input.evidenceDir === null ? null : join(input.evidenceDir, taskId),
    force: input.force,
    model: input.model,
    frozenPaths: input.frozenPaths,
    baselinePath: input.baselinePath,
    humanGate: input.humanGate,
    budget: input.budget,
    resume: input.resume,
    fresh: input.fresh,
    ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {}),
    ...(input.runAgent !== undefined ? { runAgent: input.runAgent } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  };
}

async function assertGitReady(workspace: string): Promise<void> {
  // 先确认 git 可执行：否则下面所有 worktree / merge 调用都会以 spawn ENOENT 裸崩，
  //   清理阶段还会残留临时 worktree 与分支。
  if (!locateGit().ok) {
    throw new MissionRunError(
      'E_MISSION_PARALLEL_REQUIRES_GIT',
      '并行模式需要 git（worktree 隔离与合并）：未找到 git 可执行文件，请安装 git 或设置 SHANHAI_GIT_PATH',
    );
  }
  if (!existsSync(join(workspace, '.git'))) {
    throw new MissionRunError(
      'E_MISSION_PARALLEL_REQUIRES_GIT',
      '并行模式需要目标仓库是 git 仓库（worktree 隔离与合并）',
    );
  }
  const status = await git(workspace, ['status', '--porcelain']);
  const dirty = status
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !line.includes('.shanhai'));
  if (dirty.length > 0) {
    throw new MissionRunError(
      'E_MISSION_PARALLEL_DIRTY',
      `并行模式要求工作区干净（未提交改动：${dirty.slice(0, 5).join('; ')}）`,
    );
  }
}

async function cleanupWorktree(workspace: string, worktree: string, branch: string): Promise<void> {
  await git(workspace, ['worktree', 'remove', '--force', worktree]);
  await git(workspace, ['branch', '-D', branch]);
}

async function removeSubState(
  cwd: string,
  specAbs: string,
  worktree: string,
  taskId: string,
): Promise<void> {
  const path = stateFilePath({ cwd, specAbs, workspace: worktree, taskId });
  await rm(path, { force: true });
}

async function appendChangelogIn(workspace: string, task: SpecTask): Promise<void> {
  const path = join(workspace, 'CHANGELOG.md');
  const existing = existsSync(path) ? await readFile(path, 'utf8') : '';
  const entry: ChangelogEntry = {
    taskId: task.id,
    date: new Date().toISOString().slice(0, 10),
    acceptance: describeAcceptance(task),
    result: '通过（退出码 0）',
    note: 'mission batch merge',
  };
  await writeFile(path, appendChangelogEntry(existing, entry), 'utf8');
}

async function runCommands(
  commands: readonly string[],
  cwd: string,
  timeoutSec: number,
): Promise<CommandResult[]> {
  const out: CommandResult[] = [];
  for (const command of commands) {
    const start = Date.now();
    try {
      const { stdout, stderr } = await execFileP(command, {
        cwd,
        timeout: timeoutSec * 1000,
        shell: true,
        windowsHide: true,
        maxBuffer: 20 * 1024 * 1024,
      });
      out.push({
        command,
        exitCode: 0,
        stdout: String(stdout),
        stderr: String(stderr),
        durationMs: Date.now() - start,
        timedOut: false,
      });
    } catch (e) {
      const err = e as {
        stdout?: string;
        stderr?: string;
        code?: number | string;
        message: string;
      };
      out.push({
        command,
        exitCode: typeof err.code === 'number' ? err.code : 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? err.message,
        durationMs: Date.now() - start,
        timedOut: false,
      });
    }
  }
  return out;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileP(resolveGitBinary(), [...args], {
    cwd,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  return String(stdout);
}

async function writeBatchState(path: string, state: BatchStateFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function exitCodeForStatus(status: string): number {
  if (status === 'completed' || status === 'max_tasks') return 0;
  if (status === 'awaiting_human') return 3;
  if (status === 'budget_exceeded') return 4;
  return 1;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}
