// Mission（规格驱动开发）desktop 主进程服务 + IPC 装配
//
//   设计约束：
//     1) 不重写执行器 —— 直接复用 @shanhai/cli 的 mission 模块（同一套状态机 / 门禁 /
//        CHANGELOG / 阶段门禁），CLI 与 GUI 行为一致。
//     2) 本文件不 import electron —— dialog 等由 main.ts 注入，单测可在纯 Node 下跑。
//     3) 过程事件通过 onEvent 回调转发给 webContents（shanhai.mission.event）。
//     4) IPC 参数 → CLI 输入的映射集中在此，便于单测覆盖。

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type AgentRunner,
  approveMissionTask,
  DEFAULT_MISSION_CONFIG,
  displayPath,
  loadMissionConfig,
  loadMissionPlan,
  type MissionBatchExecution,
  type MissionBatchInput,
  type MissionConfig,
  type MissionEvent,
  type MissionRunExecution,
  type MissionRunInput,
  type MissionRunReport,
  readMissionState,
  runMissionBatch,
  runMissionReport,
  runMissionTask,
  stateFilePath,
} from '@shanhai/cli';
import type {
  IpcChannel,
  IpcRequestEnvelope,
  IpcResponseEnvelope,
  MissionAbortResult,
  MissionBatchParams,
  MissionBatchView,
  MissionConfigView,
  MissionDecisionView,
  MissionDocsParams,
  MissionEventView,
  MissionHistoryBatchView,
  MissionHistoryTaskView,
  MissionHistoryView,
  MissionPickDocParams,
  MissionPickDocResult,
  MissionPlanView,
  MissionReportView,
  MissionRunParams,
  MissionRunView,
  MissionTaskStateView,
} from '@shanhai/contracts';
import { completedTaskIds, diffSpecLock, parseSpecLockJson, readyTasks } from '@shanhai/kernel';

export class MissionServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MissionServiceError';
    this.code = code;
  }
}

export interface MissionServiceDeps {
  runTask?: (input: MissionRunInput) => Promise<MissionRunExecution>;
  runBatch?: (input: MissionBatchInput) => Promise<MissionBatchExecution>;
  approveTask?: (input: MissionRunInput) => Promise<MissionRunExecution>;
  runReport?: typeof runMissionReport;
}

export interface MissionServiceOptions {
  getWorkspaceRoot(): string | null;
  onEvent?: (event: MissionEventView) => void;
  /**
   * 真实执行器工厂：desktop 用 models.json 解析 provider（catalog → config/env）。
   * 缺省 → CLI 自带 runner（读 ~/.shanhai/config.json / env）。
   */
  createRunner?: (args: { workspace: string; dataDir: string; timeoutSec: number }) => AgentRunner;
  deps?: MissionServiceDeps;
}

export interface MissionService {
  plan(params: MissionDocsParams): Promise<MissionPlanView>;
  run(params: MissionRunParams): Promise<MissionRunView>;
  batch(params: MissionBatchParams): Promise<MissionBatchView>;
  approve(params: MissionRunParams): Promise<MissionRunView>;
  abort(): Promise<MissionAbortResult>;
  report(params: MissionDocsParams): Promise<MissionReportView>;
  history(params: MissionDocsParams): Promise<MissionHistoryView>;
}

const DEFAULT_MAX_REPAIR = 2;
const DEFAULT_TIMEOUT_SEC = 600;
const LOCK_REL = '.shanhai/mission/spec.lock.json';

