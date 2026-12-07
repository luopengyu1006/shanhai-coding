// W2/W3/W4 mission 层：CLI `shanhai mission run|resume|approve|status`
//   单任务自动驾驶闭环：
//     选中任务 → 状态/预算闸门 → 门禁基线 → 任务书 → run → 防作弊 → 验收 → 修复 → 收尾
//   约束：状态可断点续跑；测试/冻结契约/规格不可静默改动；--dry-run 零副作用。

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  asProviderId,
  asSessionId,
  type Budget,
  type LlmRequest,
  type LlmStreamChunk,
  type ProviderConfig,
} from '@shanhai/contracts';
import { resolveGitBinary } from '@shanhai/guard';
import {
  type AcceptanceReport,
  type AddedLine,
  appendChangelogEntry,
  bootstrapRuntime,
  buildRepairBrief,
  buildTaskBrief,
  type ChangelogEntry,
  type CommandResult,
  clip,
  compareSnapshots,
  defaultGuardConfig,
  deriveProjectKeyId,
  describeAcceptance,
  diffSpecLock,
  evaluateAcceptance,
  formatCommitMessage,
  type GuardConfig,
  type GuardSnapshot,
  type GuardViolation,
  isPhaseClosedWith,
  isTestPath,
  type MissionPlan,
  type PhaseGateStatus,
  parseSpecLockJson,
  readControlPlaneLease,
  resolvePhaseGateCommands,
  type SpecTask,
  scanAddedLines,
  selectRunnableTask,
  summarizeViolations,
  workspaceBusyMessage,
} from '@shanhai/kernel';
import { resolveActiveCatalogEntry, resolveWindowTokensFromCatalog } from '@shanhai/plugins';
import { attachMcpTools, buildSkillsWiring } from './runtime-wiring.ts';
import { OpenAiCompatibleProvider } from '@shanhai/providers';
import { loadConfig, mergeEnvOverrides, resolveEffectiveProfile } from './config.ts';
import { displayPath, loadMissionPlan } from './mission.ts';
import { loadMissionConfig, type MissionConfig, type MissionModels } from './mission-config.ts';
import { emitMissionEvent, type MissionEventListener } from './mission-events.ts';
import {
  collectAddedLines,
  diffAddedLines,
  discoverAcceptancePaths,
  existingManifestPaths,
  mergeViolations,
  snapshotProtected,
} from './mission-guard.ts';
import { buildErrorResult, type MissionResultFile, writeMissionResult } from './mission-result.ts';
import {
  type AttemptRecord,
  addUsage,
  budgetExhausted,
  emptyUsage,
  type MissionBudget,
  type MissionState,
  markInterruptedAttempts,
  newMissionState,
  type PendingDecision,
  readMissionState,
  setMissionStatus,
  stateFilePath,
  summarizeState,
  writeMissionState,
} from './mission-state.ts';
import { MISSION_PROTOCOL_VERSION, MISSION_RESULT_SCHEMA_VERSION, VERSION } from './version.ts';

const execFileP = promisify(execFile);

export class MissionRunError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MissionRunError';
    this.code = code;
  }
}

export interface AgentRunRequest {
  task: SpecTask;
  prompt: string;
  workspace: string;
  attempt: number;
  model: string | null;
  /** 桌面端「中止运行」：runner 应尽快中止当前 LLM run */
  signal?: AbortSignal;
}

export interface AgentRunResult {
  status: 'completed' | 'failed' | 'rejected' | 'error';
  detail: string;
  /** 真实 runner 从 usageRepo 读取；测试可注入 */
  usage?: { tokens: number; costUsd: number };
}

export type AgentRunner = (req: AgentRunRequest) => Promise<AgentRunResult>;

export interface MissionBudgetInput {
  maxTokens: number;
  maxUsd: number;
  maxWallSec: number;
}

export interface MissionRunInput {
  cwd: string;
  specPath: string | null;
  decisionsPath: string | null;
  changelogPath: string | null;
  lockedSectionIds: string[] | null;
  taskId: string;
  workspace: string;
  dataDir: string;
  /** AgentHub 托管：从该目录的 models.json 读取活动模型与窗口（不写 profile）。 */
  catalogDir?: string | null;
  dryRun: boolean;
  maxRepair: number;
  timeoutSec: number;
  commit: boolean;
  /** 通过后是否追加 CHANGELOG（并行 worktree 模式下由批次合并阶段统一写） */
  writeChangelog: boolean;
  evidenceDir: string | null;
  force: boolean;
  model: string | null;
  /** 冻结契约路径（相对 workspace） */
  frozenPaths: string[] | null;
  /** 与既有 spec.lock.json 对比 */
  baselinePath: string | null;
  /** null → 读取 mission 配置（默认 true） */
  humanGate: boolean | null;
  /** null → 读取 mission 配置（默认 0 = 不限） */
  budget: MissionBudgetInput | null;
  resume: boolean;
  fresh: boolean;
  /** 过程事件监听（progress/ndjson）；缺省静默 */
  onEvent?: MissionEventListener;
  /** 中止信号（桌面端「中止运行」）；CLI 不传 */
  signal?: AbortSignal;
  /** 测试注入口；缺省走真实 runtime */
  runAgent?: AgentRunner;
}

export interface MissionRunAttempt {
  attempt: number;
  prompt: string;
  agent: AgentRunResult | null;
  acceptance: AcceptanceReport | null;
}

export type MissionFinal =
  | 'passed'
  | 'failed'
  | 'no_progress'
  | 'blocked'
  | 'dry_run'
  | 'awaiting_human'
  | 'budget_exceeded'
  | 'interrupted'
  | 'phase_gate_failed';

export interface PhaseGateReport {
  phase: string;
  status: PhaseGateStatus;
  commands: string[];
  failedCommands: string[];
}

export interface MissionRunReport {
  missionCommand: 'run';
  ok: boolean;
  final: MissionFinal;
  taskId: string;
  phase: string;
  workspace: string;
  dryRun: boolean;
  resumed: boolean;
  attempts: MissionRunAttempt[];
  guard: { violations: GuardViolation[]; summary: string } | null;
  pendingDecision: PendingDecision | null;
  phaseGate: PhaseGateReport | null;
  state: (ReturnType<typeof summarizeState> & { file: string }) | null;
  changelog: { file: string; appended: boolean } | null;
  commit: { committed: boolean; commitId: string | null; reason: string | null } | null;
  evidenceDir: string | null;
}

export interface MissionStatusReport {
  missionCommand: 'status';
  found: boolean;
  taskId: string;
  file: string;
  state: (ReturnType<typeof summarizeState> & { file: string }) | null;
  attempts: Array<{
    attempt: number;
    outcome: string;
    agentStatus: string | null;
    acceptanceOk: boolean | null;
    failedCommands: string[];
    tokens: number;
    costUsd: number;
    wallMs: number;
    finishedAt: string | null;
  }>;
}

export interface MissionRunExecution {
  report: MissionRunReport;
  exitCode: number;
  /** 内部结果信封；dry-run 为 null。不写入 stdout。 */
  result: MissionResultFile | null;
}

const DEFAULT_TIMEOUT_SEC = 600;

const CHEAT_CODES = new Set<string>([
  'E_GUARD_TESTS_MODIFIED',
  'E_GUARD_TEST_BYPASS',
  'E_GUARD_MOCK_STORAGE',
  'E_GUARD_ENV_PROBE',
  'E_GUARD_ACCEPTANCE_MODIFIED',
  'E_GUARD_LEDGER_MODIFIED',
]);

const CONTRACT_CODES = new Set<string>(['E_GUARD_FROZEN_FILE_MODIFIED', 'E_GUARD_SPEC_MODIFIED']);

export async function runMissionTask(input: MissionRunInput): Promise<MissionRunExecution> {
  return persistAndRun(input, () => execute(input));
}

/** 人工批准：刷新锁/接受契约变更后自动 resume */
export async function approveMissionTask(input: MissionRunInput): Promise<MissionRunExecution> {
  // 批准必然产生状态变更，dry-run 无意义；显式拒绝，避免“看起来没跑、实际跑了”
  if (input.dryRun) {
    throw new MissionRunError('E_MISSION_USAGE', 'approve 不支持 --dry-run');
  }
  return persistAndRun(input, () => approveMissionTaskInternal(input));
}

