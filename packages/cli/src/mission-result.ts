// P0 契约：mission 结果信封（evidence/result.json）
//   目标：任何非 dry-run 的 run/resume/approve 都留下同一份机器可读结果，
//   并且新增字段与旧字段（taskId/status/usage/budget/attempts）保持兼容。

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { MissionFinal, MissionRunReport } from './mission-run.ts';
import type { MissionState } from './mission-state.ts';
import { MISSION_PROTOCOL_VERSION, MISSION_RESULT_SCHEMA_VERSION, VERSION } from './version.ts';

export type MissionResultFinal = MissionFinal | 'error';

export interface MissionResultError {
  code: string;
  message: string;
}

export interface MissionResultAttempt {
  attempt: number;
  outcome: string;
  agentStatus: string | null;
  acceptanceOk: boolean | null;
  failedCommands: string[];
  guardViolations: number;
  usage: MissionState['usage'];
  startedAt: string;
  finishedAt: string | null;
  signature: string | null;
}

export interface MissionResultFile {
  /** 结果信封版本；AgentHub 以它判定字段形状 */
  schemaVersion: typeof MISSION_RESULT_SCHEMA_VERSION;
  /** mission 协议版本；不兼容时调用方应拒绝执行 */
  missionProtocol: number;
  cliVersion: string;

  missionCommand: 'run';
  missionId: string;
  taskId: string;
  phase: string;
  final: MissionResultFinal;
  /** 旧字段：正常结束时为 state.status；错误信封固定 failed */
  status: string;
  ok: boolean;
  workspace: string;
  spec: MissionState['spec'] | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string;

  usage: MissionState['usage'];
  budget: MissionState['budget'];
  humanGate: boolean;
  dryRun: boolean;
  attempts: MissionResultAttempt[];

  guard: MissionRunReport['guard'];
  pendingDecision: MissionRunReport['pendingDecision'];
  phaseGate: MissionRunReport['phaseGate'];
  changelog: MissionRunReport['changelog'];
  commit: MissionRunReport['commit'];
  evidenceDir: string | null;
  error: MissionResultError | null;
}

/** mission 错误码 → 进程退出码；结果文件仍是权威来源。 */
export function missionErrorExit(code: string): number {
  if (code === 'E_MISSION_APPROVAL_REQUIRED') return 3;
  if (
    code === 'E_MISSION_NO_PROVIDER' ||
    code === 'E_MISSION_SPEC_INVALID' ||
    code === 'E_MISSION_WORKSPACE_NOT_FOUND' ||
    code.startsWith('E_MISSION_BASELINE')
  ) {
    return 10;
  }
  if (
    code === 'E_MISSION_USAGE' ||
    code === 'E_MISSION_STATE_EXISTS' ||
    code === 'E_MISSION_STATE_STALE' ||
    code === 'E_MISSION_NOTHING_TO_APPROVE'
  ) {
    return 2;
  }
  return 1;
}

export function toMissionError(error: unknown): MissionResultError {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    code: typeof code === 'string' && code.length > 0 ? code : 'E_MISSION_RUN',
    message: error instanceof Error ? error.message : String(error),
  };
}

export interface MissionResultTarget {
  cwd: string;
  taskId: string;
  evidenceDir: string | null;
  dryRun: boolean;
}

/** 写结果文件；dry-run 保持零副作用。 */
export async function writeMissionResult(
  target: MissionResultTarget,
  result: MissionResultFile,
): Promise<void> {
  if (target.dryRun) return;
  const dir =
    target.evidenceDir !== null && target.evidenceDir.length > 0
      ? resolve(target.cwd, target.evidenceDir)
      : join(target.cwd, '.shanhai', 'mission', 'runs', `${target.taskId}-${stamp(new Date())}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
}

export interface ErrorResultInput {
  taskId: string;
  workspace: string;
  phase?: string;
  error: unknown;
  state: MissionState | null;
}

/** 执行期异常也要留下结果；尽量从已有 state 还原 attempts/usage。 */
export function buildErrorResult(input: ErrorResultInput): MissionResultFile {
  const now = new Date().toISOString();
  const state = input.state;
  return {
    schemaVersion: MISSION_RESULT_SCHEMA_VERSION,
    missionProtocol: MISSION_PROTOCOL_VERSION,
    cliVersion: VERSION,
    missionCommand: 'run',
    missionId: state?.missionId ?? '',
    taskId: input.taskId,
    phase: input.phase ?? '',
    final: 'error',
    status: 'failed',
    ok: false,
    workspace: input.workspace,
    spec: state?.spec ?? null,
    createdAt: state?.createdAt ?? now,
    updatedAt: state?.updatedAt ?? now,
    finishedAt: now,
    usage: state?.usage ?? { tokens: 0, costUsd: 0, wallMs: 0 },
    budget: state?.budget ?? {
      maxTokensPerTask: 0,
      maxUsdPerTask: 0,
      maxWallSecPerTask: 0,
    },
    humanGate: state?.humanGate ?? false,
    dryRun: false,
    attempts: (state?.task.attempts ?? []).map((attempt) => ({
      attempt: attempt.attempt,
      outcome: attempt.outcome,
      agentStatus: attempt.agentStatus,
      acceptanceOk: attempt.acceptanceOk,
      failedCommands: attempt.failedCommands,
      guardViolations: attempt.guardViolations,
      usage: attempt.usage,
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt,
      signature: attempt.signature,
    })),
    guard: null,
    pendingDecision: state?.pendingDecision ?? null,
    phaseGate: null,
    changelog: null,
    commit: null,
    evidenceDir: state?.evidenceDir ?? null,
    error: toMissionError(input.error),
  };
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}