export function createMissionService(opts: MissionServiceOptions): MissionService {
  const deps = opts.deps ?? {};
  const runTask = deps.runTask ?? runMissionTask;
  const runBatch = deps.runBatch ?? runMissionBatch;
  const approveTask = deps.approveTask ?? approveMissionTask;
  const reportRunner = deps.runReport ?? runMissionReport;
  const onEvent = opts.onEvent;

  const emit =
    onEvent === undefined
      ? undefined
      : (event: MissionEvent): void => {
          onEvent(toEventView(event));
        };

  // 单飞 + 中止：同一时刻只允许一个 mission 运行，便于「中止运行」精确定位。
  let activeController: AbortController | null = null;
  const tracked = async <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (activeController !== null) {
      throw new MissionServiceError('E_MISSION_BUSY', '已有任务书任务在运行，请先中止或等待完成');
    }
    const controller = new AbortController();
    activeController = controller;
    try {
      return await run(controller.signal);
    } finally {
      if (activeController === controller) activeController = null;
    }
  };

  return {
    async plan(params) {
      const workspace = resolveWorkspace(opts, params);
      return buildPlanView(workspace, params);
    },
    async run(params) {
      return tracked(async (signal) => {
        const workspace = resolveWorkspace(opts, params);
        const explicit = typeof params.taskId === 'string' && params.taskId.trim().length > 0;
        const taskId = explicit
          ? (params.taskId?.trim() ?? '')
          : await pickNextTask(workspace, params);
        const resume = explicit ? await isInterruptedTask(workspace, params, taskId) : true;
        const input = buildRunInput(workspace, params, {
          taskId,
          writeChangelog: true,
          // 自动选任务默认 resume；显式点任务时仅「已中断」自动续跑，其余保持严格语义
          resume,
          fresh: false,
          signal,
          ...(emit !== undefined ? { onEvent: emit } : {}),
          ...(opts.createRunner !== undefined
            ? {
                runAgent: opts.createRunner({
                  workspace,
                  dataDir: join(workspace, '.shanhai'),
                  timeoutSec: clampInt(params.timeoutSec, DEFAULT_TIMEOUT_SEC, 1, 86_400),
                }),
              }
            : {}),
        });
        const { report } = await runTask(input);
        return toRunView(report);
      });
    },
    async batch(params) {
      return tracked(async (signal) => {
        const workspace = resolveWorkspace(opts, params);
        const phase = params.phase ?? null;
        const common = buildCommonInput(workspace, params, emit);
        const input: MissionBatchInput = {
          ...common,
          phase,
          all: params.all ?? phase === null,
          maxTasks: clampInt(params.maxTasks, 0, 0, 100_000),
          parallel: clampInt(params.parallel, 1, 1, 8),
          resume: false,
          fresh: false,
          signal,
          ...(opts.createRunner !== undefined
            ? {
                runAgent: opts.createRunner({
                  workspace,
                  dataDir: common.dataDir,
                  timeoutSec: common.timeoutSec,
                }),
              }
            : {}),
        };
        const { report } = await runBatch(input);
        return toBatchView(report);
      });
    },
    async approve(params) {
      return tracked(async (signal) => {
        const workspace = resolveWorkspace(opts, params);
        const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
        if (taskId.length === 0) {
          throw new MissionServiceError('E_MISSION_USAGE', 'approve 需要指定 taskId');
        }
        const input = buildRunInput(workspace, params, {
          taskId,
          writeChangelog: true,
          resume: true,
          fresh: false,
          signal,
          ...(emit !== undefined ? { onEvent: emit } : {}),
          ...(opts.createRunner !== undefined
            ? {
                runAgent: opts.createRunner({
                  workspace,
                  dataDir: join(workspace, '.shanhai'),
                  timeoutSec: clampInt(params.timeoutSec, DEFAULT_TIMEOUT_SEC, 1, 86_400),
                }),
              }
            : {}),
        });
        const { report } = await approveTask(input);
        return toRunView(report);
      });
    },
    async abort() {
      if (activeController === null) return { aborted: false };
      activeController.abort();
      return { aborted: true };
    },
    async report(params) {
      const workspace = resolveWorkspace(opts, params);
      const { report } = await reportRunner({
        cwd: workspace,
        specPath: params.specPath ?? null,
        decisionsPath: params.decisionsPath ?? null,
        changelogPath: params.changelogPath ?? null,
        lockedSectionIds:
          params.lockedSectionIds === undefined || params.lockedSectionIds === null
            ? null
            : [...params.lockedSectionIds],
        workspace,
        outPath: null,
      });
      return {
        file: report.file,
        generatedAt: report.generatedAt,
        markdown: report.markdown,
        stats: {
          total: report.stats.total,
          done: report.stats.done,
          pending: report.stats.pending,
          gates: report.stats.gates,
        },
      };
    },
    async history(params) {
      const workspace = resolveWorkspace(opts, params);
      return buildHistoryView(workspace, params);
    },
  };
}