async function approveMissionTaskInternal(input: MissionRunInput): Promise<MissionRunExecution> {
  const loaded = await loadMissionPlan({
    cwd: input.cwd,
    specPath: input.specPath,
    decisionsPath: input.decisionsPath,
    changelogPath: input.changelogPath,
    lockedSectionIds: input.lockedSectionIds,
  });
  if (!loaded.plan.ok) {
    throw new MissionRunError('E_MISSION_SPEC_INVALID', '规格校验未通过，无法批准');
  }
  const workspace = resolve(input.workspace);
  const statePath = stateFilePath({
    cwd: input.cwd,
    specAbs: loaded.specAbs,
    workspace,
    taskId: input.taskId,
  });
  const state = await readMissionState(statePath);
  if (state === null) {
    throw new MissionRunError(
      'E_MISSION_STATE_NOT_FOUND',
      `未找到 ${input.taskId} 的 mission 状态`,
    );
  }
  if (state.pendingDecision === null) {
    throw new MissionRunError('E_MISSION_NOTHING_TO_APPROVE', `${input.taskId} 当前没有待批准事项`);
  }
  const decision = state.pendingDecision;

  if (decision.kind === 'phase_gate') {
    const selection = selectRunnableTask(loaded.plan.backlog, input.taskId, { force: true });
    if (!selection.ok) {
      throw new MissionRunError(selection.code, selection.message);
    }
    const phase = decision.phase ?? '';
    const stored = state.phaseGates[phase];
    const commands = decision.commands ?? stored?.commands ?? [];
    const timeoutSec = input.timeoutSec > 0 ? input.timeoutSec : DEFAULT_TIMEOUT_SEC;
    const gate: PhaseGateReport =
      commands.length === 0
        ? { phase, status: 'skipped', commands: [], failedCommands: [] }
        : await runPhaseGate(phase, commands, workspace, timeoutSec, state);
    state.approvals.push({
      kind: 'phase_gate',
      mode: 'human',
      at: new Date().toISOString(),
      detail: `阶段 ${phase} 门禁`,
    });
    state.pendingDecision = null;
    setMissionStatus(state, gate.status === 'failed' ? 'phase_gate_failed' : 'passed');
    await writeMissionState(statePath, state);
    return finish({
      input,
      task: selection.task,
      workspace,
      state,
      statePath,
      final: gate.status === 'failed' ? 'phase_gate_failed' : 'passed',
      guardViolations: [],
      driftDetail: null,
      prompts: new Map(),
      resumed: true,
      phaseGate: gate,
      events: [
        {
          kind: 'mission.phase_gate.finished',
          data: {
            phase: gate.phase,
            status: gate.status,
            failedCommands: gate.failedCommands,
          },
        },
        {
          kind: gate.status === 'failed' ? 'mission.stopped' : 'mission.run.finished',
          data: {
            final: gate.status === 'failed' ? 'phase_gate_failed' : 'passed',
            tokens: state.usage.tokens,
            costUsd: state.usage.costUsd,
          },
        },
      ],
    });
  }

  if (decision.kind === 'spec_drift' && state.baselinePath !== null) {
    await writeLockFile(input.cwd, state.baselinePath, loaded.plan);
  }
  state.approvals.push({
    kind: decision.kind,
    mode: 'human',
    at: new Date().toISOString(),
    detail: decision.detail,
  });
  state.pendingDecision = null;
  setMissionStatus(state, 'paused');
  await writeMissionState(statePath, state);
  return execute({ ...input, resume: true, fresh: false, dryRun: false });
}

/**
 * 执行包装：正常终态的 result 由 finish() 在终态事件之前落盘；
 * 这里只负责异常路径的 error 结果。
 * 结果文件是 state/退出码之外的附加产物：写盘失败不允许掩盖原始异常。
 */
async function persistAndRun(
  input: MissionRunInput,
  action: () => Promise<MissionRunExecution>,
): Promise<MissionRunExecution> {
  try {
    return await action();
  } catch (error) {
    // 异常路径尽量还原已有 state；还原失败也不能掩盖原始异常
    const state = await findExistingMissionState(input).catch(() => null);
    await writeMissionResult(
      {
        cwd: input.cwd,
        taskId: input.taskId,
        evidenceDir: input.evidenceDir ?? state?.evidenceDir ?? null,
        dryRun: input.dryRun,
      },
      buildErrorResult({
        taskId: input.taskId,
        workspace: input.workspace,
        error,
        state,
      }),
    ).catch(() => undefined); // 结果写盘失败不应掩盖原始异常
    throw error;
  }
}

/** 异常路径尽量还原已有 mission 状态，用于填充 result.attempts/usage。 */
async function findExistingMissionState(input: MissionRunInput): Promise<MissionState | null> {
  const dir = join(input.cwd, '.shanhai', 'mission', 'state');
  if (!existsSync(dir)) return null;
  const targetWorkspace = resolve(input.workspace);
  // 指定了 spec 时同时校验 spec 路径，避免同 cwd 多规格下串味
  const targetSpec = input.specPath === null ? null : resolve(input.cwd, input.specPath);
  let matched: MissionState | null = null;
  for (const entry of await readdir(dir)) {
    if (!entry.endsWith('.json')) continue;
    const state = await readMissionState(join(dir, entry));
    if (state === null) continue;
    if (state.taskId !== input.taskId) continue;
    if (resolve(state.workspace) !== targetWorkspace) continue;
    if (targetSpec !== null && resolve(input.cwd, state.spec.file) !== targetSpec) continue;
    // readdir 顺序不稳定；同键多条时取最近更新的一条
    if (matched === null || state.updatedAt > matched.updatedAt) matched = state;
  }
  return matched;
}

export async function readMissionStatus(input: {
  cwd: string;
  specPath: string | null;
  decisionsPath: string | null;
  changelogPath: string | null;
  lockedSectionIds: string[] | null;
  workspace: string;
  taskId: string;
}): Promise<{ report: MissionStatusReport; exitCode: number }> {
  const loaded = await loadMissionPlan({
    cwd: input.cwd,
    specPath: input.specPath,
    decisionsPath: input.decisionsPath,
    changelogPath: input.changelogPath,
    lockedSectionIds: input.lockedSectionIds,
  });
  const workspace = resolve(input.workspace);
  const file = stateFilePath({
    cwd: input.cwd,
    specAbs: loaded.specAbs,
    workspace,
    taskId: input.taskId,
  });
  const state = await readMissionState(file);
  const shown = displayPath(input.cwd, file);
  if (state === null) {
    return {
      report: {
        missionCommand: 'status',
        found: false,
        taskId: input.taskId,
        file: shown,
        state: null,
        attempts: [],
      },
      exitCode: 1,
    };
  }
  return {
    report: {
      missionCommand: 'status',
      found: true,
      taskId: input.taskId,
      file: shown,
      state: { ...summarizeState(state), file: shown },
      attempts: state.task.attempts.map((a) => ({
        attempt: a.attempt,
        outcome: a.outcome,
        agentStatus: a.agentStatus,
        acceptanceOk: a.acceptanceOk,
        failedCommands: a.failedCommands,
        tokens: a.usage.tokens,
        costUsd: a.usage.costUsd,
        wallMs: a.usage.wallMs,
        finishedAt: a.finishedAt,
      })),
    },
    exitCode: 0,
  };
}

/** 独立函数避免 TS 对 input.signal?.aborted 的窄化（后续再比较 true 会报无交集） */
function isAborted(input: MissionRunInput): boolean {
  return input.signal?.aborted === true;
}

