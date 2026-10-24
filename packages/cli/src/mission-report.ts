// W5 mission 层：`shanhai mission report`
//   从规格 + CHANGELOG + 全部 mission 状态聚合出一份可交付的进度报告（Markdown）。

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  computePhaseProgress,
  type MissionBatchReportRow,
  type MissionGateReportRow,
  type MissionStateReportRow,
  type MissionTaskReportRow,
  type PhaseGateStatus,
  renderMissionReport,
} from '@shanhai/kernel';
import { displayPath, loadMissionPlan } from './mission.ts';
import { type MissionState, readMissionState } from './mission-state.ts';

export interface MissionReportInput {
  cwd: string;
  specPath: string | null;
  decisionsPath: string | null;
  changelogPath: string | null;
  lockedSectionIds: string[] | null;
  workspace: string | null;
  outPath: string | null;
}

export interface MissionReportExecution {
  report: {
    missionCommand: 'report';
    ok: boolean;
    file: string;
    generatedAt: string;
    markdown: string;
    stats: { total: number; done: number; pending: number; gates: Record<string, PhaseGateStatus> };
  };
  exitCode: number;
}

export async function runMissionReport(input: MissionReportInput): Promise<MissionReportExecution> {
  const loaded = await loadMissionPlan({
    cwd: input.cwd,
    specPath: input.specPath,
    decisionsPath: input.decisionsPath,
    changelogPath: input.changelogPath,
    lockedSectionIds: input.lockedSectionIds,
  });
  const backlog = loaded.plan.backlog;
  const stateDir = join(input.cwd, '.shanhai', 'mission', 'state');
  const states = await loadStates(stateDir, backlog.spec.hash, input.workspace);

  const byTask = new Map(states.map((s) => [s.taskId, s]));
  const tasks: MissionTaskReportRow[] = backlog.tasks.map((task) => {
    const state = byTask.get(task.id);
    const attempts = state?.task.attempts ?? [];
    const last = attempts[attempts.length - 1];
    return {
      id: task.id,
      phase: task.phase,
      status: task.status,
      attempts: attempts.length,
      lastOutcome: last?.outcome ?? null,
      failedCommands: last?.failedCommands ?? [],
      tokens: attempts.reduce((sum, a) => sum + a.usage.tokens, 0),
      costUsd: attempts.reduce((sum, a) => sum + a.usage.costUsd, 0),
      wallMs: attempts.reduce((sum, a) => sum + a.usage.wallMs, 0),
    };
  });

  const gates: Record<string, MissionGateReportRow> = {};
  for (const state of [...states].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    for (const [phase, gate] of Object.entries(state.phaseGates)) {
      gates[phase] = {
        status: gate.status,
        commands: gate.commands,
        at: gate.at,
        ...(gate.failedCommands.length > 0 ? { failedCommands: gate.failedCommands } : {}),
      };
    }
  }

  const stateRows: MissionStateReportRow[] = states.map((s) => ({
    taskId: s.taskId,
    status: s.status,
    humanGate: s.humanGate,
    approvals: s.approvals.length,
    pendingKind: s.pendingDecision?.kind ?? null,
  }));

  const usage = states.reduce(
    (acc, s) => ({
      tokens: acc.tokens + s.usage.tokens,
      costUsd: acc.costUsd + s.usage.costUsd,
      wallMs: acc.wallMs + s.usage.wallMs,
    }),
    { tokens: 0, costUsd: 0, wallMs: 0 },
  );

  const generatedAt = new Date().toISOString();
  const batches = await loadBatches(
    join(input.cwd, '.shanhai', 'mission', 'batches'),
    backlog.spec.hash,
    input.workspace,
  );
  const markdown = renderMissionReport({
    specFile: backlog.spec.file,
    version: backlog.spec.version,
    generatedAt,
    phases: computePhaseProgress(backlog),
    gates,
    tasks,
    batches,
    usage,
    openQuestions: backlog.openQuestions,
    states: stateRows,
  });

  const outAbs =
    input.outPath === null
      ? join(input.cwd, '.shanhai', 'mission', 'report.md')
      : resolve(input.cwd, input.outPath);
  await mkdir(dirname(outAbs), { recursive: true });
  await writeFile(outAbs, markdown, 'utf8');

  const done = tasks.filter((t) => t.status === 'done').length;
  return {
    report: {
      missionCommand: 'report',
      ok: true,
      file: displayPath(input.cwd, outAbs),
      generatedAt,
      markdown,
      stats: {
        total: tasks.length,
        done,
        pending: tasks.length - done,
        gates: Object.fromEntries(Object.entries(gates).map(([k, v]) => [k, v.status])),
      },
    },
    exitCode: 0,
  };
}

/** 只聚合与当前规格哈希一致、且（如指定）属于目标 workspace 的状态 */
async function loadStates(
  stateDir: string,
  specHash: string,
  workspace: string | null,
): Promise<MissionState[]> {
  if (!existsSync(stateDir)) return [];
  const entries = await readdir(stateDir);
  const targetWorkspace = workspace === null ? null : resolve(workspace);
  const out: MissionState[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const state = await readMissionState(join(stateDir, entry));
    if (state === null) continue;
    if (state.spec.hash !== specHash) continue;
    if (targetWorkspace !== null && resolve(state.workspace) !== targetWorkspace) continue;
    out.push(state);
  }
  return out;
}

/** 读取批次记录（只保留匹配规格/工作区的最近 10 个） */
async function loadBatches(
  batchDir: string,
  specHash: string,
  workspace: string | null,
): Promise<MissionBatchReportRow[]> {
  if (!existsSync(batchDir)) return [];
  const targetWorkspace = workspace === null ? null : resolve(workspace);
  const rows: MissionBatchReportRow[] = [];
  for (const entry of await readdir(batchDir)) {
    if (!entry.endsWith('.json')) continue;
    let raw: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(batchDir, entry), 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      raw = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (raw['specHash'] !== specHash) continue;
    if (targetWorkspace !== null && resolve(String(raw['workspace'] ?? '')) !== targetWorkspace) {
      continue;
    }
    const tasks = Array.isArray(raw['tasks']) ? raw['tasks'] : [];
    const mapped = tasks.flatMap((item) => {
      if (typeof item !== 'object' || item === null) return [];
      const task = item as Record<string, unknown>;
      if (typeof task['taskId'] !== 'string') return [];
      return [
        {
          taskId: task['taskId'],
          final: typeof task['final'] === 'string' ? task['final'] : 'unknown',
          message: typeof task['message'] === 'string' ? task['message'] : null,
        },
      ];
    });
    rows.push({
      batchId: typeof raw['batchId'] === 'string' ? raw['batchId'] : entry.replace(/\.json$/, ''),
      status: typeof raw['status'] === 'string' ? raw['status'] : 'unknown',
      phase: typeof raw['phase'] === 'string' ? raw['phase'] : null,
      parallel: typeof raw['parallel'] === 'number' ? raw['parallel'] : 1,
      createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : '',
      total: mapped.length,
      passed: mapped.filter((task) => task.final === 'passed').length,
      failures: mapped.filter((task) => task.final !== 'passed'),
    });
  }
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-10);
}