// ─── IPC 装配 ────────────────────────────────────────────────────────────

export interface MissionIpcMainLike {
  handle(
    channel: string,
    listener: (event: unknown, envelope: IpcRequestEnvelope<never>) => unknown,
  ): void;
}

export type MissionWrapHandler = <TParams, TResult>(
  channel: IpcChannel,
  fn: (params: TParams) => TResult | Promise<TResult>,
) => (
  event: unknown,
  envelope: IpcRequestEnvelope<TParams>,
) => Promise<IpcResponseEnvelope<TResult>>;

export interface MissionAttachDeps {
  ipcMain: MissionIpcMainLike;
  wrapHandler: MissionWrapHandler;
  service: MissionService;
  /** 选择文档（需要 Electron dialog；缺省返回取消） */
  pickDoc?: (params: MissionPickDocParams) => Promise<MissionPickDocResult>;
}

const EMPTY_DOCS: MissionDocsParams = {};

/**
 * 工作区归属：任务书必须跟随「当前会话/草稿」的目录，而不是主进程最后打开的项目
 * （切换会话不会调用 workspace.open，主进程 activeRoot 可能与会话目录不同）。
 * renderer 传入的 workspaceRoot 因此被保留；service 会做存在性校验，
 * 缺省仍回落到主进程当前激活工作区。
 */
export function attachMissionIpc(deps: MissionAttachDeps): void {
  const { ipcMain, wrapHandler, service } = deps;
  const pickDoc = deps.pickDoc ?? (async () => ({ cancelled: true, path: null }));

  ipcMain.handle(
    'shanhai.mission.plan',
    wrapHandler<MissionDocsParams, MissionPlanView>('shanhai.mission.plan', (params) =>
      service.plan(params ?? EMPTY_DOCS),
    ),
  );
  ipcMain.handle(
    'shanhai.mission.run',
    wrapHandler<MissionRunParams, MissionRunView>('shanhai.mission.run', (params) =>
      service.run(params ?? EMPTY_DOCS),
    ),
  );
  ipcMain.handle(
    'shanhai.mission.batch',
    wrapHandler<MissionBatchParams, MissionBatchView>('shanhai.mission.batch', (params) =>
      service.batch(params ?? EMPTY_DOCS),
    ),
  );
  ipcMain.handle(
    'shanhai.mission.approve',
    wrapHandler<MissionRunParams, MissionRunView>('shanhai.mission.approve', (params) =>
      service.approve(params ?? EMPTY_DOCS),
    ),
  );
  ipcMain.handle(
    'shanhai.mission.abort',
    wrapHandler<Record<string, never>, MissionAbortResult>('shanhai.mission.abort', () =>
      service.abort(),
    ),
  );
  ipcMain.handle(
    'shanhai.mission.report',
    wrapHandler<MissionDocsParams, MissionReportView>('shanhai.mission.report', (params) =>
      service.report(params ?? EMPTY_DOCS),
    ),
  );
  ipcMain.handle(
    'shanhai.mission.history',
    wrapHandler<MissionDocsParams, MissionHistoryView>('shanhai.mission.history', (params) =>
      service.history(params ?? EMPTY_DOCS),
    ),
  );
  ipcMain.handle(
    'shanhai.mission.pickDoc',
    wrapHandler<MissionPickDocParams, MissionPickDocResult>('shanhai.mission.pickDoc', (params) =>
      pickDoc(params ?? { kind: 'spec' }),
    ),
  );
}

// ─── 计划视图 ────────────────────────────────────────────────────────────