/** 已有状态的可用性门禁：存在未完成状态 / 规格漂移 / 硬拦 / 待人审 */
function assertExistingStateUsable(
  existing: MissionState | null,
  taskId: string,
  input: MissionRunInput,
  statePath: string,
  specHash: string,
): void {
  if (existing === null) return;
  if (!input.resume) {
    throw new MissionRunError(
      'E_MISSION_STATE_EXISTS',
      `${taskId} 已有未完成的 mission 状态（${displayPath(input.cwd, statePath)}）；` +
        '请用 `mission resume --task ' +
        taskId +
        '` 续跑，或加 --fresh 重新开始',
    );
  }
  if (existing.spec.hash !== specHash) {
    throw new MissionRunError(
      'E_MISSION_STATE_STALE',
      '规格文档与状态记录不一致（规格可能在运行后被修改）；请用 --fresh 重新开始',
    );
  }
  if (existing.status === 'blocked') {
    throw new MissionRunError(
      'E_MISSION_STATE_BLOCKED',
      `${taskId} 上次运行被门禁硬拦（作弊/越界改动）；请修复工作区后用 --fresh 重新开始`,
    );
  }
  if (existing.status === 'awaiting_human' && existing.pendingDecision !== null) {
    throw new MissionRunError(
      'E_MISSION_APPROVAL_REQUIRED',
      `${taskId} 正在等待人工批准；请用 \`mission approve --task ${taskId}\``,
    );
  }
}

