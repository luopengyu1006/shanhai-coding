// P2.5：控制面（AgentHub）独占工作区时的跨进程标记。
//
//   AgentHub 在 <workspace>/.agenthub/workspace.lease.json 写入租约，并每 15s 心跳；
//   codeL 只读该文件，不写、不删 —— 因此 codeL 自身「同工作区多会话并行」不受影响。
//   pid 已退出或心跳超时（> 60s）视为残留，直接忽略。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONTROL_PLANE_LEASE_REL = '.agenthub/workspace.lease.json';
export const CONTROL_PLANE_LEASE_STALE_MS = 60_000;
/** AgentHub 注入：本次被派发的运行 id，用于区分「自己的租约」和「外部占用」。 */
export const CONTROL_PLANE_OWN_RUN_ENV = 'AGENTHUB_WORKER_RUN_ID';

export interface ControlPlaneLease {
  owner: string;
  run_id: string;
  pid: number;
  workspace_root: string;
  started_at: string;
  heartbeat_at: number;
}

export interface ControlPlaneLeaseState {
  /** 租约仍然有效（pid 存活且心跳未超时）。 */
  active: boolean;
  lease: ControlPlaneLease | null;
  /** `owned`：租约属于 AgentHub 派发的当前运行，不需要让路。 */
  reason?: 'absent' | 'invalid' | 'stale' | 'owned';
}

export interface ControlPlaneLeaseOptions {
  /** 当前时间（ms），测试可注入。 */
  now?: number;
  /** pid 存活判定，测试可注入。 */
  isAlive?: (pid: number) => boolean;
}

export function readControlPlaneLease(
  workspaceRoot: string,
  options: ControlPlaneLeaseOptions = {},
): ControlPlaneLeaseState {
  let raw: string;
  try {
    raw = readFileSync(join(workspaceRoot, CONTROL_PLANE_LEASE_REL), 'utf8');
  } catch {
    return { active: false, lease: null, reason: 'absent' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { active: false, lease: null, reason: 'invalid' };
  }
  const lease = asLease(parsed);
  if (lease === null) return { active: false, lease: null, reason: 'invalid' };

  const now = options.now ?? Date.now();
  const isAlive = options.isAlive ?? isProcessAlive;
  const stale = now - lease.heartbeat_at * 1000 > CONTROL_PLANE_LEASE_STALE_MS;
  if (stale || !isAlive(lease.pid)) {
    return { active: false, lease, reason: 'stale' };
  }
  // AgentHub 派发的子进程会带上自己的 run_id：这条租约是「自己的」，不需让路。
  if (isOwnRun(lease)) {
    return { active: false, lease, reason: 'owned' };
  }
  return { active: true, lease };
}

export function workspaceBusyMessage(lease: ControlPlaneLease): string {
  return `工作区正被 ${lease.owner} 任务 ${lease.run_id} 占用（pid ${lease.pid}），请等待其结束或在 AgentHub 中中止该任务后再试`;
}

export class WorkspaceBusyError extends Error {
  readonly code = 'E_WORKSPACE_BUSY';
  readonly lease: ControlPlaneLease;

  constructor(lease: ControlPlaneLease) {
    super(workspaceBusyMessage(lease));
    this.name = 'WorkspaceBusyError';
    this.lease = lease;
  }
}

/** 工作区被控制面占用时抛出 WorkspaceBusyError。 */
export function assertWorkspaceFree(
  workspaceRoot: string,
  options: ControlPlaneLeaseOptions = {},
): void {
  const state = readControlPlaneLease(workspaceRoot, options);
  if (state.active && state.lease !== null) {
    throw new WorkspaceBusyError(state.lease);
  }
}

function isOwnRun(lease: ControlPlaneLease): boolean {
  const own = process.env[CONTROL_PLANE_OWN_RUN_ENV];
  return typeof own === 'string' && own.length > 0 && own === lease.run_id;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但当前用户无权发信号
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function asLease(value: unknown): ControlPlaneLease | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const owner = record['owner'];
  const runId = record['run_id'];
  const pid = record['pid'];
  const heartbeatAt = record['heartbeat_at'];
  if (typeof owner !== 'string' || typeof runId !== 'string') return null;
  if (typeof pid !== 'number' || typeof heartbeatAt !== 'number') return null;
  return {
    owner,
    run_id: runId,
    pid,
    workspace_root: typeof record['workspace_root'] === 'string' ? record['workspace_root'] : '',
    started_at: typeof record['started_at'] === 'string' ? record['started_at'] : '',
    heartbeat_at: heartbeatAt,
  };
}
