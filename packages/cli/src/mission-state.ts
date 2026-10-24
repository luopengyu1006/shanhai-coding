// W4 mission 层：mission/task/attempt 三级状态持久化
//   动机：55 个任务的长跑必然中断（崩溃、额度、人离开）。状态必须落盘且可续跑。
//   取舍：用文件 JSON（原子写）而不是 SQLite —— 不污染既有库 schema，人工可直接查看。

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { PhaseGateStatus } from '@shanhai/kernel';

export type MissionStatus =
  | 'running'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'paused'
  | 'budget_exceeded'
  | 'awaiting_human'
  | 'interrupted'
  | 'phase_gate_failed';

export type AttemptOutcome =
  | 'running'
  | 'passed'
  | 'acceptance_failed'
  | 'blocked'
  | 'no_progress'
  | 'interrupted'
  | 'error';

export interface MissionBudget {
  /** 0 = 不限制 */
  maxTokensPerTask: number;
  maxUsdPerTask: number;
  maxWallSecPerTask: number;
}

export interface MissionUsage {
  tokens: number;
  costUsd: number;
  wallMs: number;
}

export interface AttemptRecord {
  attempt: number;
  startedAt: string;
  finishedAt: string | null;
  outcome: AttemptOutcome;
  agentStatus: string | null;
  acceptanceOk: boolean | null;
  failedCommands: string[];
  /** 失败指纹（用于跨 resume 的震荡检测） */
  signature: string | null;
  guardViolations: number;
  usage: MissionUsage;
}

export interface MissionTaskState {
  taskId: string;
  status: MissionStatus | 'pending';
  attempts: AttemptRecord[];
  updatedAt: string;
}

export interface PendingDecision {
  kind: 'spec_drift' | 'contract_change' | 'phase_gate';
  detail: string;
  createdAt: string;
  /** phase_gate：阶段与待执行的 gate 命令 */
  phase?: string;
  commands?: string[];
}

export interface PhaseGateRecord {
  status: PhaseGateStatus;
  commands: string[];
  at: string;
  failedCommands: string[];
}

export interface MissionApproval {
  kind: PendingDecision['kind'];
  mode: 'human' | 'auto';
  at: string;
  detail: string;
}

export interface MissionState {
  schemaVersion: '1';
  missionId: string;
  spec: { file: string; version: string; hash: string };
  workspace: string;
  taskId: string;
  status: MissionStatus;
  createdAt: string;
  updatedAt: string;
  budget: MissionBudget;
  usage: MissionUsage;
  humanGate: boolean;
  /** 用于 spec 漂移校验的锁文件（相对 cwd） */
  baselinePath: string | null;
  evidenceDir: string | null;
  task: MissionTaskState;
  pendingDecision: PendingDecision | null;
  approvals: MissionApproval[];
  /** 阶段门禁结果（按阶段 id 记录，取最近一次） */
  phaseGates: Record<string, PhaseGateRecord>;
}

export interface MissionStateRef {
  cwd: string;
  specAbs: string;
  workspace: string;
  taskId: string;
}

export const DEFAULT_BUDGET: MissionBudget = {
  maxTokensPerTask: 0,
  maxUsdPerTask: 0,
  maxWallSecPerTask: 0,
};

export function emptyUsage(): MissionUsage {
  return { tokens: 0, costUsd: 0, wallMs: 0 };
}

/** 状态文件名稳定：同一 (spec, workspace, task) 永远命中同一个文件 */
export function stateFilePath(ref: MissionStateRef): string {
  const missionId = missionIdFor(ref);
  return join(stateDir(ref.cwd), `${ref.taskId}-${missionId.slice(0, 8)}.json`);
}