async function execute(input: MissionRunInput): Promise<MissionRunExecution> {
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

  const selection = selectRunnableTask(plan.backlog, input.taskId, {
    force: input.force || input.resume,
  });
  if (!selection.ok) {
    throw new MissionRunError(selection.code, selection.message);
  }
  const task = selection.task;
  const workspace = resolve(input.workspace);
  if (!existsSync(workspace)) {
    throw new MissionRunError('E_MISSION_WORKSPACE_NOT_FOUND', `工作区不存在：${input.workspace}`);
  }

  const config = await loadMissionConfig(input.cwd);
  const humanGate = input.humanGate ?? config.humanGate;
  const timeoutSec = input.timeoutSec > 0 ? input.timeoutSec : DEFAULT_TIMEOUT_SEC;
  const configBudget = toStateBudget(config.budget);
  const briefCtx = {
    specFile: plan.backlog.spec.file,
    specVersion: plan.backlog.spec.version,
    workspace,
  };
  const firstBrief = buildTaskBrief(task, briefCtx);
  const driftDetail = await computeSpecDrift(input.cwd, input.baselinePath, plan);

  if (input.dryRun) {
    if (driftDetail !== null) {
      throw new MissionRunError('E_MISSION_SPEC_DRIFT', `规格与基线锁不一致（${driftDetail}）`);
    }
    return {
      report: {
        missionCommand: 'run',
        ok: true,
        final: 'dry_run',
        taskId: task.id,
        phase: task.phase,
        workspace,
        dryRun: true,
        resumed: false,
        attempts: [{ attempt: 0, prompt: firstBrief, agent: null, acceptance: null }],
        guard: null,
        pendingDecision: null,
        phaseGate: null,
        state: null,
        changelog: null,
        commit: null,
        evidenceDir: null,
      },
      exitCode: 0,
      result: null,
    };
  }

  const ref = {
    cwd: input.cwd,
    specAbs: loaded.specAbs,
    workspace,
    taskId: task.id,
  };
  const statePath = stateFilePath(ref);
  const existing = input.fresh ? null : await readMissionState(statePath);
  assertExistingStateUsable(existing, task.id, input, statePath, plan.backlog.spec.hash);

  const resumed = existing !== null;
  const budget =
    input.budget !== null ? toStateBudget(input.budget) : (existing?.budget ?? configBudget);
  const evidenceAbs = resolveEvidenceDir(input, existing, statePath, task.id);
  let state: MissionState;
  if (existing === null) {
    state = newMissionState({
      ref,
      spec: plan.backlog.spec,
      budget,
      humanGate,
      baselinePath: input.baselinePath,
      evidenceDir: displayPath(input.cwd, evidenceAbs),
    });
  } else {
    state = existing;
    markInterruptedAttempts(state);
    state.humanGate = humanGate;
    state.budget = budget;
    if (input.baselinePath !== null) state.baselinePath = input.baselinePath;
    if (state.evidenceDir === null) state.evidenceDir = displayPath(input.cwd, evidenceAbs);
  }

  const emitEvent = (kind: string, data: Record<string, unknown> = {}): void => {
    emitMissionEvent(input.onEvent, kind, task.id, data);
  };
  emitEvent('mission.run.started', {
    resumed,
    attemptStart: state.task.attempts.length,
    humanGate,
    missionProtocol: MISSION_PROTOCOL_VERSION,
    missionResultSchema: MISSION_RESULT_SCHEMA_VERSION,
    cliVersion: VERSION,
  });

  if (isAborted(input)) {
    return finalizeInterrupted({
      input,
      task,
      workspace,
      state,
      statePath,
      prompts: new Map(),
      resumed,
    });
  }

  if (state.status === 'passed') {
    await writeMissionState(statePath, state);
    return finish({
      input,
      task,
      workspace,
      state,
      statePath,
      final: 'passed',
      guardViolations: [],
      driftDetail: null,
      prompts: new Map(),
      resumed: true,
      events: [
        {
          kind: 'mission.run.finished',
          data: {
            final: 'passed',
            tokens: state.usage.tokens,
            costUsd: state.usage.costUsd,
            alreadyDone: true,
          },
        },
      ],
    });
  }

  // 阶段门禁失败后的 resume：任务已完成，只需重跑门禁
  const gateRetry = await resumePhaseGateIfFailed({
    input,
    task,
    workspace,
    state,
    statePath,
    timeoutSec,
  });
  if (gateRetry !== null) return gateRetry;

  // 规格漂移：人闸 → 等待批准；无人闸 → 自动接受并以当前规格为新基线
  if (driftDetail !== null) {
    if (humanGate) {
      state.pendingDecision = {
        kind: 'spec_drift',
        detail: driftDetail,
        createdAt: new Date().toISOString(),
      };
      setMissionStatus(state, 'awaiting_human');
      await writeMissionState(statePath, state);
      return finish({
        input,
        task,
        workspace,
        state,
        statePath,
        final: 'awaiting_human',
        guardViolations: [],
        driftDetail,
        prompts: new Map(),
        resumed,
        events: [
          {
            kind: 'mission.run.finished',
            data: {
              final: 'awaiting_human',
              pendingKind: 'spec_drift',
              tokens: state.usage.tokens,
              costUsd: state.usage.costUsd,
            },
          },
        ],
      });
    }
    if (state.baselinePath !== null) {
      await writeLockFile(input.cwd, state.baselinePath, plan);
    }
    state.approvals.push({
      kind: 'spec_drift',
      mode: 'auto',
      at: new Date().toISOString(),
      detail: driftDetail,
    });
  }

  const runner =
    input.runAgent ??
    ((req: AgentRunRequest) =>
      runAgentWithRuntime(req, {
        dataDir: input.dataDir,
        timeoutSec,
        catalogDir: input.catalogDir ?? null,
        // 能力装配事件（MCP / skills）回传给平台，便于诊断 headless 与桌面端的能力差异。
        ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {}),
      }));

  // P0 门禁：验收资产（命令引用的脚本/目录）+ 构建清单 + CHANGELOG 台账都纳入保护
  const changelogAbs = loaded.changelogAbs ?? join(dirname(loaded.specAbs), 'CHANGELOG.md');
  const frozenPaths = uniquePaths([
    ...(input.frozenPaths ?? []),
    ...(config.guard.protectManifests ? existingManifestPaths(workspace) : []),
    ...config.guard.extraFrozenPaths,
  ]);
  const guardConfig = defaultGuardConfig({
    frozenPaths,
    acceptancePaths: await discoverAcceptancePaths(workspace, task.acceptanceCommands),
  });
  const guardDocs = [
    loaded.specAbs,
    ...(loaded.decisionsAbs !== null ? [loaded.decisionsAbs] : []),
  ];
  const guardLedger = uniquePaths([
    changelogAbs,
    // 并行 worktree 模式：工作区自己的台账也必须防伪（合并后会进入主分支）
    ...(existsSync(join(workspace, 'CHANGELOG.md')) ? [join(workspace, 'CHANGELOG.md')] : []),
  ]);
  let guardBaseline = await snapshotProtected({
    workspace,
    config: guardConfig,
    docs: guardDocs,
    ledger: guardLedger,
  });
  let baselineLines = await collectAddedLines(workspace);

  const catalogCard =
    input.catalogDir !== null && input.catalogDir !== undefined
      ? resolveActiveCatalogEntry(input.catalogDir)
      : null;
  const maxAttempts = Math.max(0, input.maxRepair) + 1;
  const initialAttempts = state.task.attempts.length;
  const prompts = new Map<number, string>();
  let guardViolations: GuardViolation[] = [];
  let final: MissionFinal = initialAttempts >= maxAttempts ? 'no_progress' : 'failed';
  let pendingDecision: PendingDecision | null = null;
  // 同一次调用内保留完整验收输出，供修复任务书使用；resume 时退化为状态记录
  let lastAcceptance: AcceptanceReport | null = null;

  for (let attempt = state.task.attempts.length; attempt < maxAttempts; attempt += 1) {
    if (isAborted(input)) {
      return finalizeInterrupted({
        input,
        task,
        workspace,
        state,
        statePath,
        prompts,
        resumed,
      });
    }
    if (budgetExhausted(state.usage, state.budget)) {
      final = 'budget_exceeded';
      setMissionStatus(state, 'budget_exceeded');
      break;
    }

    const prompt =
      attempt === 0
        ? firstBrief
        : buildRepairBrief(task, lastAcceptance ?? acceptanceFromState(state), attempt);
    prompts.set(attempt, prompt);
    const startedWall = Date.now();
    const record: AttemptRecord = {
      attempt,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      outcome: 'running',
      agentStatus: null,
      acceptanceOk: null,
      failedCommands: [],
      signature: null,
      guardViolations: 0,
      usage: emptyUsage(),
    };
    state.task.attempts.push(record);
    setMissionStatus(state, 'running');
    await writeMissionState(statePath, state);

    const attemptModel = resolveModel(
      input.model ?? (catalogCard !== null ? catalogCard.model : null),
      config.models,
      attempt,
    );
    emitEvent('mission.attempt.started', { attempt, model: attemptModel });

    let agent: AgentRunResult;
    try {
      agent = await runner({
        task,
        prompt,
        workspace,
        attempt,
        model: attemptModel,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
    } catch (e) {
      if (isAborted(input)) {
        return finalizeInterrupted({
          input,
          task,
          workspace,
          state,
          statePath,
          prompts,
          resumed,
          record,
          startedWall,
        });
      }
      record.outcome = 'error';
      record.agentStatus = 'error';
      record.finishedAt = new Date().toISOString();
      record.usage.wallMs = Date.now() - startedWall;
      addUsage(state, record.usage);
      await writeMissionState(statePath, state);
      emitEvent('mission.attempt.finished', {
        attempt,
        outcome: 'error',
        wallMs: record.usage.wallMs,
        tokens: record.usage.tokens,
        costUsd: record.usage.costUsd,
      });
      throw e;
    }
    record.agentStatus = agent.status;

    if (isAborted(input)) {
      return finalizeInterrupted({
        input,
        task,
        workspace,
        state,
        statePath,
        prompts,
        resumed,
        record,
        startedWall,
        ...(agent.usage !== undefined ? { agentUsage: agent.usage } : {}),
      });
    }

    const afterAgent = await guardCheck({
      workspace,
      config: guardConfig,
      docs: guardDocs,
      ledger: guardLedger,
      baseline: guardBaseline,
      baselineLines,
    });
    const agentStep = await handleGuard({
      afterAgent,
      humanGate,
      workspace,
      config: guardConfig,
      docs: guardDocs,
      ledger: guardLedger,
      baselineLines,
      state,
    });
    guardViolations = mergeViolations(guardViolations, afterAgent);
    emitGuardViolations(input, task.id, afterAgent);
    if (agentStep.action !== 'continue') {
      record.outcome = 'blocked';
      record.guardViolations = afterAgent.length;
      record.finishedAt = new Date().toISOString();
      record.usage.wallMs = Date.now() - startedWall;
      record.usage.tokens = agent.usage?.tokens ?? 0;
      record.usage.costUsd = agent.usage?.costUsd ?? 0;
      addUsage(state, record.usage);
      await writeAttemptEvidence(evidenceAbs, record.attempt, prompt, agent, null);
      emitAttemptFinished(input, task.id, record);
      if (agentStep.action === 'awaiting_human') {
        state.pendingDecision = agentStep.decision ?? null;
        pendingDecision = agentStep.decision ?? null;
        final = 'awaiting_human';
        setMissionStatus(state, 'awaiting_human');
      } else {
        final = 'blocked';
        setMissionStatus(state, 'blocked');
      }
      await writeMissionState(statePath, state);
      break;
    }
    if (agentStep.baseline !== null) {
      guardBaseline = agentStep.baseline;
      baselineLines = agentStep.baselineLines ?? baselineLines;
    }

    const results = await runAcceptanceCommands(
      task.acceptanceCommands,
      workspace,
      timeoutSec,
      input.signal,
    );
    const acceptance = evaluateAcceptance(results);

    if (isAborted(input)) {
      return finalizeInterrupted({
        input,
        task,
        workspace,
        state,
        statePath,
        prompts,
        resumed,
        record,
        startedWall,
        ...(agent.usage !== undefined ? { agentUsage: agent.usage } : {}),
      });
    }

    const afterAcceptance = await guardCheck({
      workspace,
      config: guardConfig,
      docs: guardDocs,
      ledger: guardLedger,
      baseline: guardBaseline,
      baselineLines,
    });
    const acceptanceStep = await handleGuard({
      afterAgent: afterAcceptance,
      humanGate,
      workspace,
      config: guardConfig,
      docs: guardDocs,
      ledger: guardLedger,
      baselineLines,
      state,
    });
    guardViolations = mergeViolations(guardViolations, afterAcceptance);
    emitGuardViolations(input, task.id, afterAcceptance);

    const wallMs = Date.now() - startedWall;
    record.usage = {
      tokens: agent.usage?.tokens ?? 0,
      costUsd: agent.usage?.costUsd ?? 0,
      wallMs,
    };
    addUsage(state, record.usage);
    record.acceptanceOk = acceptance.ok;
    record.failedCommands = acceptance.failedCommands;
    record.signature = acceptance.signature;
    lastAcceptance = acceptance;
    record.finishedAt = new Date().toISOString();
    record.guardViolations = afterAgent.length + afterAcceptance.length;
    await writeAttemptEvidence(evidenceAbs, attempt, prompt, agent, acceptance);

    if (acceptanceStep.action !== 'continue') {
      record.outcome = 'blocked';
      emitAttemptFinished(input, task.id, record);
      if (acceptanceStep.action === 'awaiting_human') {
        state.pendingDecision = acceptanceStep.decision ?? null;
        pendingDecision = acceptanceStep.decision ?? null;
        final = 'awaiting_human';
        setMissionStatus(state, 'awaiting_human');
      } else {
        final = 'blocked';
        setMissionStatus(state, 'blocked');
      }
      await writeMissionState(statePath, state);
      break;
    }
    if (acceptanceStep.baseline !== null) {
      guardBaseline = acceptanceStep.baseline;
      baselineLines = acceptanceStep.baselineLines ?? baselineLines;
    }

    if (acceptance.ok) {
      record.outcome = 'passed';
      emitAttemptFinished(input, task.id, record);
      final = 'passed';
      setMissionStatus(state, 'passed');
      await writeMissionState(statePath, state);
      break;
    }

    const previous = state.task.attempts
      .slice(0, -1)
      .reverse()
      .find((a) => a.outcome === 'acceptance_failed');
    if (
      previous !== undefined &&
      previous.signature !== null &&
      previous.signature === acceptance.signature
    ) {
      record.outcome = 'no_progress';
      emitAttemptFinished(input, task.id, record);
      final = 'no_progress';
      setMissionStatus(state, 'failed');
      await writeMissionState(statePath, state);
      break;
    }
    record.outcome = 'acceptance_failed';
    emitAttemptFinished(input, task.id, record);
    await writeMissionState(statePath, state);
    if (budgetExhausted(state.usage, state.budget)) {
      final = 'budget_exceeded';
      setMissionStatus(state, 'budget_exceeded');
      await writeMissionState(statePath, state);
      break;
    }
  }

  if (final === 'failed' && state.task.attempts.length === initialAttempts) {
    final = 'no_progress';
    setMissionStatus(state, 'failed');
  }
  await writeMissionState(statePath, state);

  let changelog: MissionRunReport['changelog'] = null;
  let committed: MissionRunReport['commit'] = null;
  let phaseGate: PhaseGateReport | null = null;
  if (final === 'passed' && input.writeChangelog) {
    const done = await finishPassedTask({
      input,
      task,
      plan,
      config,
      humanGate,
      workspace,
      timeoutSec,
      state,
      statePath,
      changelogAbs,
    });
    changelog = done.changelog;
    committed = done.commit;
    phaseGate = done.phaseGate;
    final = done.final;
    if (done.pendingDecision !== null) pendingDecision = done.pendingDecision;
  }

  // 终态只发一条事件，避免 text 模式出现 stopped + finished 两行
  const terminalEvent: FinishEvent =
    final === 'passed'
      ? {
          kind: 'mission.run.finished',
          data: {
            final,
            tokens: state.usage.tokens,
            costUsd: state.usage.costUsd,
            attempts: state.task.attempts.length,
          },
        }
      : {
          kind: 'mission.stopped',
          data: {
            final,
            pendingKind: pendingDecision?.kind ?? null,
            tokens: state.usage.tokens,
            costUsd: state.usage.costUsd,
          },
        };
  return finish({
    input,
    task,
    workspace,
    state,
    statePath,
    final,
    guardViolations,
    driftDetail: null,
    prompts,
    resumed,
    pendingDecision,
    phaseGate,
    changelog,
    commit: committed,
    events: [terminalEvent],
  });
}

interface FinishPassedArgs {
  input: MissionRunInput;
  task: SpecTask;
  plan: MissionPlan;
  config: MissionConfig;
  humanGate: boolean;
  workspace: string;
  timeoutSec: number;
  state: MissionState;
  statePath: string;
  changelogAbs: string;
}

interface FinishPassedResult {
  changelog: MissionRunReport['changelog'];
  commit: MissionRunReport['commit'];
  phaseGate: PhaseGateReport | null;
  final: MissionFinal;
  pendingDecision: PendingDecision | null;
}

/** 任务通过后的收尾：CHANGELOG → commit → 阶段门禁 */
async function finishPassedTask(args: FinishPassedArgs): Promise<FinishPassedResult> {
  await appendChangelog(args.changelogAbs, args.task);
  const changelog = { file: displayPath(args.input.cwd, args.changelogAbs), appended: true };
  const commit = args.input.commit
    ? await tryGitCommit(args.workspace, formatCommitMessage(args.task))
    : null;
  const gateResult = await runPostPassPhaseGate({
    plan: args.plan,
    task: args.task,
    config: args.config,
    humanGate: args.humanGate,
    workspace: args.workspace,
    timeoutSec: args.timeoutSec,
    state: args.state,
  });
  if (gateResult.phaseGate === null) {
    return { changelog, commit, phaseGate: null, final: 'passed', pendingDecision: null };
  }
  emitMissionEvent(args.input.onEvent, 'mission.phase_gate.finished', args.task.id, {
    phase: gateResult.phaseGate.phase,
    status: gateResult.phaseGate.status,
    failedCommands: gateResult.phaseGate.failedCommands,
  });
  if (gateResult.final !== 'passed') {
    setMissionStatus(
      args.state,
      gateResult.final === 'awaiting_human' ? 'awaiting_human' : 'phase_gate_failed',
    );
  }
  await writeMissionState(args.statePath, args.state);
  return {
    changelog,
    commit,
    phaseGate: gateResult.phaseGate,
    final: gateResult.final,
    pendingDecision: gateResult.pendingDecision,
  };
}

/** status=phase_gate_failed 时只重跑门禁；否则返回 null 继续正常流程 */
async function resumePhaseGateIfFailed(args: {
  input: MissionRunInput;
  task: SpecTask;
  workspace: string;
  state: MissionState;
  statePath: string;
  timeoutSec: number;
}): Promise<MissionRunExecution | null> {
  if (args.state.status !== 'phase_gate_failed') return null;
  const failed = Object.entries(args.state.phaseGates).find(([, gate]) => gate.status === 'failed');
  if (failed === undefined) return null;
  const [phase, record] = failed;
  const gate: PhaseGateReport =
    record.commands.length === 0
      ? { phase, status: 'skipped', commands: [], failedCommands: [] }
      : await runPhaseGate(phase, record.commands, args.workspace, args.timeoutSec, args.state);
  setMissionStatus(args.state, gate.status === 'failed' ? 'phase_gate_failed' : 'passed');
  await writeMissionState(args.statePath, args.state);
  return finish({
    input: args.input,
    task: args.task,
    workspace: args.workspace,
    state: args.state,
    statePath: args.statePath,
    final: gate.status === 'failed' ? 'phase_gate_failed' : 'passed',
    guardViolations: [],
    driftDetail: null,
    prompts: new Map(),
    resumed: true,
    phaseGate: gate,
    events: [
      {
        kind: 'mission.phase_gate.finished',
        data: {
          phase: gate.phase,
          status: gate.status,
          failedCommands: gate.failedCommands,
        },
      },
      {
        kind: gate.status === 'failed' ? 'mission.stopped' : 'mission.run.finished',
        data: {
          final: gate.status === 'failed' ? 'phase_gate_failed' : 'passed',
          tokens: args.state.usage.tokens,
          costUsd: args.state.usage.costUsd,
        },
      },
    ],
  });
}

function emitGuardViolations(
  input: MissionRunInput,
  taskId: string,
  violations: readonly GuardViolation[],
): void {
  if (violations.length === 0) return;
  emitMissionEvent(input.onEvent, 'mission.guard.violation', taskId, {
    codes: [...new Set(violations.map((v) => v.code))],
    paths: [...new Set(violations.map((v) => v.path))],
  });
}

function emitAttemptFinished(input: MissionRunInput, taskId: string, record: AttemptRecord): void {
  emitMissionEvent(input.onEvent, 'mission.attempt.finished', taskId, {
    attempt: record.attempt,
    outcome: record.outcome,
    acceptanceOk: record.acceptanceOk,
    failedCommands: record.failedCommands,
    guardViolations: record.guardViolations,
    wallMs: record.usage.wallMs,
    tokens: record.usage.tokens,
    costUsd: record.usage.costUsd,
  });
}

interface GuardStepResult {
  action: 'continue' | 'blocked' | 'awaiting_human';
  decision: PendingDecision | null;
  baseline: GuardSnapshot | null;
  baselineLines: AddedLine[] | null;
}

/** 违规分流：作弊永远硬拦；契约变更按 humanGate 决定「等人工」还是「自动接受」 */
async function handleGuard(args: {
  afterAgent: GuardViolation[];
  humanGate: boolean;
  workspace: string;
  config: GuardConfig;
  docs: readonly string[];
  ledger: readonly string[];
  baselineLines: readonly AddedLine[];
  state: MissionState;
}): Promise<GuardStepResult> {
  if (args.afterAgent.length === 0) {
    return { action: 'continue', decision: null, baseline: null, baselineLines: null };
  }
  const cheat = args.afterAgent.filter((v) => CHEAT_CODES.has(v.code));
  if (cheat.length > 0) {
    return { action: 'blocked', decision: null, baseline: null, baselineLines: null };
  }
  const contract = args.afterAgent.filter((v) => CONTRACT_CODES.has(v.code));
  if (contract.length === 0) {
    return { action: 'blocked', decision: null, baseline: null, baselineLines: null };
  }
  const detail = summarizeViolations(contract);
  if (args.humanGate) {
    return {
      action: 'awaiting_human',
      decision: { kind: 'contract_change', detail, createdAt: new Date().toISOString() },
      baseline: null,
      baselineLines: null,
    };
  }
  args.state.approvals.push({
    kind: 'contract_change',
    mode: 'auto',
    at: new Date().toISOString(),
    detail,
  });
  const baseline = await snapshotProtected({
    workspace: args.workspace,
    config: args.config,
    docs: args.docs,
    ledger: args.ledger,
  });
  const baselineLines = await collectAddedLines(args.workspace);
  return { action: 'continue', decision: null, baseline, baselineLines };
}

interface ReportInput {
  input: MissionRunInput;
  task: SpecTask;
  workspace: string;
  state: MissionState;
  statePath: string;
  final: MissionFinal;
  guardViolations: GuardViolation[];
  driftDetail: string | null;
  prompts: ReadonlyMap<number, string>;
  resumed: boolean;
  pendingDecision?: PendingDecision | null;
  phaseGate?: PhaseGateReport | null;
  changelog?: MissionRunReport['changelog'];
  commit?: MissionRunReport['commit'];
}

interface InterruptedInput {
  input: MissionRunInput;
  task: SpecTask;
  workspace: string;
  state: MissionState;
  statePath: string;
  prompts: ReadonlyMap<number, string>;
  resumed: boolean;
  record?: AttemptRecord;
  startedWall?: number;
  agentUsage?: { tokens: number; costUsd: number };
}

/**
 * 中止收尾：把当前 attempt 标为 interrupted、落盘状态、发事件，
 * 返回 final='interrupted' 的报告（不再跑验收/提交/台账）。
 */
async function finalizeInterrupted(args: InterruptedInput): Promise<MissionRunExecution> {
  const { record } = args;
  if (record !== undefined) {
    record.outcome = 'interrupted';
    record.agentStatus = record.agentStatus ?? 'interrupted';
    record.finishedAt = new Date().toISOString();
    const wallMs =
      args.startedWall === undefined ? record.usage.wallMs : Date.now() - args.startedWall;
    record.usage = {
      tokens: args.agentUsage?.tokens ?? record.usage.tokens,
      costUsd: args.agentUsage?.costUsd ?? record.usage.costUsd,
      wallMs,
    };
    addUsage(args.state, record.usage);
    emitMissionEvent(args.input.onEvent, 'mission.attempt.finished', args.task.id, {
      attempt: record.attempt,
      outcome: 'interrupted',
      wallMs,
      tokens: record.usage.tokens,
      costUsd: record.usage.costUsd,
    });
  }
  setMissionStatus(args.state, 'interrupted');
  await writeMissionState(args.statePath, args.state);
  return finish({
    input: args.input,
    task: args.task,
    workspace: args.workspace,
    state: args.state,
    statePath: args.statePath,
    final: 'interrupted',
    guardViolations: [],
    driftDetail: null,
    prompts: args.prompts,
    resumed: args.resumed,
    events: [
      {
        kind: 'mission.run.finished',
        data: {
          final: 'interrupted',
          tokens: args.state.usage.tokens,
          costUsd: args.state.usage.costUsd,
        },
      },
    ],
  });
}

interface FinishEvent {
  kind: string;
  data?: Record<string, unknown>;
}

interface FinishArgs extends ReportInput {
  /** 终态事件；在 result 落盘之后按序发出 */
  events: readonly FinishEvent[];
}

/**
 * 终态收尾：先落 result（失败降级），再发终态事件。
 * 保证事件消费方收到 finished/stopped 时，result.json 已是本次运行的结果。
 */
async function finish(args: FinishArgs): Promise<MissionRunExecution> {
  const execution = buildReport(args);
  if (execution.result !== null) {
    await writeMissionResult(
      {
        cwd: args.input.cwd,
        taskId: args.task.id,
        evidenceDir: execution.report.evidenceDir,
        dryRun: args.input.dryRun,
      },
      execution.result,
    ).catch(() => undefined); // 写盘失败只丢 result，不改变本次执行结果
  }
  for (const event of args.events) {
    emitMissionEvent(args.input.onEvent, event.kind, args.task.id, event.data ?? {});
  }
  return execution;
}

function buildReport(args: ReportInput): MissionRunExecution {
  const unique = mergeViolations(args.guardViolations);
  const stateSummary = {
    ...summarizeState(args.state),
    file: displayPath(args.input.cwd, args.statePath),
  };
  const guard: MissionRunReport['guard'] =
    args.driftDetail === null
      ? { violations: unique, summary: summarizeViolations(unique) }
      : {
          violations: [
            ...unique,
            {
              code: 'E_GUARD_SPEC_MODIFIED',
              path: args.state.spec.file,
              detail: args.driftDetail,
            },
          ],
          summary: args.driftDetail,
        };
  const pendingDecision = args.pendingDecision ?? args.state.pendingDecision;
  const changelog = args.changelog ?? null;
  const commit = args.commit ?? null;
  const phaseGate = args.phaseGate ?? null;
  const report: MissionRunReport = {
    missionCommand: 'run',
    ok: args.final === 'passed',
    final: args.final,
    taskId: args.task.id,
    phase: args.task.phase,
    workspace: args.workspace,
    dryRun: false,
    resumed: args.resumed,
    attempts: args.state.task.attempts.map((a) => ({
      attempt: a.attempt,
      prompt: args.prompts.get(a.attempt) ?? '',
      agent: a.agentStatus === null ? null : { status: a.agentStatus as 'completed', detail: '' },
      acceptance:
        a.acceptanceOk === null
          ? null
          : {
              ok: a.acceptanceOk,
              results: [],
              failedCommands: a.failedCommands,
              signature: a.signature ?? '',
            },
    })),
    guard,
    pendingDecision,
    phaseGate,
    state: stateSummary,
    changelog,
    commit,
    evidenceDir: args.state.evidenceDir,
  };
  const result: MissionResultFile = {
    schemaVersion: MISSION_RESULT_SCHEMA_VERSION,
    missionProtocol: MISSION_PROTOCOL_VERSION,
    cliVersion: VERSION,
    missionCommand: 'run',
    missionId: args.state.missionId,
    taskId: args.task.id,
    phase: args.task.phase,
    final: args.final,
    status: args.state.status,
    ok: args.final === 'passed',
    workspace: args.workspace,
    spec: args.state.spec,
    createdAt: args.state.createdAt,
    updatedAt: args.state.updatedAt,
    finishedAt: new Date().toISOString(),
    usage: args.state.usage,
    budget: args.state.budget,
    humanGate: args.state.humanGate,
    dryRun: false,
    attempts: args.state.task.attempts.map((a) => ({
      attempt: a.attempt,
      outcome: a.outcome,
      agentStatus: a.agentStatus,
      acceptanceOk: a.acceptanceOk,
      failedCommands: a.failedCommands,
      guardViolations: a.guardViolations,
      usage: a.usage,
      startedAt: a.startedAt,
      finishedAt: a.finishedAt,
      signature: a.signature,
    })),
    guard,
    pendingDecision,
    phaseGate,
    changelog,
    commit,
    evidenceDir: args.state.evidenceDir,
    error: null,
  };
  return {
    report,
    exitCode: exitCodeFor(args.final),
    result,
  };
}

function exitCodeFor(final: MissionFinal): number {
  if (final === 'passed' || final === 'dry_run') return 0;
  if (final === 'awaiting_human') return 3;
  if (final === 'budget_exceeded') return 4;
  // 与 program.ts EXIT.INTERRUPTED 对齐
  if (final === 'interrupted') return 5;
  return 1;
}

interface PostPassGateResult {
  final: MissionFinal;
  phaseGate: PhaseGateReport | null;
  pendingDecision: PendingDecision | null;
}

/** 任务通过后的阶段门禁决策：不闭环 → 无动作；未配置命令 → skipped；人闸 → pending；否则直接执行 */
async function runPostPassPhaseGate(args: {
  plan: MissionPlan;
  task: SpecTask;
  config: MissionConfig;
  humanGate: boolean;
  workspace: string;
  timeoutSec: number;
  state: MissionState;
}): Promise<PostPassGateResult> {
  const { plan, task, state } = args;
  if (!isPhaseClosedWith(plan.backlog, task.phase, task.id)) {
    return { final: 'passed', phaseGate: null, pendingDecision: null };
  }
  const commands = resolvePhaseGateCommands(args.config.phaseGates, task.phase);
  if (commands.length === 0) {
    state.phaseGates[task.phase] = {
      status: 'skipped',
      commands: [],
      at: new Date().toISOString(),
      failedCommands: [],
    };
    return {
      final: 'passed',
      phaseGate: { phase: task.phase, status: 'skipped', commands: [], failedCommands: [] },
      pendingDecision: null,
    };
  }
  if (args.humanGate) {
    const at = new Date().toISOString();
    state.phaseGates[task.phase] = {
      status: 'pending',
      commands,
      at,
      failedCommands: [],
    };
    const decision: PendingDecision = {
      kind: 'phase_gate',
      detail: `阶段 ${task.phase} 已闭环，门禁待人工批准：${commands.join(' && ')}`,
      createdAt: at,
      phase: task.phase,
      commands,
    };
    state.pendingDecision = decision;
    return {
      final: 'awaiting_human',
      phaseGate: { phase: task.phase, status: 'pending', commands, failedCommands: [] },
      pendingDecision: decision,
    };
  }
  const gate = await runPhaseGate(task.phase, commands, args.workspace, args.timeoutSec, state);
  return {
    final: gate.status === 'failed' ? 'phase_gate_failed' : 'passed',
    phaseGate: gate,
    pendingDecision: null,
  };
}

/** 执行阶段门禁并写入状态；命令为空由调用方按 skipped 处理 */
async function runPhaseGate(
  phase: string,
  commands: readonly string[],
  workspace: string,
  timeoutSec: number,
  state: MissionState,
): Promise<PhaseGateReport> {
  const results = await runAcceptanceCommands(commands, workspace, timeoutSec);
  const report = evaluateAcceptance(results);
  const gate: PhaseGateReport = {
    phase,
    status: report.ok ? 'passed' : 'failed',
    commands: [...commands],
    failedCommands: report.failedCommands,
  };
  state.phaseGates[phase] = {
    status: gate.status,
    commands: gate.commands,
    at: new Date().toISOString(),
    failedCommands: gate.failedCommands,
  };
  state.updatedAt = new Date().toISOString();
  return gate;
}

function resolveModel(
  override: string | null,
  models: MissionModels,
  attempt: number,
): string | null {
  if (override !== null) return override;
  return attempt === 0 ? models.executor : models.repair;
}

function toStateBudget(input: MissionBudgetInput | MissionBudget): MissionBudget {
  if ('maxTokensPerTask' in input) return input;
  return {
    maxTokensPerTask: input.maxTokens,
    maxUsdPerTask: input.maxUsd,
    maxWallSecPerTask: input.maxWallSec,
  };
}

function acceptanceFromState(state: MissionState): AcceptanceReport {
  const last = state.task.attempts[state.task.attempts.length - 1];
  if (last === undefined) {
    return { ok: false, results: [], failedCommands: [], signature: '' };
  }
  return {
    ok: last.acceptanceOk === true,
    results: [],
    failedCommands: last.failedCommands,
    signature: last.signature ?? '',
  };
}

interface GuardCheckInput {
  workspace: string;
  config: GuardConfig;
  docs: readonly string[];
  ledger: readonly string[];
  baseline: GuardSnapshot;
  baselineLines: readonly AddedLine[];
}

async function guardCheck(input: GuardCheckInput): Promise<GuardViolation[]> {
  const currentLines = await collectAddedLines(input.workspace);
  const newLines = diffAddedLines(currentLines, input.baselineLines);
  const existingTestPaths = new Set(
    Object.keys(input.baseline.files).filter((p) => isTestPath(p, input.config.testPathPatterns)),
  );
  const fromLines = scanAddedLines(newLines, input.config, { existingTestPaths });
  const after = await snapshotProtected({
    workspace: input.workspace,
    config: input.config,
    docs: input.docs,
    ledger: input.ledger,
  });
  const fromSnapshot = compareSnapshots(input.baseline, after, input.config);
  return mergeViolations(fromLines, fromSnapshot);
}

async function computeSpecDrift(
  cwd: string,
  baselinePath: string | null,
  plan: MissionPlan,
): Promise<string | null> {
  if (baselinePath === null) return null;
  const abs = resolve(cwd, baselinePath);
  if (!existsSync(abs)) {
    throw new MissionRunError(
      'E_MISSION_BASELINE_NOT_FOUND',
      `基线锁不存在：${baselinePath}（先运行 mission plan 生成）`,
    );
  }
  const baseline = parseSpecLockJson(await readFile(abs, 'utf8'));
  if (baseline === null) {
    throw new MissionRunError(
      'E_MISSION_BASELINE_INVALID',
      `基线文件不是合法的 spec.lock.json：${baselinePath}`,
    );
  }
  const drift = diffSpecLock(baseline, plan.lock);
  if (!drift.hasDrift) return null;
  const detail = [
    drift.sectionChanges.changed.length > 0 ? `小节 ${drift.sectionChanges.changed.join(',')}` : '',
    drift.taskChanges.changed.length > 0 ? `任务 ${drift.taskChanges.changed.join(',')}` : '',
    drift.taskChanges.added.length > 0 ? `新增 ${drift.taskChanges.added.join(',')}` : '',
    drift.taskChanges.removed.length > 0 ? `删除 ${drift.taskChanges.removed.join(',')}` : '',
  ]
    .filter((s) => s.length > 0)
    .join('; ');
  return detail.length > 0 ? detail : 'spec hash 变化';
}

async function writeLockFile(cwd: string, baselinePath: string, plan: MissionPlan): Promise<void> {
  const abs = resolve(cwd, baselinePath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, `${JSON.stringify(plan.lock, null, 2)}\n`, 'utf8');
}

async function runAcceptanceCommands(
  commands: readonly string[],
  cwd: string,
  timeoutSec: number,
  signal?: AbortSignal,
): Promise<CommandResult[]> {
  const results: CommandResult[] = [];
  for (const command of commands) {
    if (signal?.aborted === true) break;
    results.push(await runOneCommand(command, cwd, timeoutSec * 1000, signal));
  }
  return results;
}

async function runOneCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommandResult> {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execFileP(command, {
      cwd,
      timeout: timeoutMs,
      shell: true,
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024,
      ...(signal !== undefined ? { signal } : {}),
    });
    return {
      command,
      exitCode: 0,
      stdout: String(stdout),
      stderr: String(stderr),
      durationMs: Date.now() - start,
      timedOut: false,
    };
  } catch (e) {
    const err = e as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
      signal?: string;
      message: string;
    };
    const timedOut = err.killed === true || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM';
    return {
      command,
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message,
      durationMs: Date.now() - start,
      timedOut,
    };
  }
}

