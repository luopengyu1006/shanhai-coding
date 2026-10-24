// Mission（规格驱动开发）IPC 视图类型
//
// 契约层只描述 renderer 可见的序列化视图；真实执行在 desktop 主进程内调用
// @shanhai/cli 的 mission 模块完成（与 CLI 共用同一套状态机与门禁）。
// 这里不 import kernel / cli，避免契约层反向依赖。

import type { IsoTimestamp } from './ids.ts';

export interface MissionBudgetView {
  maxTokens: number;
  maxUsd: number;
  maxWallSec: number;
}

/** 三份文档的定位参数（相对 workspaceRoot 或绝对路径） */
export interface MissionDocsParams {
  /** 目标项目根；缺省用当前激活工作区 */
  workspaceRoot?: string | null;
  specPath?: string | null;
  decisionsPath?: string | null;
  changelogPath?: string | null;
  lockedSectionIds?: readonly string[] | null;
}

export interface MissionTaskStateView {
  status: string;
  attempts: number;
  lastOutcome: string | null;
  tokens: number;
  costUsd: number;
  pendingDecisionKind: string | null;
}

export interface MissionTaskView {
  id: string;
  phase: string;
  phaseTitle: string;
  deps: readonly string[];
  deliverables: readonly string[];
  acceptanceCommands: readonly string[];
  dodLevel: 'S' | 'M' | 'L';
  /** backlog 状态：由 CHANGELOG 推导的已交付 / 未交付 */
  status: 'done' | 'pending';
  /** 运行状态（来自 .shanhai/mission/state）；从未运行过为 null */
  state: MissionTaskStateView | null;
}

export interface MissionPhaseView {
  id: string;
  title: string;
  total: number;
  done: number;
}

export interface MissionIssueView {
  level: 'error' | 'warn';
  code: string;
  message: string;
  taskId?: string;
}

export interface MissionDriftView {
  hasDrift: boolean;
  sectionChanges: {
    changed: readonly string[];
    added: readonly string[];
    removed: readonly string[];
  };
  taskChanges: { changed: readonly string[]; added: readonly string[]; removed: readonly string[] };
}

export interface MissionModelsView {
  planner: string | null;
  executor: string | null;
  repair: string | null;
}

export interface MissionConfigView {
  humanGate: boolean;
  budget: MissionBudgetView;
  models: MissionModelsView;
  /** 阶段 id（或 `*`）→ 门禁命令 */
  phaseGates: Record<string, readonly string[]>;
}

export interface MissionPlanView {
  ok: boolean;
  error: { code: string; message: string } | null;
  workspaceRoot: string;
  specFile: string | null;
  decisionsFile: string | null;
  changelogFile: string | null;
  version: string | null;
  lockedSections: readonly string[];
  phases: readonly MissionPhaseView[];
  tasks: readonly MissionTaskView[];
  stats: { total: number; done: number; pending: number };
  scenarios: readonly { id: number; title: string }[];
  openQuestions: readonly { id: string; question: string; blockingTasks: readonly string[] }[];
  issues: readonly MissionIssueView[];
  drift: MissionDriftView | null;
  config: MissionConfigView;
  /** 已有契约基线相对路径；null = 尚未生成 */
  baselineFile: string | null;
}

export interface MissionRunParams extends MissionDocsParams {
  /** null = 自动选择 DAG 中第一个就绪任务 */
  taskId?: string | null;
  dryRun?: boolean;
  maxRepair?: number;
  timeoutSec?: number;
  commit?: boolean;
  force?: boolean;
  model?: string | null;
  frozenPaths?: readonly string[] | null;
  /** null = 读取 .shanhai/mission/config.json（默认 true） */
  humanGate?: boolean | null;
  budget?: MissionBudgetView | null;
}

export interface MissionBatchParams extends Omit<MissionRunParams, 'taskId'> {
  phase?: string | null;
  /** 显式声明跑全部；phase 为 null 时默认 true */
  all?: boolean;
  maxTasks?: number;
  parallel?: number;
}

export interface MissionDecisionView {
  kind: string;
  phase?: string;
  commands?: readonly string[];
}

export interface MissionRunStateView {
  status: string;
  attempts: number;
  usage: { tokens: number; costUsd: number; wallMs: number };
  budget: MissionBudgetView;
  humanGate: boolean;
  phaseGates: Record<string, string>;
}

export interface MissionRunView {
  ok: boolean;
  final: string;
  taskId: string;
  phase: string;
  dryRun: boolean;
  resumed: boolean;
  attempts: number;
  guard: { summary: string; codes: readonly string[] } | null;
  pendingDecision: MissionDecisionView | null;
  phaseGate: { phase: string; status: string; failedCommands: readonly string[] } | null;
  state: MissionRunStateView | null;
}

export interface MissionBatchTaskView {
  taskId: string;
  final: string;
  worktree: string | null;
  branch: string | null;
  message: string | null;
}

export interface MissionBatchView {
  ok: boolean;
  final: 'completed' | 'stopped' | 'dry_run';
  status: string;
  phase: string | null;
  parallel: number;
  tasks: readonly MissionBatchTaskView[];
  state: { batchId: string; file: string } | null;
}

export interface MissionReportView {
  file: string;
  generatedAt: string;
  markdown: string;
  stats: {
    total: number;
    done: number;
    pending: number;
    gates: Record<string, string>;
  };
}

export interface MissionEventView {
  kind: string;
  ts: IsoTimestamp;
  taskId: string | null;
  data: Record<string, unknown>;
}

export interface MissionPickDocParams {
  kind: 'spec' | 'decisions' | 'changelog';
  /** 当前会话目录（决定文件对话框默认位置） */
  workspaceRoot?: string | null;
}

export interface MissionPickDocResult {
  cancelled: boolean;
  path: string | null;
}

/** shanhai.mission.abort result：当前是否有运行被中止 */
export interface MissionAbortResult {
  aborted: boolean;
}

export interface MissionHistoryAttemptView {
  attempt: number;
  outcome: string;
  agentStatus: string | null;
  acceptanceOk: boolean | null;
  failedCommands: readonly string[];
  tokens: number;
  costUsd: number;
  wallMs: number;
  startedAt: string;
  finishedAt: string | null;
}

export interface MissionHistoryTaskView {
  taskId: string;
  status: string;
  updatedAt: string;
  evidenceDir: string | null;
  pendingDecision: MissionDecisionView | null;
  attempts: readonly MissionHistoryAttemptView[];
}

export interface MissionHistoryBatchView {
  batchId: string;
  status: string;
  phase: string | null;
  parallel: number;
  createdAt: string;
  updatedAt: string;
  tasks: readonly MissionBatchTaskView[];
}

/** 持久化执行历史（读取 .shanhai/mission/state + batches） */
export interface MissionHistoryView {
  workspaceRoot: string;
  tasks: readonly MissionHistoryTaskView[];
  batches: readonly MissionHistoryBatchView[];
  stateDir: string;
  batchDir: string;
}