export function missionIdFor(ref: MissionStateRef): string {
  return createHash('sha256')
    .update(`${resolve(ref.specAbs)}|${resolve(ref.workspace)}|${ref.taskId}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export function newMissionState(args: {
  ref: MissionStateRef;
  spec: { file: string; version: string; hash: string };
  budget: MissionBudget;
  humanGate: boolean;
  baselinePath: string | null;
  evidenceDir: string | null;
  now?: Date;
}): MissionState {
  const at = (args.now ?? new Date()).toISOString();
  return {
    schemaVersion: '1',
    missionId: missionIdFor(args.ref),
    spec: args.spec,
    workspace: resolve(args.ref.workspace),
    taskId: args.ref.taskId,
    status: 'running',
    createdAt: at,
    updatedAt: at,
    budget: args.budget,
    usage: emptyUsage(),
    humanGate: args.humanGate,
    baselinePath: args.baselinePath,
    evidenceDir: args.evidenceDir,
    task: {
      taskId: args.ref.taskId,
      status: 'pending',
      attempts: [],
      updatedAt: at,
    },
    pendingDecision: null,
    approvals: [],
    phaseGates: {},
  };
}

export async function readMissionState(path: string): Promise<MissionState | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isMissionState(value)) return null;
  // 兼容 W4 之前写下的状态文件（无 phaseGates 字段）
  const legacy = value as { phaseGates?: unknown };
  if (typeof legacy.phaseGates !== 'object' || legacy.phaseGates === null) {
    legacy.phaseGates = {};
  }
  return value;
}

/** 原子写：先写临时文件再 rename，避免半截 JSON 让 resume 失效 */
export async function writeMissionState(path: string, state: MissionState): Promise<void> {
  await mkdir(stateDirOfFile(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

export function addUsage(state: MissionState, delta: MissionUsage): void {
  state.usage.tokens += delta.tokens;
  state.usage.costUsd += delta.costUsd;
  state.usage.wallMs += delta.wallMs;
  state.updatedAt = new Date().toISOString();
}

export function budgetExhausted(usage: MissionUsage, budget: MissionBudget): boolean {
  if (budget.maxTokensPerTask > 0 && usage.tokens >= budget.maxTokensPerTask) return true;
  if (budget.maxUsdPerTask > 0 && usage.costUsd >= budget.maxUsdPerTask) return true;
  if (budget.maxWallSecPerTask > 0 && usage.wallMs >= budget.maxWallSecPerTask * 1000) return true;
  return false;
}

/** resume 时把「卡在 running」的 attempt 标记为 interrupted，避免重复计数与死循环 */
export function markInterruptedAttempts(state: MissionState, now: Date = new Date()): number {
  let count = 0;
  for (const attempt of state.task.attempts) {
    if (attempt.outcome === 'running') {
      attempt.outcome = 'interrupted';
      attempt.finishedAt = now.toISOString();
      count += 1;
    }
  }
  state.updatedAt = now.toISOString();
  return count;
}

export function setMissionStatus(state: MissionState, status: MissionStatus): void {
  state.status = status;
  state.task.status = status;
  state.updatedAt = new Date().toISOString();
}

export function summarizeState(state: MissionState): {
  missionId: string;
  status: MissionStatus;
  taskStatus: MissionState['task']['status'];
  attempts: number;
  usage: MissionUsage;
  budget: MissionBudget;
  humanGate: boolean;
  pendingDecision: PendingDecision | null;
  approvals: number;
  phaseGates: Record<string, PhaseGateStatus>;
} {
  return {
    missionId: state.missionId,
    status: state.status,
    taskStatus: state.task.status,
    attempts: state.task.attempts.length,
    usage: state.usage,
    budget: state.budget,
    humanGate: state.humanGate,
    pendingDecision: state.pendingDecision,
    approvals: state.approvals.length,
    phaseGates: Object.fromEntries(
      Object.entries(state.phaseGates).map(([phase, gate]) => [phase, gate.status]),
    ),
  };
}

function stateDir(cwd: string): string {
  return join(cwd, '.shanhai', 'mission', 'state');
}

function stateDirOfFile(path: string): string {
  return dirname(path);
}

function isMissionState(value: unknown): value is MissionState {
  if (!isRecord(value)) return false;
  if (value['schemaVersion'] !== '1') return false;
  if (typeof value['missionId'] !== 'string') return false;
  if (typeof value['workspace'] !== 'string' || typeof value['taskId'] !== 'string') return false;
  if (typeof value['status'] !== 'string') return false;
  if (!isRecord(value['spec']) || typeof value['spec']['hash'] !== 'string') return false;
  if (!isRecord(value['task']) || !Array.isArray(value['task']['attempts'])) return false;
  if (!isRecord(value['usage']) || !isRecord(value['budget'])) return false;
  if (!Array.isArray(value['approvals'])) return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