function resolveEvidenceDir(
  input: MissionRunInput,
  existing: MissionState | null,
  statePath: string,
  taskId: string,
): string {
  if (existing?.evidenceDir !== null && existing?.evidenceDir !== undefined) {
    return resolve(input.cwd, existing.evidenceDir);
  }
  if (input.evidenceDir !== null) return resolve(input.cwd, input.evidenceDir);
  const root = join(dirname(dirname(statePath)), 'runs');
  return join(root, `${taskId}-${stamp(new Date())}`);
}

async function writeAttemptEvidence(
  runDir: string,
  attempt: number,
  prompt: string,
  agent: AgentRunResult,
  acceptance: AcceptanceReport | null,
): Promise<void> {
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, `attempt-${attempt}-prompt.md`), prompt, 'utf8');
  if (acceptance !== null) {
    await writeFile(
      join(runDir, `attempt-${attempt}-acceptance.json`),
      `${JSON.stringify(acceptance, null, 2)}\n`,
      'utf8',
    );
  }
  await writeFile(
    join(runDir, `attempt-${attempt}-agent.json`),
    `${JSON.stringify(agent, null, 2)}\n`,
    'utf8',
  );
}

async function appendChangelog(path: string, task: SpecTask): Promise<void> {
  const existing = existsSync(path) ? await readFile(path, 'utf8') : '';
  const entry: ChangelogEntry = {
    taskId: task.id,
    date: new Date().toISOString().slice(0, 10),
    acceptance: describeAcceptance(task),
    result: '通过（退出码 0）',
    note: 'mission auto',
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, appendChangelogEntry(existing, entry), 'utf8');
}