async function buildPlanView(
  workspace: string,
  params: MissionDocsParams,
): Promise<MissionPlanView> {
  let config: MissionConfig;
  try {
    config = await loadMissionConfig(workspace);
  } catch (e) {
    return emptyPlan(
      workspace,
      toConfigView(DEFAULT_MISSION_CONFIG),
      errorCode(e),
      errorMessage(e),
    );
  }

  let loaded: Awaited<ReturnType<typeof loadMissionPlan>>;
  try {
    loaded = await loadMissionPlan({
      cwd: workspace,
      specPath: params.specPath ?? null,
      decisionsPath: params.decisionsPath ?? null,
      changelogPath: params.changelogPath ?? null,
      lockedSectionIds: toLockedSections(params),
    });
  } catch (e) {
    return emptyPlan(workspace, toConfigView(config), errorCode(e), errorMessage(e));
  }

  const backlog = loaded.plan.backlog;
  const baselineAbs = join(workspace, LOCK_REL);
  const baselineFile = existsSync(baselineAbs) ? displayPath(workspace, baselineAbs) : null;
  const drift = await readDrift(baselineAbs, loaded.plan.lock);
  const states = await loadTaskStates(workspace, backlog.spec.hash);
  const done = backlog.tasks.filter((task) => task.status === 'done').length;

  return {
    ok: loaded.plan.ok,
    error: null,
    workspaceRoot: workspace,
    specFile: backlog.spec.file,
    decisionsFile: backlog.decisions?.file ?? null,
    changelogFile: backlog.changelog?.file ?? null,
    version: backlog.spec.version,
    lockedSections: loaded.plan.lock.spec.sections.map((section) => section.id),
    phases: backlog.phases.map((phase) => ({
      id: phase.id,
      title: phase.title,
      total: phase.tasks.length,
      done: backlog.tasks.filter((task) => task.phase === phase.id && task.status === 'done')
        .length,
    })),
    tasks: backlog.tasks.map((task) => ({
      id: task.id,
      phase: task.phase,
      phaseTitle: task.phaseTitle,
      deps: task.deps,
      deliverables: task.deliverables,
      acceptanceCommands: task.acceptanceCommands,
      dodLevel: task.dodLevel,
      status: task.status,
      state: states.get(task.id) ?? null,
    })),
    stats: { total: backlog.stats.total, done, pending: backlog.stats.total - done },
    scenarios: backlog.scenarios,
    openQuestions: backlog.openQuestions,
    issues: loaded.plan.issues,
    drift,
    config: toConfigView(config),
    baselineFile,
  };
}

function emptyPlan(
  workspace: string,
  config: MissionConfigView,
  code: string,
  message: string,
): MissionPlanView {
  return {
    ok: false,
    error: { code, message },
    workspaceRoot: workspace,
    specFile: null,
    decisionsFile: null,
    changelogFile: null,
    version: null,
    lockedSections: [],
    phases: [],
    tasks: [],
    stats: { total: 0, done: 0, pending: 0 },
    scenarios: [],
    openQuestions: [],
    issues: [],
    drift: null,
    config,
    baselineFile: null,
  };
}

async function readDrift(
  baselineAbs: string,
  lock: Parameters<typeof diffSpecLock>[1],
): Promise<MissionPlanView['drift']> {
  if (!existsSync(baselineAbs)) return null;
  const parsed = parseSpecLockJson(await readFile(baselineAbs, 'utf8'));
  if (parsed === null) return null;
  return diffSpecLock(parsed, lock);
}

async function loadTaskStates(
  workspace: string,
  specHash: string,
): Promise<Map<string, MissionTaskStateView>> {
  const dir = join(workspace, '.shanhai', 'mission', 'state');
  const out = new Map<string, MissionTaskStateView>();
  if (!existsSync(dir)) return out;
  for (const entry of await readdir(dir)) {
    if (!entry.endsWith('.json')) continue;
    const state = await readMissionState(join(dir, entry));
    if (state === null) continue;
    if (state.spec.hash !== specHash) continue;
    if (resolve(state.workspace) !== resolve(workspace)) continue;
    const attempts = state.task.attempts;
    const last = attempts[attempts.length - 1];
    out.set(state.taskId, {
      status: state.status,
      attempts: attempts.length,
      lastOutcome: last?.outcome ?? null,
      tokens: state.usage.tokens,
      costUsd: state.usage.costUsd,
      pendingDecisionKind: state.pendingDecision?.kind ?? null,
    });
  }
  return out;
}

// ─── 持久化执行历史 ──────────────────────────────────────────────────────

async function buildHistoryView(
  workspace: string,
  params: MissionDocsParams,
): Promise<MissionHistoryView> {
  let specHash: string | null = null;
  try {
    const loaded = await loadMissionPlan({
      cwd: workspace,
      specPath: params.specPath ?? null,
      decisionsPath: params.decisionsPath ?? null,
      changelogPath: params.changelogPath ?? null,
      lockedSectionIds: toLockedSections(params),
    });
    specHash = loaded.plan.backlog.spec.hash;
  } catch {
    // 规格文件缺失 / 非法时仍展示历史（只按 workspace 过滤）
  }
  const stateDir = join(workspace, '.shanhai', 'mission', 'state');
  const batchDir = join(workspace, '.shanhai', 'mission', 'batches');
  return {
    workspaceRoot: workspace,
    tasks: await loadHistoryTasks(stateDir, workspace, specHash),
    batches: await loadHistoryBatches(batchDir, workspace, specHash),
    stateDir: displayPath(workspace, stateDir),
    batchDir: displayPath(workspace, batchDir),
  };
}

async function loadHistoryTasks(
  stateDir: string,
  workspace: string,
  specHash: string | null,
): Promise<MissionHistoryTaskView[]> {
  if (!existsSync(stateDir)) return [];
  const out: MissionHistoryTaskView[] = [];
  for (const entry of await readdir(stateDir)) {
    if (!entry.endsWith('.json')) continue;
    const state = await readMissionState(join(stateDir, entry));
    if (state === null) continue;
    if (resolve(state.workspace) !== resolve(workspace)) continue;
    if (specHash !== null && state.spec.hash !== specHash) continue;
    out.push({
      taskId: state.taskId,
      status: state.status,
      updatedAt: state.updatedAt,
      evidenceDir: state.evidenceDir,
      pendingDecision: toDecisionView(state.pendingDecision),
      attempts: state.task.attempts.map((attempt) => ({
        attempt: attempt.attempt,
        outcome: attempt.outcome,
        agentStatus: attempt.agentStatus,
        acceptanceOk: attempt.acceptanceOk,
        failedCommands: attempt.failedCommands,
        tokens: attempt.usage.tokens,
        costUsd: attempt.usage.costUsd,
        wallMs: attempt.usage.wallMs,
        startedAt: attempt.startedAt,
        finishedAt: attempt.finishedAt,
      })),
    });
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function loadHistoryBatches(
  batchDir: string,
  workspace: string,
  specHash: string | null,
): Promise<MissionHistoryBatchView[]> {
  if (!existsSync(batchDir)) return [];
  const out: MissionHistoryBatchView[] = [];
  for (const entry of await readdir(batchDir)) {
    if (!entry.endsWith('.json')) continue;
    let raw: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(batchDir, entry), 'utf8'));
      if (!isRecord(parsed)) continue;
      raw = parsed;
    } catch {
      continue;
    }
    if (specHash !== null && raw['specHash'] !== specHash) continue;
    if (resolve(String(raw['workspace'] ?? '')) !== resolve(workspace)) continue;
    const items = Array.isArray(raw['tasks']) ? raw['tasks'] : [];
    out.push({
      batchId: typeof raw['batchId'] === 'string' ? raw['batchId'] : entry.replace(/\.json$/, ''),
      status: typeof raw['status'] === 'string' ? raw['status'] : 'unknown',
      phase: typeof raw['phase'] === 'string' ? raw['phase'] : null,
      parallel: typeof raw['parallel'] === 'number' ? raw['parallel'] : 1,
      createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : '',
      updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '',
      tasks: items.flatMap((item) => {
        if (!isRecord(item) || typeof item['taskId'] !== 'string') return [];
        return [
          {
            taskId: item['taskId'],
            final: typeof item['final'] === 'string' ? item['final'] : 'unknown',
            worktree: typeof item['worktree'] === 'string' ? item['worktree'] : null,
            branch: typeof item['branch'] === 'string' ? item['branch'] : null,
            message: typeof item['message'] === 'string' ? item['message'] : null,
          },
        ];
      }),
    });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
}