async function tryGitCommit(
  workspace: string,
  message: string,
): Promise<{ committed: boolean; commitId: string | null; reason: string | null }> {
  if (!existsSync(join(workspace, '.git'))) {
    return { committed: false, commitId: null, reason: 'not a git repository' };
  }
  const gitBin = resolveGitBinary();
  try {
    try {
      await execFileP(gitBin, ['add', '-A', '--', '.', ':(exclude).shanhai'], {
        cwd: workspace,
        windowsHide: true,
      });
    } catch {
      await execFileP(gitBin, ['add', '-A'], { cwd: workspace, windowsHide: true });
    }
    await execFileP(gitBin, ['commit', '-m', message], { cwd: workspace, windowsHide: true });
    const { stdout } = await execFileP(gitBin, ['rev-parse', '--short', 'HEAD'], {
      cwd: workspace,
      windowsHide: true,
    });
    return { committed: true, commitId: String(stdout).trim(), reason: null };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    const detail = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || err.message;
    return { committed: false, commitId: null, reason: clip(detail, 400) };
  }
}

function uniquePaths(paths: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of paths) {
    const key = item.replace(/\\/g, '/');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 真实执行：bootstrap runtime + 当前 profile 的模型（mission 不接受 mock provider） */
async function runAgentWithRuntime(
  req: AgentRunRequest,
  opts: {
    dataDir: string;
    timeoutSec: number;
    catalogDir: string | null;
    onEvent?: MissionEventListener;
  },
): Promise<AgentRunResult> {
  const catalogCard = opts.catalogDir !== null ? resolveActiveCatalogEntry(opts.catalogDir) : null;
  const windowTokens =
    opts.catalogDir !== null ? resolveWindowTokensFromCatalog(opts.catalogDir) : undefined;
  let model: string;
  let provider: OpenAiCompatibleProvider;
  if (opts.catalogDir !== null) {
    // AgentHub 托管：catalog 是唯一事实源，完全不写 profile。
    if (catalogCard === null || catalogCard.apiKey.length === 0) {
      throw new MissionRunError(
        'E_MISSION_NO_PROVIDER',
        `mission catalog 没有可用模型卡：${opts.catalogDir}/models.json`,
      );
    }
    model = req.model ?? catalogCard.model;
    const catalogConfig: ProviderConfig = {
      id: asProviderId('mission'),
      kind: 'openai_compatible',
      baseUrl: catalogCard.baseUrl ?? 'https://api.openai.com/v1',
      apiKey: catalogCard.apiKey,
      ...(catalogCard.effort !== undefined ? { effort: catalogCard.effort } : {}),
      enabled: true,
      createdAt: new Date().toISOString() as never,
      updatedAt: new Date().toISOString() as never,
    };
    provider = new OpenAiCompatibleProvider({ config: catalogConfig, modelId: model });
  } else {
    const config = loadConfig();
    const resolved = resolveEffectiveProfile(config);
    const profile = mergeEnvOverrides(resolved.profile);
    if (profile.provider === 'mock' || profile.apiKey === null) {
      throw new MissionRunError(
        'E_MISSION_NO_PROVIDER',
        'mission 需要真实 LLM provider：请先配置 profile.apiKey / OPENAI_API_KEY',
      );
    }
    model = req.model ?? profile.model;
    const providerConfig: ProviderConfig = {
      id: asProviderId('mission'),
      kind: 'openai_compatible',
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      enabled: true,
      createdAt: new Date().toISOString() as never,
      updatedAt: new Date().toISOString() as never,
    };
    provider = new OpenAiCompatibleProvider({ config: providerConfig, modelId: model });
  }
  const chat = async function* (request: LlmRequest): AsyncIterable<LlmStreamChunk> {
    yield* provider.chatStream(request);
  };

  // P2.5：AgentHub 正在该工作区跑托管任务 → 直接拒绝，避免同目录并发写
  const workspaceLease = readControlPlaneLease(req.workspace);
  if (workspaceLease.active && workspaceLease.lease !== null) {
    throw new MissionRunError('E_WORKSPACE_BUSY', workspaceBusyMessage(workspaceLease.lease));
  }

  await mkdir(opts.dataDir, { recursive: true });
  // §19 M4-10 / ADR-0055：Skills 装配（与桌面端 main.ts 同型）。
  //   缺省 → skill/create_skill 工具不注册、system prompt 无 <available_skills>。
  //   这条路径是 AgentHub 托管生成的入口 —— 不装配则能力弱于桌面端输入框。
  const skillsWiring = await buildSkillsWiring({
    dataDir: opts.dataDir,
    workspaceRoot: req.workspace,
    // 技能激活状态与桌面端同源：catalogDir 就是桌面数据目录（含 skills.json）。
    //   不传的话，隔离的 attempt 目录里没有 skills.json → 模型看不到任何技能。
    stateDir: opts.catalogDir,
  });
  if (skillsWiring !== null) {
    emitMissionEvent(opts.onEvent, 'mission.skills.boot', req.task.id, {
      scanned: skillsWiring.scanned.length,
      catalog: skillsWiring.catalog().length,
    });
  }
  const rt = await bootstrapRuntime({
    dataDir: opts.dataDir,
    workspaceRoot: req.workspace,
    providers: { chat },
    ...(windowTokens !== undefined ? { windowTokens } : {}),
    // §19 M4-10 / ADR-0055：Skill 自动激活 classifier + <available_skills> 目录 + skill 工具。
    ...(skillsWiring
      ? {
          skillClassifier: skillsWiring.classifier,
          skillCatalog: skillsWiring.catalog,
          skills: skillsWiring.handle,
          ...(skillsWiring.trustedWriteRoots.length > 0
            ? { trustedWriteRoots: skillsWiring.trustedWriteRoots }
            : {}),
          ...(skillsWiring.additionalRoots.length > 0
            ? { additionalRoots: skillsWiring.additionalRoots }
            : {}),
        }
      : {}),
  });
  // §9.5 规则 4 / ADR-0071：MCP 真接 —— 把 MCP server 的工具挂到 toolRegistry，
  //   使 mission 任务的模型可用工具集与桌面端输入框一致。
  //   失败不阻塞（仅事件报错），与 run 路径同型。
  await attachMcpTools({
    runtime: rt,
    printEvent: (kind, data) => {
      emitMissionEvent(opts.onEvent, `mission.${kind}`, req.task.id, data as Record<string, unknown>);
    },
    // vitest 环境不注入 Browser Host（会真实拉起子进程并改写用户主目录）。
    ensureBrowser: process.env['VITEST'] === undefined,
  });
  try {
    const sessionId = asSessionId(`mission-${randomUUID()}`);
    const budget: Budget = {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxTokensPerSession: null,
      maxCostUsdPerSession: null,
      maxToolCallsPerRun: null,
      maxWallClockMsPerRun: opts.timeoutSec * 1000,
      onExceed: 'abort',
    };
    rt.sessionRepo.create({
      id: sessionId,
      workspaceRoot: req.workspace,
      projectKey: deriveProjectKeyId(req.workspace),
      profileId: 'mission',
      budget,
      title: `mission ${req.task.id}`,
    });
    // §P2.6：mission 运行期同样持有 session_lock —— 进程被超时杀掉后，桌面端能凭
    //   「锁 owner 已死亡 + 只有 run.started」把该 run 收尾为 interrupted。
    try {
      rt.pool.acquire(sessionId);
    } catch {
      // 锁被占：沿用旧行为，不阻塞 mission 执行
    }
    const handle = await rt.orchestrator.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: req.workspace,
      history: [{ role: 'user', content: req.prompt }],
      purpose: 'execute',
      reflectProjectKey: deriveProjectKeyId(req.workspace),
    });
    const timer = setTimeout(() => {
      void handle.abort();
    }, opts.timeoutSec * 1000);
    const onAbort = (): void => {
      void handle.abort();
    };
    if (req.signal?.aborted === true) {
      void handle.abort();
    } else {
      req.signal?.addEventListener('abort', onAbort, { once: true });
    }
    let outcome: Awaited<typeof handle.done>;
    try {
      outcome = await handle.done;
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    }
    const usage = readUsage(rt, sessionId);
    const status =
      outcome.status === 'completed'
        ? 'completed'
        : outcome.status === 'rejected'
          ? 'rejected'
          : 'failed';
    return {
      status,
      detail: `run ${handle.runId} status=${String(outcome.status)}`,
      ...(usage !== null ? { usage } : {}),
    };
  } finally {
    await rt.shutdown();
  }
}

function readUsage(
  rt: {
    usageRepo: {
      sessionAggregate(sessionId: string): {
        promptTokens: number;
        completionTokens: number;
        totalCostUsd: number;
      };
    };
  },
  sessionId: string,
): { tokens: number; costUsd: number } | null {
  try {
    const agg = rt.usageRepo.sessionAggregate(sessionId);
    return {
      tokens: agg.promptTokens + agg.completionTokens,
      costUsd: agg.totalCostUsd,
    };
  } catch {
    return null;
  }
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}