function toDecisionView(
  decision: { kind: string; phase?: string; commands?: string[] } | null,
): MissionDecisionView | null {
  if (decision === null) return null;
  return {
    kind: decision.kind,
    ...(decision.phase !== undefined ? { phase: decision.phase } : {}),
    ...(decision.commands !== undefined ? { commands: decision.commands } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ─── 运行输入映射 ────────────────────────────────────────────────────────

interface RunExtras {
  taskId: string;
  writeChangelog: boolean;
  resume: boolean;
  fresh: boolean;
  signal?: AbortSignal;
  onEvent?: (event: MissionEvent) => void;
  runAgent?: AgentRunner;
}

function buildRunInput(
  workspace: string,
  params: MissionRunParams,
  extras: RunExtras,
): MissionRunInput {
  return {
    ...buildCommonInput(workspace, params, extras.onEvent),
    taskId: extras.taskId,
    writeChangelog: extras.writeChangelog,
    resume: extras.resume,
    fresh: extras.fresh,
    ...(extras.signal !== undefined ? { signal: extras.signal } : {}),
    ...(extras.runAgent !== undefined ? { runAgent: extras.runAgent } : {}),
  };
}

function buildCommonInput(
  workspace: string,
  params: MissionDocsParams & {
    dryRun?: boolean;
    maxRepair?: number;
    timeoutSec?: number;
    commit?: boolean;
    force?: boolean;
    model?: string | null;
    frozenPaths?: readonly string[] | null;
    humanGate?: boolean | null;
    budget?: { maxTokens: number; maxUsd: number; maxWallSec: number } | null;
  },
  onEvent?: (event: MissionEvent) => void,
): Omit<MissionRunInput, 'taskId' | 'writeChangelog' | 'resume' | 'fresh'> {
  const baselineAbs = join(workspace, LOCK_REL);
  return {
    cwd: workspace,
    specPath: params.specPath ?? null,
    decisionsPath: params.decisionsPath ?? null,
    changelogPath: params.changelogPath ?? null,
    lockedSectionIds: toLockedSections(params),
    workspace,
    dataDir: join(workspace, '.shanhai'),
    dryRun: params.dryRun === true,
    maxRepair: clampInt(params.maxRepair, DEFAULT_MAX_REPAIR, 0, 10),
    timeoutSec: clampInt(params.timeoutSec, DEFAULT_TIMEOUT_SEC, 1, 86_400),
    commit: params.commit !== false,
    evidenceDir: null,
    force: params.force === true,
    model: params.model ?? null,
    frozenPaths:
      params.frozenPaths === undefined || params.frozenPaths === null
        ? null
        : [...params.frozenPaths],
    baselinePath: existsSync(baselineAbs) ? displayPath(workspace, baselineAbs) : null,
    humanGate: params.humanGate ?? null,
    budget: toBudgetInput(params.budget),
    ...(onEvent !== undefined ? { onEvent } : {}),
  };
}

/** 显式点任务：只有「上次被中止」才自动 resume，避免覆盖 blocked/awaiting 语义 */
async function isInterruptedTask(
  workspace: string,
  params: MissionDocsParams,
  taskId: string,
): Promise<boolean> {
  try {
    const loaded = await loadMissionPlan({
      cwd: workspace,
      specPath: params.specPath ?? null,
      decisionsPath: params.decisionsPath ?? null,
      changelogPath: params.changelogPath ?? null,
      lockedSectionIds: toLockedSections(params),
    });
    const state = await readMissionState(
      stateFilePath({
        cwd: workspace,
        specAbs: loaded.specAbs,
        workspace,
        taskId,
      }),
    );
    return state?.status === 'interrupted';
  } catch {
    return false;
  }
}

async function pickNextTask(workspace: string, params: MissionDocsParams): Promise<string> {
  const loaded = await loadMissionPlan({
    cwd: workspace,
    specPath: params.specPath ?? null,
    decisionsPath: params.decisionsPath ?? null,
    changelogPath: params.changelogPath ?? null,
    lockedSectionIds: toLockedSections(params),
  });
  if (!loaded.plan.ok) {
    throw new MissionServiceError('E_MISSION_SPEC_INVALID', '规格校验未通过，无法自动选择任务');
  }
  const ready = readyTasks(loaded.plan.backlog, completedTaskIds(loaded.plan.backlog), {
    limit: 1,
  });
  const first = ready[0];
  if (first === undefined) {
    throw new MissionServiceError(
      'E_MISSION_NO_READY_TASK',
      '没有可执行的就绪任务（可能已全部完成，或依赖成环）',
    );
  }
  return first.id;
}

// ─── 报告 → 契约视图 ─────────────────────────────────────────────────────

export function toRunView(report: MissionRunReport): MissionRunView {
  return {
    ok: report.ok,
    final: report.final,
    taskId: report.taskId,
    phase: report.phase,
    dryRun: report.dryRun,
    resumed: report.resumed,
    attempts: report.attempts.length,
    guard:
      report.guard === null
        ? null
        : { summary: report.guard.summary, codes: report.guard.violations.map((v) => v.code) },
    pendingDecision:
      report.pendingDecision === null
        ? null
        : {
            kind: report.pendingDecision.kind,
            ...(report.pendingDecision.phase !== undefined
              ? { phase: report.pendingDecision.phase }
              : {}),
            ...(report.pendingDecision.commands !== undefined
              ? { commands: report.pendingDecision.commands }
              : {}),
          },
    phaseGate:
      report.phaseGate === null
        ? null
        : {
            phase: report.phaseGate.phase,
            status: report.phaseGate.status,
            failedCommands: report.phaseGate.failedCommands,
          },
    state:
      report.state === null
        ? null
        : {
            status: report.state.status,
            attempts: report.state.attempts,
            usage: report.state.usage,
            budget: {
              maxTokens: report.state.budget.maxTokensPerTask,
              maxUsd: report.state.budget.maxUsdPerTask,
              maxWallSec: report.state.budget.maxWallSecPerTask,
            },
            humanGate: report.state.humanGate,
            phaseGates: report.state.phaseGates,
          },
  };
}

export function toBatchView(report: MissionBatchExecution['report']): MissionBatchView {
  return {
    ok: report.ok,
    final: report.final,
    status: report.status,
    phase: report.phase,
    parallel: report.parallel,
    tasks: report.tasks.map((task) => ({
      taskId: task.taskId,
      final: task.final,
      worktree: task.worktree,
      branch: task.branch,
      message: task.message,
    })),
    state: report.state,
  };
}

export function toEventView(event: MissionEvent): MissionEventView {
  return {
    kind: event.kind,
    ts: event.ts as MissionEventView['ts'],
    taskId: event.taskId,
    data: event.data,
  };
}

function toConfigView(config: MissionConfig): MissionConfigView {
  return {
    humanGate: config.humanGate,
    budget: {
      maxTokens: config.budget.maxTokensPerTask,
      maxUsd: config.budget.maxUsdPerTask,
      maxWallSec: config.budget.maxWallSecPerTask,
    },
    models: config.models,
    phaseGates: config.phaseGates,
  };
}

function toBudgetInput(
  budget: { maxTokens: number; maxUsd: number; maxWallSec: number } | null | undefined,
): { maxTokens: number; maxUsd: number; maxWallSec: number } | null {
  if (budget === undefined || budget === null) return null;
  return {
    maxTokens: safeNonNegative(budget.maxTokens),
    maxUsd: safeNonNegative(budget.maxUsd),
    maxWallSec: safeNonNegative(budget.maxWallSec),
  };
}

function toLockedSections(params: MissionDocsParams): string[] | null {
  if (params.lockedSectionIds === undefined || params.lockedSectionIds === null) return null;
  const ids = params.lockedSectionIds.map((id) => id.trim()).filter((id) => id.length > 0);
  return ids.length > 0 ? ids : null;
}

function resolveWorkspace(opts: MissionServiceOptions, params: MissionDocsParams): string {
  const raw = params.workspaceRoot ?? opts.getWorkspaceRoot();
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    throw new MissionServiceError('E_MISSION_WORKSPACE', '请先绑定工作区');
  }
  const abs = resolve(raw);
  if (!existsSync(abs)) {
    throw new MissionServiceError('E_MISSION_WORKSPACE', `工作区不存在：${abs}`);
  }
  return abs;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function safeNonNegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'E_MISSION';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
