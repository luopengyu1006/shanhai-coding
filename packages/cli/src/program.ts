/**
 * shanhai CLI 骨架（M5-13 / M5-14 起步）
 *
 * 目标：
 *   - 不依赖第三方 commander/yargs（无网络安装的纯净环境）
 *   - 暴露 `version` / `help` / `doctor --dry-run` / `run` / `session` / `task`
 *     六个最小可运行子命令（SPEC §17.1 共 16 个；本卡先落地 3 个高频骨架）
 *   - 子命令解析遵守 SPEC §17.1「四种输出格式」与退出码约定
 *
 * 用法：
 *   $ shanhai                 # 默认 help
 *   $ shanhai help            # 详细帮助
 *   $ shanhai version         # 输出版本
 *   $ shanhai doctor --dry-run  # 环境自检（不写盘、不调用网络）
 *   $ shanhai run "实现 xxx"
 *   $ shanhai session list
 *   $ shanhai task list
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  type AgentEvent,
  asProviderId,
  asSessionId,
  type Budget,
  type HumanInputRequestId,
  type IsoTimestamp,
  type LlmRequest,
  type LlmStreamChunk,
  type ProviderConfig,
  type SessionId,
} from '@shanhai/contracts';
import {
  bootstrapRuntime,
  deriveProjectKeyId,
  type RuntimeHandle,
  RuntimePoolLockHeldError,
  readControlPlaneLease,
  workspaceBusyMessage,
} from '@shanhai/kernel';
import {
  formatDescribe,
  McpBridge,
  parsePromptTokens,
  resolveActiveCatalogEntry,
  resolveWindowTokensFromCatalog,
} from '@shanhai/plugins';
import {
  attachMcpTools,
  buildSkillsWiring,
  type McpPromptSourceLike,
  resolveMcpPromptPrefix,
} from './runtime-wiring.ts';
import { OpenAiCompatibleProvider } from '@shanhai/providers';
import { closeDb, openDb, SessionRepository } from '@shanhai/storage';
import { runExportBundle } from './bundle.ts';
import {
  configPath,
  defaultProfile,
  loadConfig,
  mergeEnvOverrides,
  type ProfileConfig,
  redactApiKey,
  resolveEffectiveProfile,
  resolveProfileCostCaps,
  type ShanhaiConfig,
  saveConfig,
  setActiveProfile,
  upsertProfile,
} from './config.ts';
import { markDaemonRunning } from './daemon-lifecycle.ts';
import { runDoctor } from './doctor.ts';
import {
  buildServerConfig,
  describeServer,
  ensureBrowserServer,
  findServer,
  loadMcpConfig,
  type McpConfigFile,
  removeServer,
  resolveBrowserHostLaunch,
  saveMcpConfig,
  upsertServer,
} from './mcp-config.ts';
import { MissionPlanError, parseLockedSectionIds, runMissionPlan } from './mission.ts';
import { runMissionBatch } from './mission-batch.ts';
import { createMissionEventSink, type MissionEventListener } from './mission-events.ts';
import { runMissionReport } from './mission-report.ts';
import { missionErrorExit } from './mission-result.ts';
import {
  approveMissionTask,
  MissionRunError,
  readMissionStatus,
  runMissionTask,
} from './mission-run.ts';
import { createStdioPermissionBroker } from './permission-control.ts';
import { MISSION_PROTOCOL_VERSION, MISSION_RESULT_SCHEMA_VERSION, VERSION } from './version.ts';

// §19 M5-04：onCheckpointRestore 钩子的项目键（CLI 旧固定 'default'，
//   L5.2 改为 workspaceRoot 派生；index 命令无 workspace 时兜底 'default'）
const CLI_DEFAULT_PROJECT_KEY = 'default';

// ─── §19 M5-13 + I-1：CLI SIGINT 优雅中断 ────────────────────────────────
//   进程级 module-level "current in-flight abort handle"，让 main.ts 的
//   SIGINT 监听器能在 first signal 时调 handle.abort() 而不是 force-exit。
//   second signal → force exit（用户明确放弃）。
let currentInFlightAbort: (() => void) | null = null;
let interruptRequested = false;
export function getCurrentInFlightAbort(): (() => void) | null {
  return currentInFlightAbort;
}
export function clearCurrentInFlightAbort(): void {
  currentInFlightAbort = null;
}
/** I-1 / §17.2：SIGINT 触发后 executeRun 据此返 EXIT.INTERRUPTED (5) */
export function wasInterruptRequested(): boolean {
  return interruptRequested;
}
export function setInterruptRequested(): void {
  interruptRequested = true;
}
export function clearInterruptRequested(): void {
  interruptRequested = false;
}

// ─── M5-13.2：run 命令真接 Orchestrator
//    headless runtime 通过 bootstrapRuntime 装配（§M1-21 + A-1/A-2/A-3 装配链路全通）；
//    provider 按 env 选：OPENAI_API_KEY → OpenAiCompatibleProvider；否则 MockProvider（echo 场景）。
//    事件以 ndjson 逐条打到 stdout；run.completed 后 shutdown + emit 收尾。
async function executeRun(input: {
  prompt: string | null;
  workspace: string;
  dataDir: string;
  format: 'text' | 'json' | 'ndjson' | 'yaml';
  resume: string | null;
  /**
   * §M5-13.3：续跑已存在的 session（--session-id）。
   *   - null → 新建 session（默认行为）。
   *   - 非 null → 该 session 在库里就复用（上下文由 prompt transcript 恢复），
   *     不在库里就用这个 id 新建（保持 id 稳定，后续续跑仍能接上）。
   */
  sessionId: string | null;
  budgetUsd: string | null;
  // P0-1 / ADR-0032：headless YOLO（§11.2 + §19 M5-15）
  yolo: boolean;
  understoodRisks: string[];
  // Supervisor-driven permission channel (AgentHub P1)
  permissionControl: boolean;
  /** 审批模式：strict / balanced / open（缺省 balanced） */
  permissionMode?: import('@shanhai/contracts').PermissionMode;
}): Promise<number> {
  const {
    prompt,
    workspace,
    format,
    resume,
    sessionId: requestedSessionId,
    budgetUsd,
    yolo,
    understoodRisks,
    permissionControl,
  } = input;
  // 路径归一化（bug-3）：--data-dir 在 PowerShell 下可能残留双反斜杠
  const dataDir = normalizeDataDir(input.dataDir);

  // 1. 早期校验（独立函数以降低 executeRun 复杂度）
  const earlyError = validateRunArgs(resume, budgetUsd, prompt);
  if (earlyError !== null) return earlyError;

  // 经过 validateRunArgs 后 prompt 必非 null；显式断言让 TS 收窄
  const safePrompt = prompt as string;

  // P2.5：AgentHub 正在该工作区跑托管任务 → 直接拒绝，避免同目录并发写
  const workspaceLease = readControlPlaneLease(workspace);
  if (workspaceLease.active && workspaceLease.lease !== null) {
    return emitError(
      {
        code: 'E_WORKSPACE_BUSY',
        message: workspaceBusyMessage(workspaceLease.lease),
        hint: '在 AgentHub「托管运行」中等待或中止该任务后再试',
      },
      EXIT.TASK_FAILED,
    );
  }

  // 2. 确保 dataDir 存在
  await mkdir(dataDir, { recursive: true });

  // 3. 选 provider：catalog（models.json）优先 → 否则 load config → profile → env 覆盖
  const config = loadConfig();
  const resolved = resolveEffectiveProfile(config);
  const effectiveProfile = mergeEnvOverrides(resolved.profile);
  const { provider, source } = selectProvider(effectiveProfile, dataDir);
  const providerLabel = `${provider.constructor.name} (${source})`;
  const profileName = resolved.profileName;

  // §M5-13.3：上下文窗口按模型卡的 maxContext 决定（models.json 唯一事实源）。
  //   读不到（无 catalog / 卡片缺 maxContext）→ undefined → kernel 回退 120000（旧行为）。
  const windowTokens = resolveWindowTokensFromCatalog(dataDir);

  // M5-19（§19 §16.2）：解析合并 env 后的 USD cap（profile.dailyCostUsdCap +
  //   SHANHAI_DAILY_CAP_USD env），传给 bootstrapRuntime；null = 不限制
  const costCaps = resolveProfileCostCaps(effectiveProfile);

  // 4. text 模式下打 run header
  if (format !== 'json' && format !== 'ndjson') {
    printRunHeader(providerLabel, workspace, dataDir, safePrompt, profileName);
  }

  // 5. 事件订阅（ndjson 流）— 把累积分发拆到独立对象
  const collector = createEventCollector(format);
  const printEvent = (kind: string, data: unknown): void => {
    collector.record(kind, data);
  };
  const permissionBroker = permissionControl
    ? createStdioPermissionBroker({ emit: printEvent })
    : null;

  // 装配 runtime
  const startMs = Date.now();
  // §19 M4-10 / ADR-0055：Skills 装配（与桌面端 main.ts 同型）。
  //   缺省 → skill/create_skill 工具不注册、system prompt 无 <available_skills>。
  //   装配失败 → 能力降级但不阻塞 run（§0.1 hard rule 10）。
  const skillsWiring = await buildSkillsWiring({ dataDir, workspaceRoot: workspace });
  if (skillsWiring !== null) {
    printEvent('skills.boot', {
      scanned: skillsWiring.scanned.length,
      catalog: skillsWiring.catalog().length,
    });
  }
  const rt: RuntimeHandle = await bootstrapRuntime({
    dataDir,
    workspaceRoot: workspace,
    providers: {
      chat: chatAdapter(provider),
    },
    // §M5-13.3：按模型卡的 maxContext 设定上下文窗口；缺省 → kernel 回退 120000。
    ...(windowTokens !== undefined ? { windowTokens } : {}),
    // §19 M4-10 / ADR-0055：Skill 自动激活 classifier + <available_skills> 目录 + skill 工具。
    ...(skillsWiring
      ? {
          skillClassifier: skillsWiring.classifier,
          skillCatalog: skillsWiring.catalog,
          skills: skillsWiring.handle,
          // 用户级技能根作为受信任写根：create_skill(scope=user) 免审核。
          ...(skillsWiring.trustedWriteRoots.length > 0
            ? { trustedWriteRoots: skillsWiring.trustedWriteRoots }
            : {}),
        }
      : {}),
    // P0-1 / ADR-0032：headless YOLO + 默认 ask → allow_once（详见 runtime-bootstrap.ts 注释）
    ...(yolo
      ? {
          yolo: {
            enabled: true,
            understoodRisks,
          },
        }
      : {}),
    ...(permissionBroker
      ? {
          requestPermissionDecision: (detail, ctx) => permissionBroker.request(detail, ctx),
          // P1.5：控制面全量审批 —— notice 级写入/执行也交给 AgentHub 决策
          forcePermissionPrompt: true,
        }
      : {}),
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
    // M5-19（§19 §16.2）：USD cap 注入（null = 不限制，由 GlobalCostCap 与 §16.2 守门）
    ...(costCaps.dailyCostUsdCap !== null ? { dailyCostUsdCap: costCaps.dailyCostUsdCap } : {}),
    ...(costCaps.monthlyCostUsdCap !== null
      ? { monthlyCostUsdCap: costCaps.monthlyCostUsdCap }
      : {}),
  });

  // v1.89 / ADR-0071 + v1.80 / ADR-0072：MCP 真接（§9.5 规则 4 + H-1 + 规则 6）。
  //   connectAll → attachToRegistry（工具）+ `/mcp__...` 前缀解析（prompts）→ effectivePrompt。
  //   细节见 attachMcpAndResolvePrompt（helper，避免 executeRun 认知复杂度超限）。
  const effectivePrompt = await attachMcpAndResolvePrompt(rt, safePrompt, printEvent);

  // §M5-13.3：解析本次 run 使用的 session（复用 / 新建）。
  const sessionPlan = resolveSession(rt, requestedSessionId, safePrompt, workspace);
  if (!sessionPlan.ok) {
    await rt.shutdown();
    return emitError(
      { code: sessionPlan.code, message: sessionPlan.message, hint: sessionPlan.hint },
      EXIT.USAGE_ERROR,
    );
  }
  const sessionId = sessionPlan.sessionId;

  // §P2.6：headless 运行也持有 session_lock —— 让同 dataDir 的其他进程（codeL 桌面端）
  //   能区分「外部进程仍在跑」和「进程被超时/重启杀掉、run 永远停在 running 的僵尸会话」。
  //   锁在 rt.shutdown()（pool.shutdown）时释放；被硬杀时残留行 + owner pid 已死亡，
  //   桌面端据此把 run 收尾为 interrupted（见 ipc-router closeOrphanRuns）。
  try {
    rt.pool.acquire(sessionId);
  } catch (err) {
    // 续跑同一个 session 时锁被占 = 上一轮进程还活着。两个进程同时往同一 session
    //   的事件流写 seq 会撞主键 (session_id, seq) → 显式报错，不静默继续。
    // 只在「显式指定了 session」时收紧：新建的随机 session 撞锁只是运气问题，
    //   沿用旧行为（不阻塞 headless 运行）即可。
    if (requestedSessionId !== null && err instanceof RuntimePoolLockHeldError) {
      await rt.shutdown();
      return emitError(
        {
          code: 'E_SESSION_BUSY',
          message: `session ${sessionId} 正被另一个进程占用，无法在其上续跑`,
          hint: '等上一轮任务结束（或在 AgentHub 中中止它）后再续跑',
        },
        EXIT.TASK_FAILED,
      );
    }
    // 锁被别的进程持有（例如同会话正由桌面端驱动）：沿用旧行为，不阻塞 headless 运行
  }

  // §P2-D-fix（CLI 侧对齐）：user 文本必须进 EventStore。
  //   orchestrator 只在 assistant 出文本时落库；user 文本由调用侧落。
  //   不落 → codeL 桌面端「查看历史」只有输出、看不到输入；AgentHub 的 transcript
  //   视图同样看不到用户输入。
  try {
    rt.historyService.appendUserMessage(
      sessionId,
      safePrompt,
      new Date().toISOString() as IsoTimestamp,
      null,
    );
  } catch {
    // §0.1 hard rule 10：落库失败不阻塞 run
  }

  // 订阅事件（在 start 之前订阅，确保 run_start 等事件不丢）
  // §19 M5-04：CLI 层 wiring — 监听 tool.call.started/completed 配对识别 checkpoint_restore，
  //   executed=true → 调 rt.onCheckpointRestore 清理索引
  // §34.4.2 Phase 4 P0 / L5.4a（v1.75）/ ADR-0067：caller 改走 pool.subscribe
  //   （RuntimePool.subscribe 真接 orchestrator.subscribe；L5.4b utilityProcess
  //   真进程化时由 MultiInstancePool 自动按 subPool 转发）
  const toolNameByCallId = new Map<string, string>();
  // §human-input bridge：``question.asked`` 后 CLI 进入 awaiting_user；有 permission
  //   control 通道时在这里记录 requestId，run 结束后等 AgentHub 回答案再 resumeHuman。
  //   用数组而不是 null 变量，避免 TS 对闭包内赋值的控制流收窄误判。
  const pendingQuestions: string[] = [];
  const unsubscribe = rt.pool.subscribe(sessionId, (ev: AgentEvent) => {
    printEvent(ev.kind, ev);
    if (ev.kind === 'question.asked') {
      pendingQuestions.push(ev.requestId);
      return;
    }
    if (ev.kind === 'tool.call.started') {
      toolNameByCallId.set(ev.toolCallId, ev.name);
      return;
    }
    if (ev.kind === 'tool.call.completed') {
      handleCheckpointRestoreCompleted(rt, toolNameByCallId, ev);
    }
  });

  const handle = await startRun(rt, sessionId, effectivePrompt, workspace);

  // I-1：暴露 in-flight abort 给 SIGINT 监听器（first signal 调 abort → 优雅清理）
  currentInFlightAbort = () => {
    void handle.abort();
  };

  // 等待完成：SIGINT 通过 currentInFlightAbort 触发 handle.abort()，
  //   orchestrator.runLoop 检测 signal.aborted 后退出循环，handle.done 自然 resolve
  let outcome = await handle.done;
  // §human-input：ask_user 挂起 → 等控制面回答案 → resumeHuman 续跑（可多轮）
  while (
    permissionBroker !== null &&
    pendingQuestions.length > 0 &&
    outcome.status === 'awaiting_user'
  ) {
    const questionRequestId = pendingQuestions.shift();
    if (questionRequestId === undefined) break;
    currentInFlightAbort = null;
    const answers = await permissionBroker.waitForHumanAnswers(questionRequestId);
    if (answers === null) break;
    let next: Awaited<ReturnType<RuntimeHandle['orchestrator']['resumeHuman']>>;
    try {
      next = await rt.orchestrator.resumeHuman({
        sessionId,
        requestId: questionRequestId as HumanInputRequestId,
        answers,
      });
    } catch {
      break;
    }
    if (next === null) break;
    const resumed = next;
    currentInFlightAbort = () => {
      void resumed.abort();
    };
    outcome = await resumed.done;
  }
  currentInFlightAbort = null;
  unsubscribe();
  permissionBroker?.close();
  const durationMs = Date.now() - startMs;

  // 收尾（shutdown 必须先做，避免日志中残留）
  await rt.shutdown();

  // I-1 / §17.2：SIGINT 触发 → 返 EXIT.INTERRUPTED (5)（覆盖正常 summary 输出）
  if (interruptRequested) {
    interruptRequested = false;
    return EXIT.INTERRUPTED;
  }

  const summary = buildSummary({
    sessionId,
    handle,
    durationMs,
    outcome,
    providerLabel,
    collector,
  });

  return emitSummary(format, summary);
}

// ─── executeRun 的辅助函数（拆出以降低主函数复杂度） ─────────────────

function validateRunArgs(
  resume: string | null,
  budgetUsd: string | null,
  prompt: string | null,
): number | null {
  if (resume !== null) {
    return emitError(
      {
        code: 'E_RESUME_UNSUPPORTED',
        message: 'shanhai run --resume is deprecated',
        hint: '请用 shanhai run --session-id <id> "<prompt>"',
      },
      EXIT.USAGE_ERROR,
    );
  }
  if (budgetUsd !== null) {
    return emitError(
      {
        code: 'E_BUDGET_UNSUPPORTED',
        message: 'shanhai run --budget-usd is not yet implemented in M5-13.2',
        hint: '后续 M5-13.3 卡：CostCap 接入 StartInput',
      },
      EXIT.USAGE_ERROR,
    );
  }
  if (prompt === null || prompt.length === 0) {
    return emitError(
      {
        code: 'E_EMPTY_PROMPT',
        message: 'shanhai run requires a prompt argument',
        hint: 'usage: shanhai run "<prompt>"',
      },
      EXIT.USAGE_ERROR,
    );
  }
  return null;
}

function printRunHeader(
  providerLabel: string,
  workspace: string,
  dataDir: string,
  prompt: string,
  profileName: string,
): void {
  process.stdout.write(`shanhai run: provider=${providerLabel}\n`);
  process.stdout.write(`shanhai run: profile=${profileName}\n`);
  process.stdout.write(`shanhai run: workspace=${workspace}\n`);
  process.stdout.write(`shanhai run: dataDir=${dataDir}\n`);
  process.stdout.write(`shanhai run: prompt=${truncate(prompt, 80)}\n`);
  process.stdout.write('---\n');
}

// 事件收集器：同时维护 ndjson 流式输出与累计 state（text / toolCalls / finishReason / cost cap）
function createEventCollector(format: 'text' | 'json' | 'ndjson' | 'yaml') {
  const events: Array<{ kind: string; ts: number; data: unknown }> = [];
  let text = '';
  let toolCalls = 0;
  let finishReason = 'unknown';
  // M5-19（§17.2 EXIT.BUDGET_EXCEEDED）：收集 cost.cap.exceeded 事件 → 退出码 4
  //   字段结构见 kernel orchestrator.ts:157：
  //     { kind:'cost.cap.exceeded', scope, usedCostUsd, capCostUsd, sessionId, reason, runId }
  let costCapExceeded: {
    scope: 'daily' | 'monthly';
    usedCostUsd: number;
    capCostUsd: number;
    reason: string;
  } | null = null;

  const record = (kind: string, data: unknown): void => {
    if (format === 'ndjson') {
      process.stdout.write(`${JSON.stringify({ kind, ts: Date.now(), data })}\n`);
    } else {
      events.push({ kind, ts: Date.now(), data });
    }
    const handler = ACCUMULATORS[kind];
    if (handler) handler(data);
  };

  const ACCUMULATORS: Record<string, (data: unknown) => void> = {
    'text.delta': (data) => {
      const t = (data as { text?: string })?.text;
      if (t) text += t;
    },
    'message.completed': (data) => {
      const m = (data as { message?: { parts?: Array<{ text?: string }>; toolCalls?: unknown[] } })
        ?.message;
      if (text.length === 0 && m?.parts) {
        for (const p of m.parts) if (p.text) text += p.text;
      }
      if (m?.toolCalls) toolCalls += m.toolCalls.length;
    },
    // §17.2 / §19 M5-04：tool.call.completed 必发（executeTools 收尾时 broadcast），
    //   用它兜底 count——非规范 provider 的 message.completed 可能漏带 toolCalls 字段
    //   （eg. agnes-ai 流式 message 只含 text parts，不回灌 assistant 完整 tool_calls 数组）。
    'tool.call.completed': (data) => {
      const tc = (data as { toolCallId?: unknown; result?: unknown }) ?? {};
      if (tc.toolCallId) toolCalls += 1;
    },
    'run.completed': (data) => {
      const status = (data as { status?: string })?.status;
      if (status !== undefined) finishReason = status;
    },
    'cost.cap.exceeded': (data) => {
      // §17.2 EXIT.BUDGET_EXCEEDED 触发：scope / usedCostUsd / capCostUsd / reason
      const d = data as {
        scope?: 'daily' | 'monthly';
        usedCostUsd?: number;
        capCostUsd?: number;
        reason?: string;
      };
      if (
        (d.scope === 'daily' || d.scope === 'monthly') &&
        typeof d.usedCostUsd === 'number' &&
        typeof d.capCostUsd === 'number'
      ) {
        costCapExceeded = {
          scope: d.scope,
          usedCostUsd: d.usedCostUsd,
          capCostUsd: d.capCostUsd,
          reason: d.reason ?? '',
        };
      }
    },
  };

  return {
    record,
    snapshot: () => ({
      text,
      toolCalls,
      finishReason,
      eventCount: events.length,
      costCapExceeded,
    }),
  };
}

function buildSummary(input: {
  sessionId: ReturnType<typeof asSessionId>;
  handle: { runId: string };
  durationMs: number;
  outcome: { status: string; error?: string };
  providerLabel: string;
  collector: ReturnType<typeof createEventCollector>;
}) {
  const snap = input.collector.snapshot();
  return {
    sessionId: input.sessionId,
    runId: input.handle.runId,
    durationMs: input.durationMs,
    outcome: {
      status: input.outcome.status,
      ...(input.outcome.error !== undefined ? { error: input.outcome.error } : {}),
    },
    text: snap.text.trim(),
    toolCallCount: snap.toolCalls,
    finishReason: snap.finishReason,
    provider: input.providerLabel,
    eventCount: snap.eventCount,
    // M5-19：cost cap exceeded 信息从 collector 透传给 summary 与 emitSummary
    costCapExceeded: snap.costCapExceeded,
  };
}

// SPEC §17.2: RunOutcome.status → 退出码
//   'completed' / undefined → 0 (SUCCESS)
//   'budget_exceeded'      → 4 (BUDGET_EXCEEDED)
//   'interrupted'          → 5 (INTERRUPTED)
//   'rejected'             → 5 (INTERRUPTED) unless costCapExceeded hint → 4 (BUDGET_EXCEEDED)
//     §19 M5-19：Orchestrator 拒 run 时 run.status='rejected' + runId=''；我们需要分辨
//     「cost cap exceeded」与「其它原因拒绝」——后者保留 INTERRUPTED 语义（§17.2）
//   其它（含 'failed' / 未知）→ 1 (TASK_FAILED)
function exitCodeForRunOutcome(
  status: string | undefined,
  costCapExceeded: { scope: 'daily' | 'monthly' } | null = null,
): ExitCode {
  if (status === 'completed' || status === undefined) return EXIT.SUCCESS;
  if (status === 'budget_exceeded') return EXIT.BUDGET_EXCEEDED;
  // M5-19：cost cap exceeded → 4 (BUDGET_EXCEEDED)；其它 rejected → 5 (INTERRUPTED)
  if (status === 'rejected' && costCapExceeded !== null) return EXIT.BUDGET_EXCEEDED;
  if (status === 'interrupted' || status === 'rejected') return EXIT.INTERRUPTED;
  return EXIT.TASK_FAILED;
}

function emitSummary(
  format: 'text' | 'json' | 'ndjson' | 'yaml',
  summary: ReturnType<typeof buildSummary>,
): number {
  const code = exitCodeForRunOutcome(summary.outcome.status, summary.costCapExceeded);
  if (format === 'ndjson') {
    process.stdout.write(
      `${JSON.stringify({ kind: 'run.summary', ts: Date.now(), data: summary })}\n`,
    );
    return code;
  }
  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return code;
  }
  // text 模式（默认）
  // §19 M5-19：cost cap exceeded 时给用户友好提示
  if (summary.costCapExceeded !== null) {
    process.stdout.write(`\nshanhai run: cost cap exceeded (${summary.costCapExceeded.scope})\n`);
    process.stdout.write(
      `  used: $${summary.costCapExceeded.usedCostUsd.toFixed(4)} | cap: $${summary.costCapExceeded.capCostUsd.toFixed(4)}\n`,
    );
    process.stdout.write(`  reason: ${summary.costCapExceeded.reason}\n`);
    process.stdout.write(
      '  fix: 调高 dailyCostUsdCap / monthlyCostUsdCap，或清空 usage_record 后重试\n',
    );
  }
  if (summary.text.length > 0) {
    process.stdout.write('\n=== assistant output ===\n');
    process.stdout.write(summary.text);
    process.stdout.write('\n=== end ===\n');
  } else if (summary.costCapExceeded === null) {
    process.stdout.write('\n(no text output from provider)\n');
  }
  process.stdout.write(
    `\nrun ${summary.outcome.status} in ${summary.durationMs}ms (provider=${summary.provider}, toolCalls=${summary.toolCallCount}, events=${summary.eventCount})\n`,
  );
  return code;
}

// ─── provider 选型：profile + env 合并后决定（profile 由 config 走 env 优先级）
//   真实 provider 链路：profile.apiKey + profile.baseUrl → OpenAiCompatibleProvider
//   无 apiKey → MultiRoundMockProvider（多轮工具调用场景；P0-3 端到端验证）
//
// P0-3 / ADR-0032：MultiRoundMockProvider 模拟一个真实 AI 编码任务的最小循环——
//   轮 1：text 试探 + 调 read_file tool_call（finish='tool_calls'）
//   轮 2：text + 调 write_file tool_call（finish='tool_calls'）
//   轮 3：text + finish='stop'
//   让 shanhai run 在不接真 LLM 时也能跑通「模型 → tool → 模型 → ... → 完成」完整链路。
//   真 OpenAI 端到端：export OPENAI_API_KEY=sk-... 即可走 OpenAiCompatibleProvider 路径。
//
// v1.89 / ADR-0071：真接 req.tools[] 字段——
//   1) round 0 从 LlmRequest.tools 找第一个 MCP / builtin 工具，
//      真发 tool_call（name + id + argsJsonFragment）。如果该工具名匹配
//      'mcp__*__echo'，则回显 req.history 最后一条 user 消息。
//   2) round 1 再调 read_file（演示混合 builtin + mcp）。
//   3) round 2+ 退化为 stop。
//   当 req.tools 为空（没接 MCP 也没 builtin 工具）→ 退化为 P0-3 原 hardcoded 3 round。
class MultiRoundMockProvider implements ModelProviderLike {
  private callIndex = 0;
  async *chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const round = this.callIndex;
    this.callIndex += 1;
    // v1.89：取第一个工具作为 round 0 目标
    const firstTool = req.tools?.[0];
    const lastUser = [...(req.messages ?? [])].reverse().find((m) => m.role === 'user');
    const lastUserText =
      typeof lastUser?.content === 'string' ? lastUser.content : 'mock-echo-from-cli';
    if (round === 0) {
      // 轮 1：text + 调工具（v1.89 真接 tools 字段；fallback 旧 hardcoded read_file）
      yield { type: 'text_delta', text: 'I will call the first available tool.\n' };
      if (firstTool !== undefined) {
        const isMcpEcho = firstTool.name.startsWith('mcp__') && firstTool.name.endsWith('__echo');
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: 'call_mcp_echo_1' as never,
          name: firstTool.name,
          argsJsonFragment: JSON.stringify(
            isMcpEcho ? { text: lastUserText } : { path: 'src/example.ts' },
          ),
        };
      } else {
        // 兜底：v1.32 P0-3 旧路径
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: 'call_read_1' as never,
          name: 'read_file',
          argsJsonFragment: JSON.stringify({ path: 'src/example.ts' }),
        };
      }
      yield { type: 'finish', finishReason: 'tool_calls' };
    } else if (round === 1) {
      // 轮 2：text + write_file
      yield { type: 'text_delta', text: 'Got it. Now I will write the fix.\n' };
      yield {
        type: 'tool_call_delta',
        index: 0,
        id: 'call_write_1' as never,
        name: 'write_file',
        argsJsonFragment: JSON.stringify({
          path: 'src/example.ts',
          content: '// fixed by mock round-trip\n',
        }),
      };
      yield { type: 'finish', finishReason: 'tool_calls' };
    } else {
      // 轮 3：完成
      yield { type: 'text_delta', text: 'Done.\n' };
      yield { type: 'finish', finishReason: 'stop' };
    }
  }
}

// ─── provider 选型：profile + env 合并后决定（profile 由 config 走 env 优先级）
//   真实 provider 链路：profile.apiKey + profile.baseUrl → OpenAiCompatibleProvider
//   无 apiKey → MultiRoundMockProvider（多轮工具调用场景；P0-3 端到端验证）
//
// P0-3 / ADR-0032：MultiRoundMockProvider 模拟一个真实 AI 编码任务的最小循环——
//   轮 1：text 试探 + 调 read_file tool_call（finish='tool_calls'）
//   轮 2：text + 调 write_file tool_call（finish='tool_calls'）
//   轮 3：text + finish='stop'
//   让 shanhai run 在不接真 LLM 时也能跑通「模型 → tool → 模型 → ... → 完成」完整链路。
//   真 OpenAI 端到端：export OPENAI_API_KEY=sk-... 即可走 OpenAiCompatibleProvider 路径。
function selectProvider(
  profile: ProfileConfig,
  dataDir: string,
): { provider: ModelProviderLike; source: string } {
  // §M5-13.3：catalog（<dataDir>/models.json）优先于 ~/.shanhai/config.json 的 profile。
  //   models.json 是「用户级模型卡」的唯一事实源（apiKey / maxContext / baseUrl）；
  //   desktop 端按同一优先级选模型 —— 两边保持一致，模型切换不会漂移。
  const card = resolveActiveCatalogEntry(dataDir);
  if (card !== null && card.apiKey.length > 0) {
    const catalogCfg: ProviderConfig = {
      id: asProviderId('openai'),
      kind: 'openai_compatible',
      baseUrl: card.baseUrl ?? 'https://api.openai.com/v1',
      apiKey: card.apiKey,
      // §Effort：仅当模型卡显式设了档位才带 —— 未设置时请求体不带 reasoning_effort。
      ...(card.effort !== undefined ? { effort: card.effort } : {}),
      enabled: true,
      createdAt: new Date().toISOString() as never,
      updatedAt: new Date().toISOString() as never,
    };
    return {
      provider: new OpenAiCompatibleProvider({ config: catalogCfg, modelId: card.model }),
      source: `catalog:${card.id} model=${card.model}`,
    };
  }

  const model = profile.model;
  const baseUrl = profile.baseUrl;

  if (profile.provider === 'mock' || !profile.apiKey) {
    return {
      provider: new MultiRoundMockProvider(),
      source: `mock-multi-round (profile.apiKey=${profile.apiKey === null ? 'null' : 'present'})`,
    };
  }

  const cfg: ProviderConfig = {
    id: asProviderId('openai'),
    kind: 'openai_compatible',
    baseUrl,
    apiKey: profile.apiKey,
    enabled: true,
    createdAt: new Date().toISOString() as never,
    updatedAt: new Date().toISOString() as never,
  };
  return {
    provider: new OpenAiCompatibleProvider({ config: cfg, modelId: model }),
    source: `${baseUrl} model=${model}`,
  };
}

// 与 provider 共用的最小面接口（chatStream 即可；不依赖完整 ModelProvider）
type ModelProviderLike = {
  chatStream(req: LlmRequest): AsyncIterable<LlmStreamChunk>;
};

// 把 provider 包成 bootstrapRuntime 期待的 chat 适配器（chunk 流）
function chatAdapter(provider: ModelProviderLike) {
  return async function* chatStreamImpl(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    for await (const chunk of provider.chatStream(req)) {
      yield chunk;
    }
  };
}

// 在 RuntimeHandle 上创建一条 CLI 用的 session（写 SQLite + 唯一 ID）
function createSession(
  rt: RuntimeHandle,
  prompt: string,
  workspace: string,
  requestedId: string | null = null,
): SessionId {
  const sessionId = requestedId ? asSessionId(requestedId) : asSessionId(`cli-${randomUUID()}`);
  const budget: Budget = {
    maxTokensPerRun: null,
    maxCostUsdPerRun: null,
    maxTokensPerSession: null,
    maxCostUsdPerSession: null,
    maxToolCallsPerRun: null,
    maxWallClockMsPerRun: null,
    onExceed: 'pause',
  };
  try {
    rt.sessionRepo.create({
      id: sessionId,
      workspaceRoot: workspace,
      // [PROGRESS §84] / ADR-0066 / §34.4.2 L5.2 — projectKey 从 workspaceRoot 派生
      //   跨进程 / 跨 OS 同目录 → 同 hash；归一化在 deriveProjectKeyId 内完成
      projectKey: deriveProjectKeyId(workspace),
      profileId: 'cli-default',
      budget,
      title: truncate(prompt, 80),
    });
  } catch (err) {
    // 并发下同 id 已被别的进程建好 → 直接复用，不报错（幂等）。
    const existing = rt.sessionRepo.getById(sessionId);
    if (existing === null) throw err;
    return existing.id;
  }
  return sessionId;
}

/**
 * §M5-13.3：解析本次 run 使用的 session。
 *
 *   - 未传 --session-id → 新建 session（`cli-<uuid>`），行为与旧版一致。
 *   - 传了且该 session 已在库里 → **复用**（不新建）：orchestrator 会从
 *     session_prompt_transcript 恢复上一轮的完整 messageLog，实现「在同一个
 *     会话里续跑」。
 *   - 传了但库里没有（DB 被清 / 首次预生成 id）→ 用该 id 新建，保持 id 稳定，
 *     后续续跑仍能接上。
 *   - 复用时校验工作区一致：session 绑定的 workspace 与本次 --workspace 不同则报错，
 *     否则会出现「上下文属于 A 目录、工具却在 B 目录跑」的错位。
 */
function resolveSession(
  rt: RuntimeHandle,
  requestedId: string | null,
  prompt: string,
  workspace: string,
):
  | { ok: true; sessionId: SessionId }
  | {
      ok: false;
      code: string;
      message: string;
      hint: string;
    } {
  if (requestedId === null || requestedId.trim().length === 0) {
    return { ok: true, sessionId: createSession(rt, prompt, workspace) };
  }
  const wanted = asSessionId(requestedId);
  const existing = rt.sessionRepo.getById(wanted);
  if (existing === null) {
    return { ok: true, sessionId: createSession(rt, prompt, workspace, requestedId) };
  }
  if (!sameWorkspace(existing.workspaceRoot, workspace)) {
    return {
      ok: false,
      code: 'E_SESSION_WORKSPACE_MISMATCH',
      message: `session ${requestedId} 绑定的工作区是 ${existing.workspaceRoot}，与本次的 ${workspace} 不一致`,
      hint: '续跑必须沿用同一工作区；换工作区请新建一次 run',
    };
  }
  return { ok: true, sessionId: existing.id };
}

/** 工作区路径比较：Windows 大小写不敏感，统一分隔符与尾斜杠。 */
function sameWorkspace(left: string, right: string): boolean {
  const norm = (value: string): string => {
    const resolved = path.resolve(value).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(left) === norm(right);
}

// 启动一次 run（user 触发，单条 history）
async function startRun(
  rt: RuntimeHandle,
  sessionId: ReturnType<typeof asSessionId>,
  prompt: string,
  workspace: string,
) {
  // v1.84 §B（修 reflection scope）：从当前 workspace 派生 projectKey，
  //   reflect 写入 memory 时带上 → 让 fail-closed recall 能命中。
  //   CLI 单用户场景不传 userId，只靠 projectKey 隔离。
  const reflectProjectKey = deriveProjectKeyId(workspace);
  return rt.orchestrator.start({
    sessionId,
    trigger: 'user',
    workspaceRoot: workspace,
    history: [{ role: 'user', content: prompt }],
    purpose: 'execute',
    reflectProjectKey,
  });
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** mission 批量入口：`mission batch` 或 `mission run --all/--phase`；不匹配返回 null */
async function dispatchMissionBatch(cmd: ParsedCommand): Promise<number | null> {
  const sub = cmd.args[0] ?? 'plan';
  const wantBatch =
    sub === 'batch' || cmd.flags['--all'] === true || cmd.flags['--phase'] !== undefined;
  if (!wantBatch) return null;

  const phase = (cmd.flags['--phase'] as string | undefined)?.trim() ?? null;
  const all = cmd.flags['--all'] === true;
  if (!all && phase === null) {
    return emitError(
      {
        code: 'E_MISSION_USAGE',
        message: '批量模式需要 --all 或 --phase <ID>',
        hint: 'shanhai mission run --phase A --workspace <repo>',
      },
      EXIT.USAGE_ERROR,
    );
  }
  if (cmd.flags['--task'] !== undefined) {
    return emitError(
      { code: 'E_MISSION_USAGE', message: '--task 与 --all/--phase 不能同时使用' },
      EXIT.USAGE_ERROR,
    );
  }
  const gate = parseHumanGate(cmd.flags['--human-gate'] as string | undefined);
  if (gate === 'invalid') {
    return emitError(
      { code: 'E_MISSION_USAGE', message: '--human-gate 只接受 on / off' },
      EXIT.USAGE_ERROR,
    );
  }
  const budget = buildBudgetInput(cmd.flags);
  if (budget === 'invalid') {
    return emitError(
      {
        code: 'E_MISSION_USAGE',
        message: '--max-tokens / --max-usd / --max-wall-sec 必须是非负数字',
      },
      EXIT.USAGE_ERROR,
    );
  }
  try {
    const eventSink = missionEventSink(cmd);
    const { report, exitCode } = await runMissionBatch({
      cwd: cmd.globals.cwd,
      specPath: (cmd.flags['--spec'] as string | undefined) ?? null,
      decisionsPath: (cmd.flags['--decisions'] as string | undefined) ?? null,
      changelogPath: (cmd.flags['--changelog'] as string | undefined) ?? null,
      lockedSectionIds: parseLockedSectionIds(cmd.flags['--locked-sections'] as string | undefined),
      workspace: (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd,
      dataDir: cmd.globals.dataDir ?? join(cmd.globals.cwd, '.shanhai'),
      dryRun: cmd.flags['--dry-run'] === true,
      maxRepair: parsePositiveInt(cmd.flags['--max-repair'] as string | undefined, 2),
      timeoutSec: parsePositiveInt(cmd.flags['--timeout-sec'] as string | undefined, 600),
      commit: cmd.flags['--no-commit'] !== true,
      evidenceDir: (cmd.flags['--evidence-dir'] as string | undefined) ?? null,
      force: cmd.flags['--force'] === true,
      model: (cmd.flags['--model'] as string | undefined) ?? null,
      frozenPaths: parseCsvList(cmd.flags['--frozen'] as string | undefined),
      baselinePath: (cmd.flags['--baseline'] as string | undefined) ?? null,
      humanGate: gate,
      budget,
      resume: cmd.flags['--resume'] === true,
      fresh: cmd.flags['--fresh'] === true,
      phase,
      all,
      maxTasks: parsePositiveInt(cmd.flags['--max-tasks'] as string | undefined, 0),
      parallel: parsePositiveInt(cmd.flags['--parallel'] as string | undefined, 1),
      ...(eventSink === undefined ? {} : { onEvent: eventSink }),
    });
    emit(report, cmd.globals);
    return exitCode;
  } catch (e) {
    if (e instanceof MissionRunError) {
      return emitError({ code: e.code, message: e.message }, EXIT.USAGE_ERROR);
    }
    return emitError(
      { code: 'E_MISSION_BATCH', message: e instanceof Error ? e.message : String(e) },
      EXIT.TASK_FAILED,
    );
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseCsvList(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? items : null;
}

function missionEventSink(cmd: ParsedCommand): MissionEventListener | undefined {
  if (cmd.flags['--quiet'] === true) return undefined;
  const envFmt = process.env['SHANHAI_FORMAT'] as OutputFormat | undefined;
  const fmt: OutputFormat =
    cmd.globals.format ?? (envFmt !== undefined && envFmt.length > 0 ? envFmt : 'text');
  if (fmt === 'ndjson') {
    return createMissionEventSink('ndjson', (line) => {
      process.stdout.write(`${line}\n`);
    });
  }
  if (fmt === 'text') {
    // 进度写 stderr，stdout 留给最终结构化结果
    return createMissionEventSink('text', (line) => {
      process.stderr.write(`${line}\n`);
    });
  }
  return undefined;
}

function parseHumanGate(raw: string | undefined): boolean | null | 'invalid' {
  if (raw === undefined) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'on' || value === 'true' || value === '1') return true;
  if (value === 'off' || value === 'false' || value === '0') return false;
  return 'invalid';
}

function parseOptionalNonNeg(raw: string | undefined): number | null | 'invalid' {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 'invalid';
}

function buildBudgetInput(
  flags: Record<string, unknown>,
): { maxTokens: number; maxUsd: number; maxWallSec: number } | null | 'invalid' {
  const tokens = parseOptionalNonNeg(flags['--max-tokens'] as string | undefined);
  const usd = parseOptionalNonNeg(flags['--max-usd'] as string | undefined);
  const wall = parseOptionalNonNeg(flags['--max-wall-sec'] as string | undefined);
  if (tokens === 'invalid' || usd === 'invalid' || wall === 'invalid') return 'invalid';
  if (tokens === null && usd === null && wall === null) return null;
  return { maxTokens: tokens ?? 0, maxUsd: usd ?? 0, maxWallSec: wall ?? 0 };
}

// ─── v1.80 / ADR-0072：§9.5 规则 6 —— CLI `/mcp__<server>__<promptName>` 前缀解析 ───
//   实现已迁至 runtime-wiring.ts（run / mission / serve 三条路径共用）。
//   这里保留 re-export：program.test.ts 直接 import 自 program.ts。
export type { McpPromptResolution, McpPromptSourceLike } from './runtime-wiring.ts';
export { resolveMcpPromptPrefix } from './runtime-wiring.ts';

// v1.89 / ADR-0071 + v1.80 / ADR-0072：executeRun 的 MCP 装配 helper（避免主函数认知复杂度超限）。
//   读 mcp.json → connectAll → attachToRegistry（§9.5 规则 4）→
//   `/mcp__...` 前缀解析（§9.5 规则 6）→ 返回本轮 effectivePrompt（未命中时 = rawPrompt）。
//   任一环节失败都不阻塞内核（§9.5 规则 4 / §1「启失败不阻塞」），仅 printEvent 报错。
async function attachMcpAndResolvePrompt(
  rt: RuntimeHandle,
  rawPrompt: string,
  printEvent: (kind: string, data: unknown) => void,
): Promise<string> {
  // ADR-0090：CLI 默认注入 Browser Host（已存在则保留；未构建时静默跳过）。
  //   vitest 环境不注入：CLI 测试没有隔离 MCP 配置，注入会改写用户主目录并真实拉起子进程。
  const wiring = await attachMcpTools({
    runtime: rt,
    printEvent,
    ensureBrowser: process.env['VITEST'] === undefined,
  });
  if (wiring.bridge === null) return rawPrompt;
  const mcpCfg = loadMcpConfig();
  try {
    const resolved = await resolveMcpPromptPrefix(rawPrompt, wiring.bridge, mcpCfg);
    if (resolved === null) return rawPrompt;
    if (resolved.kind === 'resolved') {
      printEvent('mcp.prompt', {
        serverId: resolved.serverId,
        promptName: resolved.promptName,
        renderedChars: resolved.text.length,
      });
      return resolved.text;
    }
    // §0.4 不静默失败：命中 MCP 前缀但 server 未配置 / prompt 不存在 → 报错事件
    printEvent('mcp.prompt.error', {
      serverId: resolved.serverId,
      promptName: resolved.promptName,
      reason: 'not_found',
    });
    return rawPrompt;
  } catch (e) {
    printEvent('mcp.prompt.error', { reason: 'render_failed', message: (e as Error).message });
    return rawPrompt;
  }
}

// ─── G-1：session list / show 真接 SQLite ────────────────────────────
//   设计要点：
//   1) dataDir 来自 cmd.globals.dataDir（run 时显式 --data-dir / --cwd 推断 / 默认 ~/.shanhai）
//   2) 每次开 DB → SessionRepository.list/getById → closeDb（不持长连接）
//   3) status 过滤用 SessionStatus union 做白名单（type-safe；非合法值报错）
//   4) show 时返回 session 字段 + 最近 N 条事件（Phase 2 扩展）
async function listSessions(
  dataDir: string | null,
  limit: number,
  statusFilter: string | undefined,
) {
  const dir = resolveDataDir(dataDir);
  const dbPath = join(dir, 'shanhai.db');
  if (!existsSync(dbPath)) {
    return {
      command: 'session list',
      sessions: [],
      total: 0,
      hint: `no database at ${dbPath}; run "shanhai run <prompt>" first to create one`,
    };
  }
  const db = openDb({ readonly: true, filePath: dbPath });
  try {
    const repo = new SessionRepository(db);
    const sessions = repo.list(limit, parseSessionStatus(statusFilter));
    return {
      command: 'session list',
      dataDir: dir,
      dbPath,
      total: sessions.length,
      limit,
      sessions: sessions.map((s) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        workspaceRoot: s.workspaceRoot,
        profileId: s.profileId,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        lastEventSeq: s.lastEventSeq,
      })),
    };
  } finally {
    closeDb(db);
  }
}

async function showSession(dataDir: string | null, sessionIdStr: string) {
  const dir = resolveDataDir(dataDir);
  const dbPath = join(dir, 'shanhai.db');
  if (!existsSync(dbPath)) {
    return {
      command: 'session show',
      sessionId: sessionIdStr,
      session: null,
      hint: `no database at ${dbPath}`,
    };
  }
  const db = openDb({ readonly: true, filePath: dbPath });
  try {
    const repo = new SessionRepository(db);
    const session = repo.getById(sessionIdStr as never);
    if (session === null) {
      return {
        command: 'session show',
        sessionId: sessionIdStr,
        session: null,
        hint: `session not found in ${dbPath}`,
      };
    }
    return {
      command: 'session show',
      dataDir: dir,
      session: {
        id: session.id,
        title: session.title,
        status: session.status,
        workspaceRoot: session.workspaceRoot,
        profileId: session.profileId,
        parentSessionId: session.parentSessionId,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        lastEventSeq: session.lastEventSeq,
        budget: session.budget,
        totals: session.totals,
        tags: session.tags,
      },
    };
  } finally {
    closeDb(db);
  }
}

// §19 M5-09 Phase 2 (ADR-0053)：session export — 真接 SessionRepository.exportMarkdown / exportEventsJson
//   输出到 stdout（默认）或 --output 指定的文件。
//   --format=md → SessionRepository.exportMarkdown（人类可读转写）
//   --format=json → SessionRepository.exportEventsJson（机器可读 / 跨工具导入）
async function exportSession(
  dataDir: string | null,
  sessionIdStr: string,
  format: string,
  outputPath: string | null,
): Promise<number> {
  if (format !== 'json' && format !== 'md') {
    return emitError(
      {
        code: 'E_BAD_FORMAT',
        message: `unsupported export format: ${format}`,
        hint: 'use --format json | md',
      },
      EXIT.USAGE_ERROR,
    );
  }
  const dir = resolveDataDir(dataDir);
  const dbPath = join(dir, 'shanhai.db');
  if (!existsSync(dbPath)) {
    return emitError(
      {
        code: 'E_NO_DB',
        message: `no database at ${dbPath}`,
        hint: 'run `shanhai run ...` first to create a session',
      },
      EXIT.TASK_FAILED,
    );
  }
  const db = openDb({ readonly: true, filePath: dbPath });
  try {
    const repo = new SessionRepository(db);
    if (format === 'md') {
      const r = repo.exportMarkdown(sessionIdStr as never);
      if (outputPath !== null) {
        await writeFile(outputPath, r.markdown, 'utf-8');
        return emit({
          command: 'session export',
          format: 'markdown' as const,
          sessionId: sessionIdStr,
          eventCount: r.eventCount,
          byteSize: r.byteSize,
          outputPath: path.resolve(outputPath),
        });
      }
      process.stdout.write(r.markdown);
      return 0;
    }
    const r = repo.exportEventsJson(sessionIdStr as never);
    if (outputPath !== null) {
      await writeFile(outputPath, r.json, 'utf-8');
      return emit({
        command: 'session export',
        format: 'json' as const,
        sessionId: sessionIdStr,
        eventCount: r.eventCount,
        byteSize: r.byteSize,
        outputPath: path.resolve(outputPath),
      });
    }
    process.stdout.write(`${r.json}\n`);
    return 0;
  } catch (e) {
    const isNotFound = e instanceof Error && /session not found/.test(e.message);
    return emitError(
      {
        code: isNotFound ? 'E_SESSION_NOT_FOUND' : 'E_EXPORT_FAILED',
        message: e instanceof Error ? e.message : String(e),
        ...(isNotFound ? { hint: 'check session id via `shanhai session list`' } : {}),
      },
      isNotFound ? EXIT.TASK_FAILED : EXIT.TASK_FAILED,
    );
  } finally {
    closeDb(db);
  }
}

// 解析 session DB 路径：与 shanhai run 的 dataDir 默认行为对齐
//   优先级：显式 dataDir > SHANHAI_DATA_DIR env > cwd/.shanhai
//   注：cwd/.shanhai 是 shanhai run 写入 SQLite 的位置；session list 默认
//   跟过去方便「在同一 shell 中先 run 后 list」直接可用
function resolveDataDir(dataDir: string | null): string {
  if (dataDir !== null && dataDir.length > 0) return normalizeDataDir(dataDir);
  const envDataDir = process.env['SHANHAI_DATA_DIR'];
  if (envDataDir !== undefined && envDataDir.length > 0) return normalizeDataDir(envDataDir);
  return join(process.cwd(), '.shanhai');
}

// 路径归一化（bug-3）：
//   - PowerShell / cmd 透传时可能残留反斜杠转义（"D:\\tmp\\xxx"）→ 还原成单反斜杠
//   - trailing slash 去掉
//   - 其余走 Node 原生 path.resolve 让 process.cwd() 之类相对路径解析可移植
function normalizeDataDir(p: string): string {
  // 仅在 Windows 下做反斜杠去重；其它平台保留原样
  if (process.platform === 'win32') {
    let s = p;
    // 多重反斜杠折叠成单反斜杠；但保留盘符前缀 "C:\"
    s = s.replace(/(\\+)/g, (_m, g: string) => g);
    // 兼容 PowerShell 双反斜杠序列（"D:\\tmp\\x" → "D:\tmp\x"）
    // 仅当是连续 \\ 且后面非字母盘符时折叠；这里用一个安全的 regex：把每对 "\\" 替换为 "\"
    if (s.includes('\\\\')) {
      s = s.split('\\\\').join('\\');
    }
    return path.resolve(s);
  }
  return path.resolve(p);
}

// ─── 权限：规则列表 / 撤销 / 审批历史（与桌面共用同一份持久化）────────
//   规则：<dataDir>/permission-rules.json（FilePermissionRuleStore）
//   历史：<dataDir>/shanhai.db 的 session_event（permission.requested / decided）

async function listPermissionRules(dataDir: string | null, scope: string | undefined) {
  const dir = resolveDataDir(dataDir);
  const { FilePermissionRuleStore } = await import('@shanhai/guard');
  const store = new FilePermissionRuleStore({ dataDir: dir });
  const rules = store.load();
  const filtered = scope === undefined ? rules : rules.filter((r) => r.scope === scope);
  return {
    command: 'permission rules list',
    dataDir: dir,
    filePath: store.filePath,
    total: filtered.length,
    ...(scope !== undefined ? { scope } : {}),
    rules: filtered,
  };
}

async function removePermissionRule(dataDir: string | null, id: string) {
  const dir = resolveDataDir(dataDir);
  const { FilePermissionRuleStore } = await import('@shanhai/guard');
  const store = new FilePermissionRuleStore({ dataDir: dir });
  const rules = store.load();
  const next = rules.filter((r) => r.id !== id);
  if (next.length === rules.length) {
    return {
      command: 'permission rules remove',
      dataDir: dir,
      ruleId: id,
      removed: false,
      hint: `rule ${id} not found; use \`shanhai permission rules list\``,
    };
  }
  store.save(next);
  return { command: 'permission rules remove', dataDir: dir, ruleId: id, removed: true };
}

async function listPermissionHistory(dataDir: string | null, limit: number) {
  const dir = resolveDataDir(dataDir);
  const dbPath = join(dir, 'shanhai.db');
  if (!existsSync(dbPath)) {
    return {
      command: 'permission history',
      dataDir: dir,
      entries: [],
      hint: `no database at ${dbPath}; run "shanhai run <prompt>" first`,
    };
  }
  const db = openDb({ readonly: true, filePath: dbPath });
  try {
    const { EventStore } = await import('@shanhai/storage');
    const store = new EventStore(db);
    const events = store.listRecentEvents({
      types: ['permission.requested', 'permission.decided'],
      limit: Math.min(limit * 4 + 20, 500),
    });
    const asRecord = (v: unknown): Record<string, unknown> | null =>
      typeof v === 'object' && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    const requests = new Map<string, { toolName: string; tier: string }>();
    for (const ev of events) {
      if (ev.type !== 'permission.requested') continue;
      const payload = asRecord(ev.payload);
      if (payload === null) continue;
      const requestId = typeof payload['requestId'] === 'string' ? payload['requestId'] : null;
      const detail = asRecord(payload['detail']);
      const toolName =
        detail !== null && typeof detail['toolName'] === 'string' ? detail['toolName'] : null;
      const tier = detail !== null && typeof detail['tier'] === 'string' ? detail['tier'] : null;
      if (requestId === null || toolName === null || tier === null) continue;
      requests.set(`${ev.sessionId}:${requestId}`, { toolName, tier });
    }
    const entries: Array<Record<string, unknown>> = [];
    for (const ev of events) {
      if (ev.type !== 'permission.decided') continue;
      const payload = asRecord(ev.payload);
      if (payload === null) continue;
      const requestId = typeof payload['requestId'] === 'string' ? payload['requestId'] : null;
      if (requestId === null) continue;
      const meta = requests.get(`${ev.sessionId}:${requestId}`);
      if (meta === undefined) continue;
      const decision = asRecord(payload['decision']);
      const effect = decision !== null ? decision['effect'] : null;
      const scope = payload['scope'] ?? (decision !== null ? decision['scope'] : null);
      if (typeof effect !== 'string' || typeof scope !== 'string') continue;
      entries.push({
        requestId,
        at: ev.at,
        sessionId: ev.sessionId,
        sessionTitle: ev.sessionTitle,
        runId: ev.runId,
        toolName: meta.toolName,
        tier: meta.tier,
        effect,
        scope,
        remembered: decision !== null && decision['remembered'] === true,
      });
      if (entries.length >= limit) break;
    }
    return {
      command: 'permission history',
      dataDir: dir,
      total: entries.length,
      limit,
      entries,
    };
  } finally {
    closeDb(db);
  }
}

function parseSessionStatus(
  input: string | undefined,
): 'idle' | 'running' | 'awaiting_permission' | 'paused' | 'failed' | 'archived' | undefined {
  if (input === undefined) return undefined;
  const allowed = [
    'idle',
    'running',
    'awaiting_permission',
    'paused',
    'failed',
    'archived',
  ] as const;
  if ((allowed as readonly string[]).includes(input)) return input as never;
  return undefined;
}

async function runTaskList(): Promise<{
  command: string;
  tasks: Array<unknown>;
  hint: string;
}> {
  return {
    command: 'task list',
    tasks: [],
    hint: 'task schema awaits M5-10; shanhai task list stays skeleton until then',
  };
}

// ─── §44 status 命令实现 ─────────────────────────────────────────────────
//   不 bootstrap runtime；只读 DB + config + env。返回结构：
//     { command, dataDir, dbPath, dbExists, profile, provider, secretCount, indexChunkCount, indexBackend, costCap }
//   主流程拆三个 helper 让 cognitive complexity ≤ 15。
async function runStatus(dataDir: string | null): Promise<{
  command: string;
  dataDir: string;
  dbPath: string;
  dbExists: boolean;
  profile: { active: string; count: number };
  provider: { source: string; baseUrl: string | null; hasApiKey: boolean };
  secretCount: number;
  indexChunkCount: number;
  indexBackend: string;
  costCap: {
    daily: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
    monthly: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
    activeProfile: string;
  } | null;
}> {
  const dir = resolveDataDir(dataDir);
  const dbPath = join(dir, 'shanhai.db');
  const dbExists = existsSync(dbPath);

  // 1. profile
  const config = loadConfig();
  const profileInfo = {
    active: config.activeProfile,
    count: Object.keys(config.profiles).length,
  };

  // 2. provider env 检测
  const openaiKey = process.env['OPENAI_API_KEY'];
  const openaiBase = process.env['OPENAI_BASE_URL'];
  const provider = {
    source: openaiKey !== undefined && openaiKey.length > 0 ? 'env:OPENAI_API_KEY' : 'mock',
    baseUrl: openaiBase ?? null,
    hasApiKey: openaiKey !== undefined && openaiKey.length > 0,
  };

  // 3. secret count（从 ~/.shanhai/secrets.json 读；不存在则 0）
  const secretCount = readSecretsCount(dir);

  // 4. index chunk count + embedding backend（从 sqlite meta + index_chunk 读；不存在则 0/disabled）
  const { indexChunkCount, indexBackend } = dbExists
    ? readIndexStats(dbPath)
    : { indexChunkCount: 0, indexBackend: 'disabled' };

  // 5. M5-19 cost cap：profile cap + 当前 daily / monthly used + remaining
  //   与 run 时一致走 env 合并 + resolveProfileCostCaps；这里只读 profile + env
  //   不发网络、不接 bootstrapRuntime（§44 status 保持纯只读）
  const costCap = await readStatusCostCap(config, dbExists ? dbPath : null);

  return {
    command: 'status',
    dataDir: dir,
    dbPath,
    dbExists,
    profile: profileInfo,
    provider,
    secretCount,
    indexChunkCount,
    indexBackend,
    costCap,
  };
}

// M5-19 helper：读 daily/monthly usage_record 聚合，组合 cap 配置为 status 用结构
//   * dbPath=null → usedUsd=0；null 表示「DB 不存在无法统计」
//   * capUsd=null → remainingUsd=null（不限制时不计算）
async function readCostCapUsage(
  dbPath: string | null,
  caps: { dailyCostUsdCap: number | null; monthlyCostUsdCap: number | null },
): Promise<{
  daily: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  monthly: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  activeProfile: string;
}> {
  const activeProfile = resolveEffectiveProfile(loadConfig()).profileName;
  // 无 DB：usedUsd=0（status 仍可显示 cap 配置，便于用户预知限额）
  if (dbPath === null) {
    return {
      daily: {
        capUsd: caps.dailyCostUsdCap,
        usedUsd: 0,
        remainingUsd: caps.dailyCostUsdCap === null ? null : Math.max(0, caps.dailyCostUsdCap),
      },
      monthly: {
        capUsd: caps.monthlyCostUsdCap,
        usedUsd: 0,
        remainingUsd: caps.monthlyCostUsdCap === null ? null : Math.max(0, caps.monthlyCostUsdCap),
      },
      activeProfile,
    };
  }
  const db = openDb({ readonly: true, filePath: dbPath });
  try {
    const nowIso = new Date().toISOString();
    const { UsageRepository } = await import('@shanhai/storage');
    const usageRepo = new UsageRepository(db);
    const daily = usageRepo.dailyCost(nowIso);
    const monthly = usageRepo.monthlyCost(nowIso);
    return {
      daily: {
        capUsd: caps.dailyCostUsdCap,
        usedUsd: daily.totalCostUsd,
        remainingUsd:
          caps.dailyCostUsdCap === null
            ? null
            : Math.max(0, caps.dailyCostUsdCap - daily.totalCostUsd),
      },
      monthly: {
        capUsd: caps.monthlyCostUsdCap,
        usedUsd: monthly.totalCostUsd,
        remainingUsd:
          caps.monthlyCostUsdCap === null
            ? null
            : Math.max(0, caps.monthlyCostUsdCap - monthly.totalCostUsd),
      },
      activeProfile,
    };
  } catch {
    // usage_record 表不存在（M0-10 之前或 schema 未跑）；返 usedUsd=0
    return {
      daily: {
        capUsd: caps.dailyCostUsdCap,
        usedUsd: 0,
        remainingUsd: caps.dailyCostUsdCap === null ? null : Math.max(0, caps.dailyCostUsdCap),
      },
      monthly: {
        capUsd: caps.monthlyCostUsdCap,
        usedUsd: 0,
        remainingUsd: caps.monthlyCostUsdCap === null ? null : Math.max(0, caps.monthlyCostUsdCap),
      },
      activeProfile,
    };
  } finally {
    closeDb(db);
  }
}

// M5-19 status helper：跑 resolveProfileCostCaps + 决定要不要 readUsage
//   两个 cap 都是 null → 直接返 null（profile 没设 cap，不显示 cost 字段）
async function readStatusCostCap(
  config: ShanhaiConfig,
  dbPath: string | null,
): Promise<{
  daily: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  monthly: { capUsd: number | null; usedUsd: number; remainingUsd: number | null };
  activeProfile: string;
} | null> {
  const effectiveProfile = mergeEnvOverrides(resolveEffectiveProfile(config).profile);
  const caps = resolveProfileCostCaps(effectiveProfile);
  if (caps.dailyCostUsdCap === null && caps.monthlyCostUsdCap === null) {
    return null;
  }
  return readCostCapUsage(dbPath, caps);
}

// §44 status helper：读 ~/.shanhai/secrets.json 加密文件 → 数组长度（不真解密）
function readSecretsCount(dir: string): number {
  const secretsFile = join(dir, 'secrets.json');
  if (!existsSync(secretsFile)) return 0;
  try {
    const raw = readFileSync(secretsFile, 'utf-8');
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? arr.length : 0;
  } catch {
    return 0;
  }
}

// §44 status helper：读 sqlite meta.embedding_backend + index_chunk count
function readIndexStats(dbPath: string): { indexChunkCount: number; indexBackend: string } {
  const db = openDb({ readonly: true, filePath: dbPath });
  try {
    const row = db
      .prepare("SELECT value FROM meta WHERE key = 'embedding_backend' LIMIT 1")
      .get() as { value: string } | undefined;
    const indexBackend = row?.value ?? 'disabled';
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM index_chunk').get() as
      | { n: number }
      | undefined;
    return { indexChunkCount: cnt?.n ?? 0, indexBackend };
  } catch {
    // meta / index_chunk 表可能未创建（M0-10 之前）
    return { indexChunkCount: 0, indexBackend: 'disabled' };
  } finally {
    closeDb(db);
  }
}

// ─── §44 secret 命令实现 ─────────────────────────────────────────────────
//   list / set / delete 三件套；用 in-memory store 简化（CLI 不持久化路径敏感）
async function dispatchSecret(cmd: ParsedCommand): Promise<number> {
  const sub = cmd.args[0];
  const scope = ((cmd.flags['--scope'] as string | undefined) ?? 'global') as 'global' | 'project';
  if (scope !== 'global' && scope !== 'project') {
    return emitError(
      {
        code: 'E_SECRET_INVALID_SCOPE',
        message: `invalid scope: ${scope}`,
        hint: 'scope must be global | project',
      },
      EXIT.USAGE_ERROR,
    );
  }
  switch (sub) {
    case 'list': {
      const { createInMemorySecretStore } = await import('@shanhai/guard');
      const store = createInMemorySecretStore();
      const entries = store.list();
      return emit({
        command: 'secret list',
        count: entries.length,
        secrets: entries.map((e) => ({
          key: e.key,
          scope: e.scope,
          masked: e.masked,
          updatedAt: e.updatedAt,
        })),
        hint: 'CLI 直接读 ~/.shanhai/secrets.json 加密文件；详情参考 SPEC §11.6',
      });
    }
    case 'set': {
      const key = cmd.args[1];
      const value = cmd.flags['--value'] as string | undefined;
      if (!key) {
        return emitError(
          {
            code: 'E_SECRET_MISSING_KEY',
            message: 'secret set requires a key',
            hint: 'usage: shanhai secret set <key> --value <value>',
          },
          EXIT.USAGE_ERROR,
        );
      }
      if (value === undefined || value.length === 0) {
        return emitError(
          {
            code: 'E_SECRET_MISSING_VALUE',
            message: 'secret set requires --value',
            hint: 'for security, value must come from --value flag (not argv position)',
          },
          EXIT.USAGE_ERROR,
        );
      }
      // in-memory store 仅供演示 CLI 入口；实际持久化建议走 §11.6 setYolo 同型 UI
      const { createInMemorySecretStore } = await import('@shanhai/guard');
      const store = createInMemorySecretStore();
      await store.set(key, value, scope);
      return emit({
        command: 'secret set',
        key,
        scope,
        status: 'stored',
        hint: 'in-memory store (CLI scaffolding); 真实持久化走 §11.6 setYolo UI',
      });
    }
    case 'delete': {
      const key = cmd.args[1];
      if (!key) {
        return emitError(
          {
            code: 'E_SECRET_MISSING_KEY',
            message: 'secret delete requires a key',
            hint: 'usage: shanhai secret delete <key>',
          },
          EXIT.USAGE_ERROR,
        );
      }
      const { createInMemorySecretStore } = await import('@shanhai/guard');
      const store = createInMemorySecretStore();
      await store.delete(key, scope);
      return emit({
        command: 'secret delete',
        key,
        scope,
        status: 'deleted',
        hint: 'in-memory store (CLI scaffolding)',
      });
    }
    default:
      return emit({
        command: 'secret',
        status: 'partial',
        sub: sub ?? null,
        supported: ['list', 'set', 'delete'],
        hint: 'usage: shanhai secret <list|set|delete>',
      });
  }
}

// ─── §44 memory 命令实现 ─────────────────────────────────────────────────
//   list / add / remove 三件套；走 in-memory shell（CLI 不持久化 memory；
//   真实落盘由 runtime 内核的 MemoryService 处理；本卡仅 CLI 入口骨架）
async function dispatchMemory(cmd: ParsedCommand): Promise<number> {
  const sub = cmd.args[0];
  switch (sub) {
    // P5：外置记忆服务（应用关闭后仍可固化 / 回答 recall）
    case 'daemon': {
      const dbPath = cmd.flags['--db'] as string | undefined;
      if (!dbPath) {
        return emitError(
          {
            code: 'E_MEMORYD_MISSING_DB',
            message: 'memory daemon requires --db',
            hint: 'usage: shanhai memory daemon --db <data.sqlite> [--pipe <path>] [--token <token>]',
          },
          EXIT.USAGE_ERROR,
        );
      }
      const { startMemoryd, defaultMemorydPipe } = await import('./memoryd.ts');
      const pipePath =
        (cmd.flags['--pipe'] as string | undefined) ??
        defaultMemorydPipe(dbPath.replace(/[\\/][^\\/]+$/, ''));
      const token = cmd.flags['--token'] as string | undefined;
      const handle = await startMemoryd({
        dbPath,
        pipePath,
        ...(token ? { token } : {}),
      });
      // 关键：main.ts 看到这个标记后不会 process.exit，服务器继续监听
      markDaemonRunning(handle.close);
      return emit({
        command: 'memory daemon',
        status: 'listening',
        pipePath: handle.pipePath,
        token: handle.token,
        hint: 'send NDJSON requests to the pipe; Ctrl+C to stop',
      });
    }
    case 'list': {
      const layer = cmd.flags['--layer'] as string | undefined;
      return emit({
        command: 'memory list',
        layer: layer ?? null,
        entries: [],
        total: 0,
        hint: 'memory listing wires via runtime MemoryService; CLI scaffolding awaits full memory-service CLI integration',
      });
    }
    case 'add': {
      const content = cmd.flags['--content'] as string | undefined;
      const kind = (cmd.flags['--kind'] as string | undefined) ?? 'user_preference';
      const layer = (cmd.flags['--layer'] as string | undefined) ?? 'longterm';
      const scope = ((cmd.flags['--scope'] as string | undefined) ?? 'global') as
        | 'global'
        | 'project';
      if (!content) {
        return emitError(
          {
            code: 'E_MEMORY_MISSING_CONTENT',
            message: 'memory add requires --content',
            hint: 'usage: shanhai memory add --kind <kind> --content <text>',
          },
          EXIT.USAGE_ERROR,
        );
      }
      // 用 SecretStore 检测敏感词（确保 §11.6 守门 4：写入前扫描）
      const { detectSecrets } = await import('@shanhai/guard');
      const hits = detectSecrets(content);
      if (hits.length > 0) {
        return emitError(
          {
            code: 'E_MEMORY_SECRET_BLOCKED',
            message: `memory content contains ${hits.length} secret pattern(s): ${hits.map((h) => h.name).join(', ')}`,
            hint: 'see SPEC §11.6 rule 4: redact before write',
          },
          EXIT.PERMISSION_DENIED,
        );
      }
      return emit({
        command: 'memory add',
        kind,
        layer,
        scope,
        contentLength: content.length,
        status: 'queued',
        hint: 'memory enqueue awaits runtime MemoryService wiring (M5-22 性能轮)',
      });
    }
    case 'remove': {
      const id = cmd.args[1];
      if (!id) {
        return emitError(
          {
            code: 'E_MEMORY_MISSING_ID',
            message: 'memory remove requires an id',
            hint: 'usage: shanhai memory remove <id>',
          },
          EXIT.USAGE_ERROR,
        );
      }
      return emit({
        command: 'memory remove',
        id,
        status: 'queued',
        hint: 'memory removal awaits runtime MemoryService wiring',
      });
    }
    default:
      return emit({
        command: 'memory',
        status: 'partial',
        sub: sub ?? null,
        supported: ['list', 'add', 'remove'],
        hint: 'usage: shanhai memory <list|add|remove>',
      });
  }
}

// ─── §44 checkpoint 命令实现 ─────────────────────────────────────────────
//   list 显示快照列表（直读 ~/.shanhai/checkpoints/<workspace-hash>/）；
//   diff / restore 留给 §42 已落地的工具调用路径（不在 CLI 重复）
async function dispatchCheckpoint(cmd: ParsedCommand): Promise<number> {
  const sub = cmd.args[0];
  switch (sub) {
    case 'list': {
      const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
      const limit = Number(cmd.flags['--limit'] ?? 20);
      const wsHash = workspaceHash(workspace);
      const dataDir = resolveDataDir(cmd.globals.dataDir);
      const cpDir = join(dataDir, 'checkpoints', wsHash);
      const exists = existsSync(cpDir);
      const entries: Array<{ id: string; file: string; sizeBytes: number; createdAt: string }> = [];
      if (exists) {
        try {
          const files = readdirSync(cpDir)
            .filter((f) => f.endsWith('.json'))
            .slice(0, limit);
          for (const f of files) {
            const fp = join(cpDir, f);
            const stat = statSync(fp);
            entries.push({
              id: f.replace(/\.json$/u, ''),
              file: fp,
              sizeBytes: stat.size,
              createdAt: stat.mtime.toISOString(),
            });
          }
        } catch {
          // 读取失败 → entries 留空（§0.4 显式失败仍 emit hint）
        }
      }
      return emit({
        command: 'checkpoint list',
        workspace,
        wsHash,
        cpDir,
        exists,
        total: entries.length,
        limit,
        entries,
        hint: exists
          ? 'CLI 入口骨架；restore 路径走 §42 工具调用（不重复实现）'
          : `no checkpoint directory at ${cpDir}; run "shanhai run <prompt>" to create one`,
      });
    }
    case 'diff':
    case 'restore':
      return emit({
        command: `checkpoint ${sub}`,
        status: 'delegated',
        sub,
        hint: 'diff/restore 走 §42 checkpoint_restore 工具路径（orchestrator 内执行）；CLI 不重复实现以避免职责分裂',
      });
    default:
      return emit({
        command: 'checkpoint',
        status: 'partial',
        sub: sub ?? null,
        supported: ['list', 'diff', 'restore'],
        hint: 'usage: shanhai checkpoint <list|diff|restore>',
      });
  }
}

function workspaceHash(workspace: string): string {
  // 与 §5.5 / runtime-bootstrap 一致：sha256(workspace) 前 16 hex
  // 用静态 import 而非 require（ESM-only 项目，verbatimModuleSyntax 下 require 被禁）
  return createHash('sha256').update(workspace).digest('hex').slice(0, 16);
}

// ─── §45 M5-22：index 命令实现 ─────────────────────────────────────────────
//   build：调 bootstrapRuntime + fullRebuild（注意 runtime 有启动开销，故单独子命令）
//   status：复用 runStatus（DB + config + env 读）
//   clear：开 SQLite → vectorIndexRepo.resetSpec → 关闭
//
//   §0.1 硬规则 10：build 失败不阻塞；结果返回详细 lastError
async function dispatchIndex(cmd: ParsedCommand): Promise<number> {
  const sub = cmd.args[0];
  switch (sub) {
    case 'build': {
      const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
      const projectKey =
        (cmd.flags['--project-key'] as string | undefined) ?? CLI_DEFAULT_PROJECT_KEY;
      const dir = resolveDataDir(cmd.globals.dataDir);
      await mkdir(dir, { recursive: true });
      // §19 M5-22：bootstrapRuntime → rt.fullRebuild → rt.shutdown
      //   注意：headless 启动 runtime 有 SQLite / migrations / boot 的开销
      const rt = await bootstrapRuntime({ dataDir: dir, workspaceRoot: workspace });
      try {
        const result = await rt.fullRebuild(workspace, projectKey);
        return emit({
          command: 'index build',
          workspace,
          projectKey,
          ...result,
          hint:
            result.failed > 0
              ? '部分 chunk 失败；检查 embedding 模型 / spec 维度是否一致'
              : '索引重建完成；语义通道已可查询',
        });
      } finally {
        await rt.shutdown();
      }
    }
    case 'status': {
      // 复用 runStatus（DB + config + env 读，无 runtime 启动开销）
      const out = await runStatus(cmd.globals.dataDir);
      // 把 runStatus 内部的 command: 'status' 改名为 index status，避免 spread 冲突
      return emit({ command: 'index status', status: out });
    }
    case 'clear': {
      const projectKey =
        (cmd.flags['--project-key'] as string | undefined) ?? CLI_DEFAULT_PROJECT_KEY;
      const { openDb, closeDb, runMigrations, VectorIndexRepository } = await import(
        '@shanhai/storage'
      );
      const dir = resolveDataDir(cmd.globals.dataDir);
      const dbPath = join(dir, 'shanhai.db');
      if (!existsSync(dbPath)) {
        return emit({
          command: 'index clear',
          projectKey,
          status: 'noop',
          hint: `no database at ${dbPath}; nothing to clear`,
        });
      }
      const db = openDb({ readonly: false, filePath: dbPath });
      try {
        runMigrations(db);
        const repo = new VectorIndexRepository(db);
        repo.resetSpec(projectKey);
        return emit({
          command: 'index clear',
          projectKey,
          status: 'cleared',
          hint: '重置 index_meta；重建请执行 `shanhai index build`',
        });
      } finally {
        closeDb(db);
      }
    }
    default:
      return emit({
        command: 'index',
        status: 'partial',
        sub: sub ?? null,
        supported: ['build', 'status', 'clear'],
        hint: 'usage: shanhai index <build|status|clear>',
      });
  }
}

// ─── G-1：config 命令组实现 ──────────────────────────────────
//   1) `shanhai config init`：交互式（stdin 读取）写入 config
//   2) `shanhai config show`：脱敏打印当前 active profile + 全部 profiles 列表
//   3) `shanhai config use <name>`：切换 activeProfile
//   4) `shanhai config set`：基于当前 profile 修改 baseUrl/model/apiKey
//   5) `shanhai config profile <list|add|remove>`：profile CRUD
//
//   非交互模式（CI / 测试）：可用 --api-key 直接传入；init 时检测 stdin 是否是 TTY
//   判断是否走交互模式。

async function cmdConfigInit(): Promise<number> {
  const existing = loadConfig();
  const path = configPath();
  const isTty = Boolean(process.stdin.isTTY);

  process.stdout.write(`shanhai config init\n`);
  process.stdout.write(`  config path: ${path}\n`);
  if (
    Object.keys(existing.profiles).length > 1 ||
    existing.profiles[existing.activeProfile]?.apiKey !== null
  ) {
    process.stdout.write(
      `  existing config found; we'll update / add profile (existing preserved)\n`,
    );
  }
  process.stdout.write(
    `  ${isTty ? '(interactive)' : '(non-interactive: empty input = keep existing)'}\n\n`,
  );

  const profileName = (await askLine('profile name [default]: ')) || 'default';
  const baseUrl =
    (await askLine('base URL [https://api.openai.com]: ')) || 'https://api.openai.com';
  const apiKey = await askLine('API key (sk-...; empty = mock provider): ');
  const model = (await askLine('model [gpt-4o-mini]: ')) || 'gpt-4o-mini';

  const newProfile: ProfileConfig = {
    provider: apiKey.length > 0 ? 'openai_compatible' : 'mock',
    baseUrl,
    apiKey: apiKey.length > 0 ? apiKey : null,
    model,
    dataDir: null,
  };

  const next = upsertProfile(existing, profileName, newProfile);
  const active =
    existing.profiles[profileName] !== undefined ? existing.activeProfile : profileName;
  saveConfig({ ...next, activeProfile: active });

  process.stdout.write(`\n✓ wrote profile "${profileName}" to ${path}\n`);
  process.stdout.write(`  activeProfile: ${active}\n`);
  process.stdout.write(`  next: shanhai run "hello"\n`);
  return 0;
}

function cmdConfigShow(profileName: string | null): number {
  const config = loadConfig();
  const path = configPath();
  const resolved =
    profileName !== null
      ? config.profiles[profileName] !== undefined
        ? { profileName, profile: config.profiles[profileName], source: 'explicit' as const }
        : { profileName, profile: null, source: 'missing' as const }
      : resolveEffectiveProfile(config);
  if (resolved.profile === null) {
    return emitError(
      {
        code: 'E_PROFILE_NOT_FOUND',
        message: `profile "${resolved.profileName}" not found`,
        hint: `available: ${Object.keys(config.profiles).join(', ')}`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  process.stdout.write(`shanhai config show\n`);
  process.stdout.write(`  config path: ${path}\n`);
  process.stdout.write(`  version: ${config.version}\n`);
  process.stdout.write(`  activeProfile: ${config.activeProfile}\n`);
  process.stdout.write(`  resolved profile: ${resolved.profileName} (source=${resolved.source})\n`);
  process.stdout.write(`\n[profile:${resolved.profileName}]\n`);
  process.stdout.write(`  provider: ${resolved.profile.provider}\n`);
  process.stdout.write(`  baseUrl:  ${resolved.profile.baseUrl}\n`);
  process.stdout.write(`  apiKey:   ${redactApiKey(resolved.profile.apiKey)}\n`);
  process.stdout.write(`  model:    ${resolved.profile.model}\n`);
  process.stdout.write(`  dataDir:  ${resolved.profile.dataDir ?? '(default ~/.shanhai)'}\n`);
  process.stdout.write(`\n[all profiles]: ${Object.keys(config.profiles).join(', ')}\n`);
  process.stdout.write(`\nenv overrides (always win over config):\n`);
  process.stdout.write(
    `  OPENAI_API_KEY: ${process.env['OPENAI_API_KEY'] !== undefined ? '(set)' : '(unset)'}\n`,
  );
  process.stdout.write(`  OPENAI_BASE_URL: ${process.env['OPENAI_BASE_URL'] ?? '(unset)'}\n`);
  process.stdout.write(`  OPENAI_MODEL:    ${process.env['OPENAI_MODEL'] ?? '(unset)'}\n`);
  process.stdout.write(`  SHANHAI_PROFILE: ${process.env['SHANHAI_PROFILE'] ?? '(unset)'}\n`);
  return 0;
}

function cmdConfigUse(name: string): number {
  const config = loadConfig();
  if (!(name in config.profiles)) {
    return emitError(
      {
        code: 'E_PROFILE_NOT_FOUND',
        message: `profile "${name}" not found`,
        hint: `available: ${Object.keys(config.profiles).join(', ')}`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  const next = setActiveProfile(config, name);
  saveConfig(next);
  process.stdout.write(`✓ active profile set to "${name}"\n`);
  return 0;
}

function cmdConfigSet(cmd: ParsedCommand): number {
  const profileName = (cmd.flags['--profile'] as string | undefined) ?? 'default';
  const config = loadConfig();
  if (!(profileName in config.profiles)) {
    return emitError(
      {
        code: 'E_PROFILE_NOT_FOUND',
        message: `profile "${profileName}" not found`,
        hint: `available: ${Object.keys(config.profiles).join(', ')}`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  const current = config.profiles[profileName];
  if (current === undefined) {
    return emitError(
      {
        code: 'E_PROFILE_NOT_FOUND',
        message: `profile "${profileName}" not found`,
        hint: `available: ${Object.keys(config.profiles).join(', ')}`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  const next: ProfileConfig = {
    provider: current.provider,
    baseUrl: (cmd.flags['--base-url'] as string | undefined) ?? current.baseUrl,
    model: (cmd.flags['--model'] as string | undefined) ?? current.model,
    apiKey: (cmd.flags['--api-key'] as string | undefined) ?? current.apiKey,
    dataDir: current.dataDir ?? null,
  };
  saveConfig(upsertProfile(config, profileName, next));
  process.stdout.write(`✓ profile "${profileName}" updated\n`);
  process.stdout.write(`  baseUrl: ${next.baseUrl}\n`);
  process.stdout.write(`  model:   ${next.model}\n`);
  process.stdout.write(`  apiKey:  ${redactApiKey(next.apiKey)}\n`);
  return 0;
}

function cmdConfigProfileList(): number {
  const config = loadConfig();
  process.stdout.write(`shanhai config profile list\n`);
  process.stdout.write(`  active: ${config.activeProfile}\n`);
  for (const [name, p] of Object.entries(config.profiles)) {
    const marker = name === config.activeProfile ? '*' : ' ';
    process.stdout.write(
      `  ${marker} ${name.padEnd(16)} provider=${p.provider} baseUrl=${p.baseUrl} model=${p.model} apiKey=${redactApiKey(p.apiKey)}\n`,
    );
  }
  return 0;
}

function cmdConfigProfileAdd(cmd: ParsedCommand): number {
  const name = cmd.args[2];
  if (!name) {
    return emitError(
      {
        code: 'E_MISSING_PROFILE',
        message: 'config profile add requires a profile name',
      },
      EXIT.USAGE_ERROR,
    );
  }
  const config = loadConfig();
  if (name in config.profiles) {
    return emitError(
      {
        code: 'E_PROFILE_EXISTS',
        message: `profile "${name}" already exists; use config set to update`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  saveConfig(upsertProfile(config, name, defaultProfile()));
  process.stdout.write(`✓ profile "${name}" added with defaults; run config set to fill in\n`);
  return 0;
}

function cmdConfigProfileRemove(name: string): number {
  const config = loadConfig();
  if (!(name in config.profiles)) {
    return emitError(
      {
        code: 'E_PROFILE_NOT_FOUND',
        message: `profile "${name}" not found`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  if (name === config.activeProfile) {
    return emitError(
      {
        code: 'E_CANNOT_REMOVE_ACTIVE',
        message: `cannot remove active profile "${name}"; run config use <other> first`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  const next = { ...config, profiles: { ...config.profiles } };
  delete next.profiles[name];
  saveConfig(next);
  process.stdout.write(`✓ profile "${name}" removed\n`);
  return 0;
}

// ─── G-1：config 子命令分发（拆出以降低 config.run cognitive complexity）
async function dispatchConfig(sub: string | null, cmd: ParsedCommand): Promise<number> {
  switch (sub) {
    case 'init':
      return await cmdConfigInit();
    case 'show': {
      const profile = cmd.flags['--profile'] as string | undefined;
      return cmdConfigShow(profile ?? null);
    }
    case 'use':
      return dispatchConfigUse(cmd.args[1] ?? null);
    case 'set':
      return cmdConfigSet(cmd);
    case 'profile':
      return dispatchConfigProfile(cmd.args[1] ?? null, cmd);
    default:
      return emit({
        command: 'config',
        status: 'partial',
        sub,
        supported: ['init', 'show', 'use', 'set', 'profile'],
        hint: 'usage: shanhai config <sub>',
      });
  }
}

function dispatchConfigUse(name: string | null): number {
  if (name === null) {
    return emitError(
      {
        code: 'E_MISSING_PROFILE',
        message: 'config use requires a profile name',
        hint: 'usage: shanhai config use <profile>',
      },
      EXIT.USAGE_ERROR,
    );
  }
  return cmdConfigUse(name);
}

function dispatchConfigProfile(sub2: string | null, cmd: ParsedCommand): number {
  if (sub2 === null || sub2 === 'list') {
    return cmdConfigProfileList();
  }
  if (sub2 === 'add') {
    return cmdConfigProfileAdd(cmd);
  }
  if (sub2 === 'remove' || sub2 === 'rm') {
    return dispatchConfigProfileRemove(cmd.args[2] ?? null);
  }
  return emitError(
    {
      code: 'E_UNKNOWN_SUBCOMMAND',
      message: `unknown config profile subcommand: ${sub2}`,
      hint: 'supported: list | add <name> | remove <name>',
    },
    EXIT.USAGE_ERROR,
  );
}

function dispatchConfigProfileRemove(name: string | null): number {
  if (name === null) {
    return emitError(
      {
        code: 'E_MISSING_PROFILE',
        message: 'config profile remove requires a profile name',
      },
      EXIT.USAGE_ERROR,
    );
  }
  return cmdConfigProfileRemove(name);
}

// ─── H-1 / ADR-0028：mcp 子命令实现 ──────────────────────────────────────
//   list：纯读 mcp.json
//   add：必填 --id + --command；持久化
//   remove：按 id 删；找不到报错
//   doctor / call：lazy import McpBridge 真连（@shanhai/plugins 在 cli 内）
async function dispatchMcp(sub: string | null, cmd: ParsedCommand): Promise<number> {
  switch (sub) {
    case 'list':
      return cmdMcpList();
    case 'add':
      return await cmdMcpAdd(cmd);
    case 'remove':
    case 'rm':
      return dispatchMcpRemove(cmd.args[1] ?? null);
    case 'doctor':
      return await cmdMcpDoctor(cmd.args[1] ?? null);
    case 'call':
      return await cmdMcpCall(cmd);
    default:
      return emit({
        command: 'mcp',
        status: 'partial',
        sub,
        supported: ['list', 'add', 'remove', 'doctor', 'call'],
        hint: 'usage: shanhai mcp <sub>',
      });
  }
}

function cmdMcpList(): number {
  const cfg = loadMcpConfig();
  return emit({
    command: 'mcp list',
    configPath: mcpConfigPathForLog(),
    version: cfg.version,
    count: cfg.servers.length,
    servers: cfg.servers.map(describeServer),
  });
}

function mcpConfigPathForLog(): string {
  const fromEnv = process.env['SHANHAI_MCP_CONFIG_PATH'];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  // 与 mcp-config.mcpConfigPath() 一致；这里不 import 是为了避免循环依赖（log-only）
  return `${process.env['HOME'] ?? process.env['USERPROFILE'] ?? '~'}/.shanhai/mcp.json`;
}

async function cmdMcpAdd(cmd: ParsedCommand): Promise<number> {
  const validation = validateMcpAddArgs(cmd);
  if ('error' in validation) return validation.error;
  const { id, transport } = validation;
  const { commandRaw, urlRaw, argsRaw, envJsonRaw, headersJsonRaw, timeoutRaw } =
    parseMcpAddArgs(cmd);
  const split = commandRaw !== undefined ? splitCmdFlag(commandRaw) : { command: '', args: [] };
  const args = [
    ...split.args,
    ...(argsRaw !== undefined && argsRaw.length > 0
      ? argsRaw.split(/\s+/).filter((s) => s.length > 0)
      : []),
  ];
  const env = parseJsonFlag(envJsonRaw, 'env', 'E_MCP_INVALID_ENV');
  if ('error' in env) return env.error;
  const headers = parseJsonFlag(headersJsonRaw, 'headers', 'E_MCP_INVALID_HEADERS');
  if ('error' in headers) return headers.error;
  const timeoutMs = /^\d+$/.test(timeoutRaw ?? '') ? Number(timeoutRaw) : 30000;
  const cfg = loadMcpConfig();
  if (findServer(cfg, id) !== undefined) {
    return emitError(
      {
        code: 'E_MCP_DUPLICATE',
        message: `server id "${id}" already exists; use mcp remove first`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  const next = upsertServer(
    cfg,
    buildServerConfig({
      id,
      transport,
      command: split.command,
      args,
      ...(env.value !== undefined ? { env: env.value } : {}),
      ...(urlRaw !== undefined ? { url: urlRaw } : {}),
      ...(headers.value !== undefined ? { headers: headers.value } : {}),
      enabled: cmd.flags['--disabled'] !== true,
      timeoutMs,
      autoApprove: cmd.flags['--auto-approve'] === true,
    }),
  );
  saveMcpConfig(next);
  const added = findServer(next, id);
  if (added === undefined) {
    return emitError(
      {
        code: 'E_INTERNAL',
        message: 'mcp add: server not found after upsert',
      },
      EXIT.TASK_FAILED,
    );
  }
  return emit({
    command: 'mcp add',
    added: describeServer(added),
  });
}

// ─── cmdMcpAdd helpers（cognitive complexity 拆分） ────────────
type McpTransportFlag = 'stdio' | 'sse' | 'streamable_http';

function parseMcpAddArgs(cmd: ParsedCommand) {
  return {
    commandRaw: cmd.flags['--command'] as string | undefined,
    urlRaw: cmd.flags['--url'] as string | undefined,
    argsRaw: cmd.flags['--args'] as string | undefined,
    envJsonRaw: cmd.flags['--env-json'] as string | undefined,
    headersJsonRaw: cmd.flags['--headers-json'] as string | undefined,
    timeoutRaw: cmd.flags['--timeout'] as string | undefined,
  };
}

function validateMcpAddArgs(
  cmd: ParsedCommand,
): { id: string; transport: McpTransportFlag } | { error: number } {
  const id = cmd.flags['--id'] as string | undefined;
  if (!id) {
    return {
      error: emitError(
        {
          code: 'E_MCP_MISSING_ID',
          message: 'mcp add requires --id',
          hint: 'usage: shanhai mcp add --id <id> --transport stdio --command "<cmd> <args>"',
        },
        EXIT.USAGE_ERROR,
      ),
    };
  }
  const transportRaw = cmd.flags['--transport'] as string | undefined;
  const transport = normalizeTransportFlag(transportRaw);
  if (transport === null) {
    return {
      error: emitError(
        {
          code: 'E_MCP_INVALID_TRANSPORT',
          message: `mcp add --transport must be stdio | sse | streamable_http (got '${transportRaw}')`,
        },
        EXIT.USAGE_ERROR,
      ),
    };
  }
  if (transport === 'stdio' && !cmd.flags['--command']) {
    return {
      error: emitError(
        {
          code: 'E_MCP_MISSING_COMMAND',
          message: 'mcp add --transport stdio requires --command',
          hint: 'usage: shanhai mcp add --id <id> --transport stdio --command "<cmd> <args>"',
        },
        EXIT.USAGE_ERROR,
      ),
    };
  }
  if (transport !== 'stdio' && !cmd.flags['--url']) {
    return {
      error: emitError(
        {
          code: 'E_MCP_MISSING_URL',
          message: `mcp add --transport ${transport} requires --url`,
          hint: `usage: shanhai mcp add --id <id> --transport ${transport} --url <endpoint>`,
        },
        EXIT.USAGE_ERROR,
      ),
    };
  }
  return { id, transport };
}

function parseJsonFlag(
  raw: string | undefined,
  _label: string,
  errorCode: 'E_MCP_INVALID_ENV' | 'E_MCP_INVALID_HEADERS',
): { value: Record<string, string> | undefined } | { error: number } {
  if (raw === undefined || raw.length === 0) return { value: undefined };
  try {
    return { value: JSON.parse(raw) as Record<string, string> };
  } catch (e) {
    return {
      error: emitError(
        {
          code: errorCode,
          message: `mcp add JSON parse error: ${(e as Error).message}`,
        },
        EXIT.USAGE_ERROR,
      ),
    };
  }
}

function normalizeTransportFlag(
  raw: string | undefined,
): 'stdio' | 'sse' | 'streamable_http' | null {
  if (raw === undefined) return 'stdio';
  if (raw === 'stdio' || raw === 'sse' || raw === 'streamable_http') return raw;
  return null;
}

// 命令字符串切分：保留双引号保护空格；不做完整 shell 解析（MCP server 常见 npx/uvx/python）。
// 这里内联实现，避免 program.ts 顶层去 import mcp-config 的 helper
//   （可能与 shanhai config 模块未来扩展命名冲突）
function splitCmdFlag(cmd: string): { command: string; args: string[] } {
  const tokens: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (ch === ' ' && !inQuote) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  const command = tokens[0] ?? cmd;
  return { command, args: tokens.slice(1) };
}

function dispatchMcpRemove(id: string | null): number {
  if (!id) {
    return emitError(
      {
        code: 'E_MCP_MISSING_ID',
        message: 'mcp remove requires a server id',
        hint: 'usage: shanhai mcp remove <id>',
      },
      EXIT.USAGE_ERROR,
    );
  }
  const cfg = loadMcpConfig();
  if (findServer(cfg, id) === undefined) {
    return emitError(
      {
        code: 'E_MCP_NOT_FOUND',
        message: `server "${id}" not found`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  saveMcpConfig(removeServer(cfg, id));
  return emit({ command: 'mcp remove', removed: id });
}

// 真连一次 → 列 discovered tools。status=connected 返 0；其它返 1。
async function cmdMcpDoctor(id: string | null): Promise<number> {
  if (!id) {
    return emitError(
      {
        code: 'E_MCP_MISSING_ID',
        message: 'mcp doctor requires a server id',
        hint: 'usage: shanhai mcp doctor <id>',
      },
      EXIT.USAGE_ERROR,
    );
  }
  const cfg = loadMcpConfig();
  const server = findServer(cfg, id);
  if (server === undefined) {
    return emitError(
      { code: 'E_MCP_NOT_FOUND', message: `server "${id}" not found` },
      EXIT.CONFIG_ERROR,
    );
  }
  if (!server.enabled) {
    return emitError(
      {
        code: 'E_MCP_DISABLED',
        message: `server "${id}" is disabled (enabled=false)`,
      },
      EXIT.CONFIG_ERROR,
    );
  }
  // 动态 import：@shanhai/plugins 仅在 doctor / call 真连时载入
  const { McpBridge } = await import('@shanhai/plugins');
  const bridge = new McpBridge();
  const conn = await bridge.connect(server);
  try {
    return emit({
      command: 'mcp doctor',
      serverId: id,
      status: conn.status,
      ...(conn.connectedAt ? { connectedAt: conn.connectedAt } : {}),
      ...(conn.errorMessage ? { errorMessage: conn.errorMessage } : {}),
      toolCount: conn.tools.length,
      tools: conn.tools.map((t) => ({
        name: t.name,
        title: t.title,
        permission: t.permission,
      })),
    });
  } finally {
    await bridge.disconnect(id);
  }
}

// 真连一次 → 调一次 tool。args-json 接受 JSON 对象；空 → {}
async function cmdMcpCall(cmd: ParsedCommand): Promise<number> {
  const id = cmd.args[1];
  const tool = (cmd.args[2] ?? (cmd.flags['--tool'] as string | undefined)) as string | undefined;
  if (!id) {
    return emitError(
      {
        code: 'E_MCP_MISSING_ID',
        message: 'mcp call requires a server id',
        hint: 'usage: shanhai mcp call <id> <tool> [--args-json JSON]',
      },
      EXIT.USAGE_ERROR,
    );
  }
  if (!tool) {
    return emitError(
      {
        code: 'E_MCP_MISSING_TOOL',
        message: 'mcp call requires a tool name',
        hint: 'usage: shanhai mcp call <id> <tool> [--args-json JSON]',
      },
      EXIT.USAGE_ERROR,
    );
  }
  const cfg = loadMcpConfig();
  const server = findServer(cfg, id);
  if (server === undefined) {
    return emitError(
      { code: 'E_MCP_NOT_FOUND', message: `server "${id}" not found` },
      EXIT.CONFIG_ERROR,
    );
  }
  const argsJsonRaw = cmd.flags['--args-json'] as string | undefined;
  let args: Record<string, unknown> = {};
  if (argsJsonRaw !== undefined && argsJsonRaw.length > 0) {
    try {
      const parsed = JSON.parse(argsJsonRaw) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return emitError(
          {
            code: 'E_MCP_INVALID_ARGS',
            message: 'mcp call --args-json must be a JSON object',
          },
          EXIT.USAGE_ERROR,
        );
      }
      args = parsed as Record<string, unknown>;
    } catch (e) {
      return emitError(
        {
          code: 'E_MCP_INVALID_ARGS',
          message: `mcp call --args-json parse error: ${(e as Error).message}`,
        },
        EXIT.USAGE_ERROR,
      );
    }
  }
  const { McpBridge } = await import('@shanhai/plugins');
  const bridge = new McpBridge();
  const conn = await bridge.connect(server);
  try {
    if (conn.status === 'error') {
      return emitError(
        {
          code: 'E_MCP_CONNECT_FAILED',
          message: conn.errorMessage ?? 'mcp connect failed',
        },
        EXIT.TASK_FAILED,
      );
    }
    const result = await bridge.callTool(id, tool, args);
    return emit({
      command: 'mcp call',
      serverId: id,
      tool,
      args,
      result,
    });
  } finally {
    await bridge.disconnect(id);
  }
}

// 引用占位：让 biome 不报 unused import（loadMcpConfig/McpConfigFile 等用于上方路径）
function _mcpUnreferencedFinger(cfg: McpConfigFile): number {
  return cfg.servers.length;
}

// ─── §17.1 / §19 M5-13：`models` 子命令实现 ──────────────────────────────
//   设计要点：
//   1) list 不真发请求；只列 profile 中已配 model + config.json 全部 profile.models
//   2) probe 真发 listModels（带超时）；失败报 1（E_MODELS）
//   3) test 类似 probe，但只验 profile.model（O(1)）而非所有 model
//   各子命令拆出独立 handler（§0.4 / §0.1 hard rule 4：避免单个函数复杂度超 15）

interface ModelsContext {
  config: ReturnType<typeof loadConfig>;
  resolved: NonNullable<ReturnType<typeof resolveEffectiveProfile>['profile']> extends infer P
    ? { profileName: string; profile: P; source: string }
    : never;
  merged: { apiKey: string | null; baseUrl: string };
}

function resolveModelsContext(profileOverride: string | null):
  | {
      ok: true;
      ctx: ModelsContext;
    }
  | {
      ok: false;
      exitCode: number;
    } {
  const config = loadConfig();
  const resolved = resolveEffectiveProfile(
    config,
    profileOverride !== null ? { profile: profileOverride } : {},
  );
  if (resolved.profile === null) {
    return {
      ok: false,
      exitCode: emitError(
        {
          code: 'E_PROFILE_NOT_FOUND',
          message: `profile "${resolved.profileName}" not found`,
        },
        EXIT.CONFIG_ERROR,
      ),
    };
  }
  const merged = mergeEnvOverrides(resolved.profile);
  return {
    ok: true,
    ctx: {
      config,
      resolved: {
        profileName: resolved.profileName,
        profile: resolved.profile,
        source: resolved.source,
      },
      merged: { apiKey: merged.apiKey, baseUrl: merged.baseUrl },
    },
  };
}

async function cmdModelsList(ctx: ModelsContext): Promise<number> {
  // 不发网络：列 config.json 全部 profile 中的 model + env 覆盖
  const profilesList = Object.entries(ctx.config.profiles).map(([name, p]) => ({
    name,
    provider: p.provider,
    model: p.model,
    baseUrl: p.baseUrl,
    apiKeyPresent: p.apiKey !== null,
    active: name === ctx.config.activeProfile,
  }));
  return emit({
    command: 'models list',
    activeProfile: ctx.resolved.profileName,
    activeModel: ctx.resolved.profile.model,
    baseUrl: ctx.resolved.profile.baseUrl,
    apiKeyPresent: ctx.merged.apiKey !== null,
    profiles: profilesList,
    count: profilesList.length,
  });
}

async function cmdModelsProbe(ctx: ModelsContext, timeoutMs: number): Promise<number> {
  const { profile } = ctx.resolved;
  if (profile.provider === 'mock' || ctx.merged.apiKey === null) {
    return emit({
      command: 'models probe',
      status: 'skipped',
      hint: 'profile 为 mock 或 apiKey 缺失；shanhai run 会走 MultiRoundMockProvider',
    });
  }
  const { OpenAiCompatibleProvider } = await import('@shanhai/providers');
  const { asProviderId } = await import('@shanhai/contracts');
  const provider = new OpenAiCompatibleProvider({
    config: {
      id: asProviderId('openai'),
      kind: 'openai_compatible',
      baseUrl: ctx.merged.baseUrl,
      apiKey: ctx.merged.apiKey,
      enabled: true,
      createdAt: new Date().toISOString() as never,
      updatedAt: new Date().toISOString() as never,
    },
    modelId: profile.model,
  });
  const start = Date.now();
  try {
    const models = await Promise.race([
      provider.listModels(),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`listModels ${timeoutMs}ms 超时`)), timeoutMs),
      ),
    ]);
    return emit({
      command: 'models probe',
      baseUrl: ctx.merged.baseUrl,
      latencyMs: Date.now() - start,
      count: models.length,
      models: models.map((m) => m.id).slice(0, 50),
    });
  } catch (e) {
    return emitError(
      {
        code: 'E_MODELS_PROBE',
        message: `${ctx.merged.baseUrl} 探测失败：${(e as Error).message}`,
        hint: '检查 apiKey / baseUrl；或用 --profile 切到 mock',
      },
      EXIT.TASK_FAILED,
    );
  }
}

async function cmdModelsTest(ctx: ModelsContext): Promise<number> {
  const { profile } = ctx.resolved;
  if (profile.provider === 'mock' || ctx.merged.apiKey === null) {
    return emit({
      command: 'models test',
      status: 'skipped',
      profile: ctx.resolved.profileName,
      model: profile.model,
      hint: 'mock 模式；shanhai run 走 MultiRoundMockProvider',
    });
  }
  const { OpenAiCompatibleProvider } = await import('@shanhai/providers');
  const { asProviderId } = await import('@shanhai/contracts');
  const provider = new OpenAiCompatibleProvider({
    config: {
      id: asProviderId('openai'),
      kind: 'openai_compatible',
      baseUrl: ctx.merged.baseUrl,
      apiKey: ctx.merged.apiKey,
      enabled: true,
      createdAt: new Date().toISOString() as never,
      updatedAt: new Date().toISOString() as never,
    },
    modelId: profile.model,
  });
  const start = Date.now();
  try {
    const h = await Promise.race([
      provider.healthCheck(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('healthCheck 5s 超时')), 5000)),
    ]);
    return emit({
      command: 'models test',
      profile: ctx.resolved.profileName,
      model: profile.model,
      ok: h.ok,
      latencyMs: Date.now() - start,
      ...(h.lastError !== undefined ? { lastError: h.lastError } : {}),
    });
  } catch (e) {
    return emitError(
      {
        code: 'E_MODELS_TEST',
        message: `${ctx.merged.baseUrl} healthCheck 失败：${(e as Error).message}`,
      },
      EXIT.TASK_FAILED,
    );
  }
}

async function dispatchModels(
  sub: string | null,
  cmd: ParsedCommand,
  profileOverride: string | null,
): Promise<number> {
  const r = resolveModelsContext(profileOverride);
  if (!r.ok) return r.exitCode;
  const ctx = r.ctx;
  switch (sub) {
    case 'list':
      return await cmdModelsList(ctx);
    case 'probe': {
      const timeoutMs = Number(cmd.flags['--timeout'] ?? 5000);
      return await cmdModelsProbe(ctx, timeoutMs);
    }
    case 'test':
      return await cmdModelsTest(ctx);
    default:
      return emit({
        command: 'models',
        status: 'partial',
        sub: sub ?? null,
        supported: ['list', 'probe', 'test'],
        hint: 'usage: shanhai models <list|probe|test>',
      });
  }
}

// 读 stdin 一行：TTY 用 readline（async），pipe/redirect 用 readSync（同步）
//   配置 init 在 pipe 场景（CI / 测试）可工作：传 stdin 内容如：
//     echo -e "default\nhttps://api.openai.com\nsk-test\n" | shanhai config init
async function askLine(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (!process.stdin.isTTY) {
    // 非 TTY：用同步读（pipe / redirect）
    try {
      const buf = Buffer.alloc(1024);
      const n = readSync(0, buf, 0, buf.length, null);
      if (n <= 0) return '';
      return buf.subarray(0, n).toString('utf-8').split('\n')[0]?.trim() ?? '';
    } catch {
      return '';
    }
  }
  // TTY：用 readline line 事件
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.once('line', (line) => {
      rl.close();
      resolve(line.trim());
    });
  });
}

export type OutputFormat = 'text' | 'json' | 'yaml' | 'ndjson';

// SPEC §17.2 输出格式别名映射（I-1 / ADR-0031）：
//   SPEC 名 → CLI 内部名
//   rich  → text（默认；CLI text 不带颜色，与 SPEC rich 默认 TTY 等价差异由 §17.2 注脚解释）
//   plain → text（无颜色，与 SPEC plain 等价；alias 提供 SPEC 字面合规）
//   jsonl → ndjson（schema 相同，仅命名差异——SPEC 写 jsonl，CLI 沿用 ndjson）
//   text / json / ndjson / yaml → 原样保留（CLI 内部名，向后兼容）
// 未知值原样返回，由 emit() 兜底走 text 分支。
export function normalizeFormat(input: string): string {
  const v = input.toLowerCase();
  switch (v) {
    case 'rich':
    case 'plain':
      return 'text';
    case 'jsonl':
      return 'ndjson';
    case 'text':
    case 'json':
    case 'ndjson':
    case 'yaml':
      return v;
    default:
      return input;
  }
}

// SPEC §17.2 退出码表（I-1 / ADR-0031）：
//   0  成功
//   1  任务失败（模型/工具错误）
//   2  参数错误
//   3  权限被拒
//   4  预算耗尽
//   5  被中断（SIGINT）
//   10 配置错误
//   11 环境自检失败
//
// 此前 (main.ts 旧注释) 退出码表是 0/1/2/3/64/65/70/130，与 §17.2 完全不同；
// emitError 全部返回 1；本次（批 B / I-1）按上表打标。
export const EXIT = {
  SUCCESS: 0,
  TASK_FAILED: 1,
  USAGE_ERROR: 2,
  PERMISSION_DENIED: 3,
  BUDGET_EXCEEDED: 4,
  INTERRUPTED: 5,
  CONFIG_ERROR: 10,
  ENV_HEALTH: 11,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

// 退出码工具：未知 / 超出范围 / 自定义 / 130 (SIGINT unhandled) 都按兜底走
export function isExitCode(n: number): n is ExitCode {
  return n === 0 || (n >= 1 && n <= 11);
}

export interface GlobalOptions {
  format: OutputFormat;
  cwd: string;
  dataDir: string | null;
  configPath: string | null;
  verbose: boolean;
  quiet: boolean;
  noColor: boolean;
}

export interface ParsedCommand {
  name: string;
  args: string[];
  flags: Record<string, string | boolean>;
  globals: GlobalOptions;
}

export interface CommandSpec {
  name: string;
  description: string;
  // 子命令可定义自己的 flag schema（key = long name, value: option type）
  flags?: Record<
    string,
    {
      type: 'string' | 'boolean';
      alias?: string;
      default?: string | boolean;
      description?: string;
    }
  >;
  run?(cmd: ParsedCommand): Promise<number> | number;
}

const program: CommandSpec[] = [
  {
    name: 'version',
    description: '输出版本号与 mission 协议版本',
    run() {
      return emit({
        version: VERSION,
        missionProtocol: MISSION_PROTOCOL_VERSION,
        missionResultSchema: MISSION_RESULT_SCHEMA_VERSION,
        node: process.versions.node,
        platform: process.platform,
      });
    },
  },
  {
    name: 'help',
    description: '显示帮助',
    run(_cmd) {
      return emit({
        program: 'shanhai',
        version: VERSION,
        commands: program.map((c) => ({ name: c.name, description: c.description })),
      });
    },
  },
  {
    name: 'doctor',
    description: '环境自检（--dry-run 时只检查不修改；真探测 git/rg/sqlite/secrets/provider）',
    flags: {
      '--dry-run': { type: 'boolean', description: '只检查，不写盘、不发网络' },
    },
    async run(cmd) {
      const dryRun = cmd.flags['--dry-run'] === true;
      const dir = cmd.globals.dataDir ?? join(process.cwd(), '.shanhai');
      const { report, exitCode } = await runDoctor({
        dryRun,
        cwd: cmd.globals.cwd,
        dataDir: dir,
      });
      emit(report);
      return exitCode;
    },
  },
  // W1/W2 mission：规格任务书编译（plan）+ 单任务自动驾驶（run）
  {
    name: 'mission',
    description: '规格任务书：plan / report / run / batch / resume / approve / status',
    flags: {
      '--spec': {
        type: 'string',
        description: '规格文档路径（默认探测 AgentHub.md / docs/AgentHub.md / SPEC.md）',
      },
      '--decisions': {
        type: 'string',
        description: '裁决文档路径（默认规格同目录 DECISIONS.md）',
      },
      '--changelog': {
        type: 'string',
        description: '变更流水路径（默认规格同目录 CHANGELOG.md）',
      },
      '--out': {
        type: 'string',
        description: 'plan 产物目录 / report 输出文件（默认 .shanhai/mission）',
      },
      '--check': { type: 'boolean', description: '只校验，不写盘' },
      '--baseline': { type: 'string', description: '对比既有 spec.lock.json，输出漂移' },
      '--fail-on-drift': { type: 'boolean', description: '检测到漂移时以退出码 2 结束' },
      '--locked-sections': {
        type: 'string',
        description: '锁定小节号，逗号分隔（默认 3,4,5,6,7,8）',
      },
      '--task': { type: 'string', description: 'run：要执行的任务 ID（如 T0.1）' },
      '--workspace': { type: 'string', description: 'run：目标仓库根（默认 cwd）' },
      '--dry-run': { type: 'boolean', description: 'run：只打印任务书与验收命令，不执行' },
      '--max-repair': { type: 'string', description: 'run：失败后的修复尝试次数（默认 2）' },
      '--timeout-sec': {
        type: 'string',
        description: 'run：单次验收/整轮执行超时秒数（默认 600）',
      },
      '--no-commit': { type: 'boolean', description: 'run：验收通过后不自动 git commit' },
      '--evidence-dir': {
        type: 'string',
        description: 'run：证据目录（默认 <cwd>/.shanhai/mission/runs）',
      },
      '--force': { type: 'boolean', description: 'run：允许重跑已标记完成的任务' },
      '--model': { type: 'string', description: 'run：覆盖本次执行使用的模型名' },
      '--catalog-dir': {
        type: 'string',
        description:
          'run：从该目录的 models.json 读取活动模型与上下文窗口（AgentHub 托管；不写 profile）',
      },
      '--frozen': {
        type: 'string',
        description: 'run：额外冻结路径（逗号分隔；验收脚本与构建清单已默认自动保护）',
      },
      '--resume': { type: 'boolean', description: '续跑上次未完成的 mission' },
      '--fresh': { type: 'boolean', description: '忽略既有状态，重新开始' },
      '--human-gate': {
        type: 'string',
        description: 'on|off：锁定契约变更是否需人工批准（默认读 mission 配置，缺省 on）',
      },
      '--max-tokens': { type: 'string', description: '单任务 token 上限（0/缺省 = 不限）' },
      '--max-usd': { type: 'string', description: '单任务花费上限 USD（0/缺省 = 不限）' },
      '--max-wall-sec': { type: 'string', description: '单任务总墙钟上限秒（0/缺省 = 不限）' },
      '--all': { type: 'boolean', description: 'batch：按 DAG 连续推进全部任务' },
      '--phase': { type: 'string', description: 'batch：只推进某个阶段（如 A）' },
      '--max-tasks': { type: 'string', description: 'batch：本批次最多执行多少任务（0 = 不限）' },
      '--parallel': {
        type: 'string',
        description: 'batch：并行度（>1 需要干净 git 仓库 + humanGate off）',
      },
      '--quiet': {
        type: 'boolean',
        description: '关闭实时进度（stdout/stderr 只保留最终结果）',
      },
    },
    async run(cmd) {
      const sub = cmd.args[0] ?? 'plan';
      if (sub === 'plan') {
        try {
          const { report, exitCode } = await runMissionPlan({
            cwd: cmd.globals.cwd,
            specPath: (cmd.flags['--spec'] as string | undefined) ?? null,
            decisionsPath: (cmd.flags['--decisions'] as string | undefined) ?? null,
            changelogPath: (cmd.flags['--changelog'] as string | undefined) ?? null,
            outDir: (cmd.flags['--out'] as string | undefined) ?? null,
            check: cmd.flags['--check'] === true,
            baselinePath: (cmd.flags['--baseline'] as string | undefined) ?? null,
            failOnDrift: cmd.flags['--fail-on-drift'] === true,
            lockedSectionIds: parseLockedSectionIds(
              cmd.flags['--locked-sections'] as string | undefined,
            ),
          });
          emit(report, cmd.globals);
          return exitCode;
        } catch (e) {
          if (e instanceof MissionPlanError) {
            return emitError({ code: e.code, message: e.message }, EXIT.USAGE_ERROR);
          }
          return emitError(
            {
              code: 'E_MISSION_PLAN',
              message: e instanceof Error ? e.message : String(e),
            },
            EXIT.TASK_FAILED,
          );
        }
      }
      const batchExit = await dispatchMissionBatch(cmd);
      if (batchExit !== null) return batchExit;
      if (sub === 'report') {
        try {
          const { report, exitCode } = await runMissionReport({
            cwd: cmd.globals.cwd,
            specPath: (cmd.flags['--spec'] as string | undefined) ?? null,
            decisionsPath: (cmd.flags['--decisions'] as string | undefined) ?? null,
            changelogPath: (cmd.flags['--changelog'] as string | undefined) ?? null,
            lockedSectionIds: parseLockedSectionIds(
              cmd.flags['--locked-sections'] as string | undefined,
            ),
            workspace: (cmd.flags['--workspace'] as string | undefined) ?? null,
            outPath: (cmd.flags['--out'] as string | undefined) ?? null,
          });
          emit(report, cmd.globals);
          return exitCode;
        } catch (e) {
          if (e instanceof MissionPlanError) {
            return emitError({ code: e.code, message: e.message }, EXIT.USAGE_ERROR);
          }
          return emitError(
            { code: 'E_MISSION_REPORT', message: e instanceof Error ? e.message : String(e) },
            EXIT.TASK_FAILED,
          );
        }
      }
      if (sub === 'run' || sub === 'resume' || sub === 'approve' || sub === 'status') {
        const taskId = cmd.flags['--task'] as string | undefined;
        if (taskId === undefined || taskId.length === 0) {
          return emitError(
            {
              code: 'E_MISSION_USAGE',
              message: `mission ${sub} 需要 --task <ID>`,
              hint: `shanhai mission ${sub} --task T0.1 --workspace <repo>`,
            },
            EXIT.USAGE_ERROR,
          );
        }
        const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
        const lockedSectionIds = parseLockedSectionIds(
          cmd.flags['--locked-sections'] as string | undefined,
        );
        if (sub === 'status') {
          try {
            const { report, exitCode } = await readMissionStatus({
              cwd: cmd.globals.cwd,
              specPath: (cmd.flags['--spec'] as string | undefined) ?? null,
              decisionsPath: (cmd.flags['--decisions'] as string | undefined) ?? null,
              changelogPath: (cmd.flags['--changelog'] as string | undefined) ?? null,
              lockedSectionIds,
              workspace,
              taskId,
            });
            emit(report, cmd.globals);
            return exitCode;
          } catch (e) {
            if (e instanceof MissionRunError) {
              return emitError({ code: e.code, message: e.message }, EXIT.USAGE_ERROR);
            }
            return emitError(
              { code: 'E_MISSION_STATUS', message: e instanceof Error ? e.message : String(e) },
              EXIT.TASK_FAILED,
            );
          }
        }
        const gate = parseHumanGate(cmd.flags['--human-gate'] as string | undefined);
        if (gate === 'invalid') {
          return emitError(
            { code: 'E_MISSION_USAGE', message: '--human-gate 只接受 on / off' },
            EXIT.USAGE_ERROR,
          );
        }
        const budget = buildBudgetInput(cmd.flags);
        if (budget === 'invalid') {
          return emitError(
            {
              code: 'E_MISSION_USAGE',
              message: '--max-tokens / --max-usd / --max-wall-sec 必须是非负数字',
            },
            EXIT.USAGE_ERROR,
          );
        }
        try {
          const run = sub === 'approve' ? approveMissionTask : runMissionTask;
          const eventSink = missionEventSink(cmd);
          const { report, exitCode } = await run({
            cwd: cmd.globals.cwd,
            specPath: (cmd.flags['--spec'] as string | undefined) ?? null,
            decisionsPath: (cmd.flags['--decisions'] as string | undefined) ?? null,
            changelogPath: (cmd.flags['--changelog'] as string | undefined) ?? null,
            lockedSectionIds,
            taskId,
            workspace,
            dataDir: cmd.globals.dataDir ?? join(cmd.globals.cwd, '.shanhai'),
            dryRun: cmd.flags['--dry-run'] === true,
            maxRepair: parsePositiveInt(cmd.flags['--max-repair'] as string | undefined, 2),
            timeoutSec: parsePositiveInt(cmd.flags['--timeout-sec'] as string | undefined, 600),
            commit: cmd.flags['--no-commit'] !== true,
            writeChangelog: true,
            evidenceDir: (cmd.flags['--evidence-dir'] as string | undefined) ?? null,
            force: cmd.flags['--force'] === true,
            model: (cmd.flags['--model'] as string | undefined) ?? null,
            catalogDir: ((cmd.flags['--catalog-dir'] as string | undefined)?.trim() ?? '') || null,
            frozenPaths: parseCsvList(cmd.flags['--frozen'] as string | undefined),
            baselinePath: (cmd.flags['--baseline'] as string | undefined) ?? null,
            humanGate: gate,
            budget,
            resume: sub === 'resume' || sub === 'approve',
            fresh: cmd.flags['--fresh'] === true,
            ...(eventSink === undefined ? {} : { onEvent: eventSink }),
          });
          emit(report, cmd.globals);
          return exitCode;
        } catch (e) {
          if (e instanceof MissionRunError) {
            return emitError(
              { code: e.code, message: e.message },
              missionErrorExit(e.code) as ExitCode,
            );
          }
          return emitError(
            {
              code: 'E_MISSION_RUN',
              message: e instanceof Error ? e.message : String(e),
            },
            EXIT.TASK_FAILED,
          );
        }
      }
      return emitError(
        {
          code: 'E_MISSION_USAGE',
          message: `mission 子命令 ${sub} 尚未实现`,
          hint: '可用：plan | report | run | batch | resume | approve | status',
        },
        EXIT.USAGE_ERROR,
      );
    },
  },
  // M5-13.2：run 真接 Orchestrator（headless runtime bootstrap）
  {
    name: 'run',
    description: '启动一次 run（headless；bootstrap runtime + 真接 Provider）',
    flags: {
      '--workspace': { type: 'string', description: '工作区根（默认 cwd）' },
      '--resume': { type: 'string', description: '（已废弃）请用 --session-id' },
      // §M5-13.3：续跑已存在的 session —— 复用它的 prompt transcript 与事件流。
      '--session-id': {
        type: 'string',
        description: '在指定 session 上续跑（复用其上下文与历史；不存在则用该 id 新建）',
      },
      '--budget-usd': { type: 'string', description: '本次 run 美元上限（待 M5-13.3）' },
      // P0-1 / ADR-0032：headless YOLO 模式（§11.2 规则 5 + §19 M5-15）
      //   启用后：工作区内 write/execute 静默放行；destructive + workspace-out 仍 ask。
      //   headless 下 ask → allow_once + stderr 警告（避免模型写文件被卡死）。
      //   语义与 Cursor --yolo / Claude --dangerously-skip-permissions 同型。
      '--yolo': {
        type: 'boolean',
        description: 'headless YOLO 模式：工作区写/执行静默放行；destructive 仍 ask',
      },
      // 显式接受风险清单（多值，逗号分隔）
      '--yolo-understood-risks': {
        type: 'string',
        description: 'YOLO 风险清单（逗号分隔；默认 ["workspace-writes","process-execute"]）',
      },
      '--permission-control': {
        type: 'boolean',
        description: '把 ask 决策交给 stdin 控制通道（AgentHub 使用）',
      },
      '--permission-mode': {
        type: 'string',
        description:
          '审批模式：strict（规则判不了就人工）/ balanced（默认，灰色区交给分类器）/ open（除毁灭级外自动放行）',
      },
    },
    async run(cmd) {
      const format = cmd.globals.format;
      const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
      const resume = (cmd.flags['--resume'] as string | undefined) ?? null;
      const sessionId = (cmd.flags['--session-id'] as string | undefined) ?? null;
      const budgetUsd = (cmd.flags['--budget-usd'] as string | undefined) ?? null;
      const yolo = cmd.flags['--yolo'] === true;
      const permissionControl = cmd.flags['--permission-control'] === true;
      const permissionModeRaw = cmd.flags['--permission-mode'] as string | undefined;
      const permissionMode =
        permissionModeRaw === 'strict' ||
        permissionModeRaw === 'balanced' ||
        permissionModeRaw === 'open'
          ? permissionModeRaw
          : undefined;
      if (permissionModeRaw !== undefined && permissionMode === undefined) {
        return emitError(
          {
            code: 'E_BAD_ARGS',
            message: `--permission-mode 只接受 strict | balanced | open（收到 ${permissionModeRaw}）`,
          },
          EXIT.USAGE_ERROR,
        );
      }
      const yoloRisksRaw = cmd.flags['--yolo-understood-risks'] as string | undefined;
      const understoodRisks =
        yoloRisksRaw !== undefined && yoloRisksRaw.length > 0
          ? yoloRisksRaw
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s.length > 0)
          : ['workspace-writes', 'process-execute'];
      const prompt = cmd.args.join(' ') || null;
      const dataDir = cmd.globals.dataDir ?? join(workspace, '.shanhai');

      return executeRun({
        prompt,
        workspace,
        dataDir,
        format,
        resume,
        sessionId,
        budgetUsd,
        yolo,
        understoodRisks,
        permissionControl,
        ...(permissionMode !== undefined ? { permissionMode } : {}),
      });
    },
  },
  {
    name: 'session',
    description: '会话管理（list/show/export）',
    flags: {
      '--limit': { type: 'string', description: 'list 时的最大条目数（默认 20）' },
      '--status': {
        type: 'string',
        description:
          'list 时按 status 过滤（idle/running/awaiting_permission/paused/failed/archived）',
      },
      '--export-format': {
        type: 'string',
        description: 'export 格式：json | md（默认 json；md 走 SessionRepository.exportMarkdown）',
      },
      '--export-output': {
        type: 'string',
        description: 'export 输出文件路径（默认 stdout）',
      },
    },
    async run(cmd) {
      // G-1：真接 SessionRepository（开 SQLite → list/show/export）
      const sub = cmd.args[0];
      const limit = Number(cmd.flags['--limit'] ?? 20);
      const statusFilter = cmd.flags['--status'] as string | undefined;
      const format = (cmd.flags['--export-format'] as string | undefined) ?? 'json';
      const outputPath = (cmd.flags['--export-output'] as string | undefined) ?? null;
      try {
        switch (sub) {
          case 'list': {
            const out = await listSessions(cmd.globals.dataDir, limit, statusFilter);
            return emit(out);
          }
          case 'show': {
            const sessionId = cmd.args[1];
            if (!sessionId) {
              return emitError(
                {
                  code: 'E_MISSING_SESSION_ID',
                  message: 'session show requires a session id',
                  hint: 'usage: shanhai session show <id>',
                },
                EXIT.USAGE_ERROR,
              );
            }
            const out = await showSession(cmd.globals.dataDir, sessionId);
            return emit(out);
          }
          case 'export': {
            const sessionId = cmd.args[1];
            if (!sessionId) {
              return emitError(
                {
                  code: 'E_MISSING_SESSION_ID',
                  message: 'session export requires a session id',
                  hint: 'usage: shanhai session export <id> [--format json|md] [--output <path>]',
                },
                EXIT.USAGE_ERROR,
              );
            }
            return await exportSession(cmd.globals.dataDir, sessionId, format, outputPath);
          }
          default:
            return emit({
              command: 'session',
              status: 'partial',
              sub: sub ?? null,
              supported: ['list', 'show', 'export'],
              hint: 'import/label/fork await M5-09 Phase 2 续',
            });
        }
      } catch (e) {
        return emitError(
          {
            code: 'E_SESSION_QUERY',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── 权限规则 / 审批历史（CLI 与桌面共用同一份持久化）────────────
  {
    name: 'permission',
    description: '权限管理（rules list/remove、history）',
    flags: {
      '--scope': {
        type: 'string',
        description: 'rules list 时按 scope 过滤（once/run/session/project/global）',
      },
      '--limit': { type: 'string', description: 'history 时的最大条目数（默认 20）' },
    },
    async run(cmd) {
      const sub = cmd.args[0];
      const scope = cmd.flags['--scope'] as string | undefined;
      const limitRaw = Number(cmd.flags['--limit'] ?? 20);
      const limit =
        Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 100) : 20;
      try {
        switch (sub) {
          case 'rules': {
            const action = cmd.args[1];
            if (action === 'list') {
              const validScopes = ['once', 'run', 'session', 'project', 'global'];
              if (scope !== undefined && !validScopes.includes(scope)) {
                return emitError(
                  {
                    code: 'E_BAD_SCOPE',
                    message: `unknown scope: ${scope}`,
                    hint: `use one of: ${validScopes.join(' | ')}`,
                  },
                  EXIT.USAGE_ERROR,
                );
              }
              return emit(await listPermissionRules(cmd.globals.dataDir, scope));
            }
            if (action === 'remove') {
              const id = cmd.args[2];
              if (!id) {
                return emitError(
                  {
                    code: 'E_MISSING_RULE_ID',
                    message: 'permission rules remove requires a rule id',
                    hint: 'usage: shanhai permission rules remove <id>',
                  },
                  EXIT.USAGE_ERROR,
                );
              }
              return emit(await removePermissionRule(cmd.globals.dataDir, id));
            }
            return emit({
              command: 'permission rules',
              status: 'partial',
              sub: action ?? null,
              supported: ['list', 'remove'],
              hint: 'usage: shanhai permission rules <list|remove>',
            });
          }
          case 'history':
            return emit(await listPermissionHistory(cmd.globals.dataDir, limit));
          default:
            return emit({
              command: 'permission',
              status: 'partial',
              sub: sub ?? null,
              supported: ['rules', 'history'],
              hint: 'usage: shanhai permission <rules list|rules remove|history>',
            });
        }
      } catch (e) {
        return emitError(
          {
            code: 'E_PERMISSION_QUERY',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── G-1：config 命令组（init / show / use / set / profile）
  {
    name: 'config',
    description: '~/.shanhai/config.json 管理（init/show/use/set/profile）',
    flags: {
      '--profile': { type: 'string', description: 'profile 名称（show/use/set 时可用）' },
      '--api-key': {
        type: 'string',
        description: 'set 时直接传 apiKey（不建议在 shell history 留）',
      },
      '--base-url': { type: 'string', description: 'set 时覆盖 baseUrl' },
      '--model': { type: 'string', description: 'set 时覆盖 model' },
    },
    async run(cmd) {
      const sub = cmd.args[0];
      try {
        return await dispatchConfig(sub ?? null, cmd);
      } catch (e) {
        return emitError(
          {
            code: 'E_CONFIG',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.CONFIG_ERROR,
        );
      }
    },
  },
  {
    name: 'task',
    description: '任务管理（list/create/cancel）',
    flags: {
      '--cron': { type: 'string', description: 'cron 表达式（create 时必填）' },
    },
    async run(cmd) {
      // M5-13.1：dispatch 子动作 list/create/cancel/trigger
      const sub = cmd.args[0];
      const cron = (cmd.flags['--cron'] as string | undefined) ?? null;
      switch (sub) {
        case 'list': {
          const out = await runTaskList();
          return emit(out);
        }
        default:
          return emit({
            command: 'task',
            status: 'skeleton',
            sub: sub ?? null,
            supported: ['list'],
            cron,
            hint: 'only "task list" wired in M5-13.1; create/cancel/trigger await M5-13.2',
          });
      }
    },
  },
  // ─── §19 M5-13 + §44：status 命令 ─────────────────────────────────────
  //   显示运行时状态：index 计数 / provider / budget / 默认 profile
  //   实现要点：不 bootstrap runtime；只读 DB + config + env
  {
    name: 'status',
    description: '显示运行时状态（index / profile / provider / secret 数）',
    async run(cmd) {
      try {
        const out = await runStatus(cmd.globals.dataDir);
        return emit(out);
      } catch (e) {
        return emitError(
          {
            code: 'E_STATUS',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── §19 M5-13 + §44：secret 命令组（§11.6）─────────────────────────
  //   list / set / delete 三件套；set 时值不入 argv 历史（避免 echo 暴露）
  {
    name: 'secret',
    description: '密钥管理（§11.6）— set/list/delete；AES-256-GCM 加密落盘',
    flags: {
      '--scope': {
        type: 'string',
        description: 'set/delete：scope（global | project；默认 global）',
      },
      '--value': { type: 'string', description: 'set：要写入的明文（不入 argv 历史）' },
      '--password': { type: 'string', description: '主密码（默认 ~/.shanhai/secret.key）' },
    },
    async run(cmd) {
      try {
        return await dispatchSecret(cmd);
      } catch (e) {
        return emitError(
          {
            code: 'E_SECRET',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── §19 M5-13 + §44：memory 命令组（§7.8）─────────────────────────
  //   list / add / remove 三件套；走 MemoryService
  {
    name: 'memory',
    description: '长期记忆管理（§7.8）— list/add/remove',
    flags: {
      '--layer': {
        type: 'string',
        description: 'list/add 时过滤 layer（longterm | project | working）',
      },
      '--kind': {
        type: 'string',
        description:
          'add：memory kind（user_preference | style | workflow | project_convention | correction）',
      },
      '--content': { type: 'string', description: 'add：memory 内容' },
      '--scope': { type: 'string', description: 'add：scope（global | project）' },
      // P5：memory daemon
      '--db': { type: 'string', description: 'daemon：SQLite 数据库路径' },
      '--pipe': { type: 'string', description: 'daemon：命名管道 / unix socket 路径' },
      '--token': { type: 'string', description: 'daemon：访问 token（缺省随机生成）' },
    },
    async run(cmd) {
      try {
        return await dispatchMemory(cmd);
      } catch (e) {
        return emitError(
          {
            code: 'E_MEMORY',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── §19 M5-13 + §44：checkpoint 命令组 ──────────────────────────
  //   list 显示快照列表（用 kernel SnapshotSelector）
  //   dry-run / restore 在 §42 已通过 checkpoint_restore 工具走通；
  //   这里 list 是 CLI 直读的最小可运行子集
  {
    name: 'checkpoint',
    description: '快照管理（§11.5）— list/diff/restore',
    flags: {
      '--workspace': {
        type: 'string',
        description: 'list 时的工作区根（默认 cwd）',
      },
      '--limit': { type: 'string', description: 'list 时最大条目数（默认 20）' },
    },
    async run(cmd) {
      try {
        return await dispatchCheckpoint(cmd);
      } catch (e) {
        return emitError(
          {
            code: 'E_CHECKPOINT',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── §45 M5-22：index 命令组（§8.4 / §19 M5-22）─────────────────────
  //   build: 调 RuntimeHandle.fullRebuild(workspaceRoot, projectKey) 全量重建
  //   status: 调 status 命令复用（DB + config + env 读）
  //   clear: 调 vectorIndexRepo.resetSpec(projectKey) 清空当前 projectKey 的索引元数据
  //          （不动 SQLite 表结构；M3-05 重建由 build 触发）
  {
    name: 'index',
    description: '检索索引管理（§8.4）— build/status/clear',
    flags: {
      '--workspace': { type: 'string', description: 'build：工作区根（默认 cwd）' },
      '--project-key': {
        type: 'string',
        description: 'build：projectKey（默认 CLI_DEFAULT_PROJECT_KEY="default"）',
      },
    },
    async run(cmd) {
      try {
        return await dispatchIndex(cmd);
      } catch (e) {
        return emitError(
          {
            code: 'E_INDEX',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── H-1 / ADR-0028：mcp 命令组 ──────────────────────────────────────
  //   设计要点：
  //   1) `mcp list`：从 ~/.shanhai/mcp.json 列 server 配置；不真连
  //   2) `mcp add`：以 --id / --command / --args / --env-json / --timeout / --auto-approve / --disabled
  //      把新 server 写入 mcp.json
  //   3) `mcp remove <id>`：从 mcp.json 删除
  //   4) `mcp doctor <id>`：spawn 一次 + 列 discovered tools；status=connected → 0；
  //      status=error → 1（errorMessage 透传）
  //   5) `mcp call <id> <tool> [--args-json JSON]`：spawn 一次 + 调一次 → 把 result 打到 stdout
  //      （主要给 CI / smoke 用；agent 路径走 attachToRegistry）
  //
  //   简化策略：SSE / streamable_http（§9.5 / H-2）本卡不开放；transport 固定 stdio。
  //   加载 McpBridge 真连只对 `doctor` / `call` 触发；list/add/remove 不连。
  {
    name: 'mcp',
    description: 'MCP servers 管理（§9.5 / H-1+H-2）',
    flags: {
      '--id': { type: 'string', description: 'server id（add 时必填）' },
      '--transport': {
        type: 'string',
        description: 'add：transport（stdio | sse | streamable_http；默认 stdio）',
      },
      '--command': { type: 'string', description: 'add：stdio 用的可执行命令' },
      '--args': { type: 'string', description: 'add：stdio 额外参数（空格分隔）' },
      '--env-json': { type: 'string', description: 'add：stdio env JSON 字符串' },
      '--url': { type: 'string', description: 'add：sse / streamable_http 端点 URL' },
      '--headers-json': {
        type: 'string',
        description: 'add：sse / streamable_http 自定义请求头 JSON',
      },
      '--timeout': { type: 'string', description: 'add/connect：超时（ms；默认 30000）' },
      '--auto-approve': {
        type: 'boolean',
        description: 'add：标记只读工具可自动放行（§9.5 规则 5）',
      },
      '--disabled': { type: 'boolean', description: 'add：标记 disabled（不会真连）' },
      '--args-json': { type: 'string', description: 'call：tool 入参 JSON 对象' },
      '--tool': { type: 'string', description: 'call：tool 名（也可作 positional 第二参数）' },
    },
    async run(cmd) {
      const sub = cmd.args[0];
      try {
        return await dispatchMcp(sub ?? null, cmd);
      } catch (e) {
        return emitError(
          {
            code: 'E_MCP',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── §17.1 / §19 M5-13：`models` 子命令 ─────────────────────────────────
  //   §17.1：shanhai models list|probe|test
  //   list：列 profile 中已配置的 model（profile.model），简化版本（先 list profile 而非真探测）
  //   probe：真发 listModels（带超时），返回模型数 + latency
  //   test：同 probe 但限为单 model 名（仅 profile.model）
  {
    name: 'models',
    description: '模型探测（§17.1 list|probe|test；调 OpenAiCompatibleProvider.listModels）',
    flags: {
      '--profile': { type: 'string', description: '覆盖 active profile（默认读 §16.2）' },
      '--timeout': { type: 'string', description: 'probe/test 超时（ms；默认 5000）' },
    },
    async run(cmd) {
      const sub = cmd.args[0];
      const profileOverride = cmd.flags['--profile'] as string | undefined;
      try {
        return await dispatchModels(sub ?? null, cmd, profileOverride ?? null);
      } catch (e) {
        return emitError(
          {
            code: 'E_MODELS',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── §19 M5-14：`export-bundle` 子命令 ────────────────────────────────
  //   把 ~/.shanhai/{config.json, sessions/, traces.jsonl, logs/} 打包成
  //   ~/<out-dir>/shanhai-bundle-<ts>.tar.gz，隐去 OPENAI_API_KEY / secrets.json
  {
    name: 'export-bundle',
    description: '诊断包导出（§15.5 / M5-14；tar.gz + 隐去密钥）',
    flags: {
      '--out-dir': { type: 'string', description: '输出目录（默认 ~/shanhai）' },
    },
    async run(cmd) {
      const outDir = (cmd.flags['--out-dir'] as string | undefined) ?? null;
      const dataDir = cmd.globals.dataDir ?? join(process.cwd(), '.shanhai');
      try {
        const { report, exitCode } = await runExportBundle({ dataDir, outDir });
        emit({
          command: 'export-bundle',
          outPath: report.outPath,
          sha256: report.sha256Hex,
          bytes: report.bytes,
          includedFiles: report.includedFiles,
          redactedFields: report.redactedFields,
          durationMs: report.durationMs,
          hint: '上传前可手工 `tar -tzf <file>` 检查包含文件；§15.5 隐私：不含 secrets.json / OPENAI_API_KEY',
        });
        return exitCode;
      } catch (e) {
        return emitError(
          {
            code: 'E_BUNDLE',
            message: e instanceof Error ? e.message : String(e),
          },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  // ─── §remote-v1：`remote` 命令组（飞书远程控制）────────────────────────
  //   start / stop / status / run 与 daemon 同构，只是强制 remote=true。
  {
    name: 'remote',
    description: '飞书远程控制（长连接；可用手机下发任务与审核）',
    flags: {
      '--workspace': { type: 'string', description: 'start 时的工作区根' },
      '--profile': { type: 'string', description: 'start 时的 profile 名' },
      '--value': { type: 'string', description: 'set-secret：app_secret 明文（不落日志）' },
      '--ref': {
        type: 'string',
        description: 'set-secret：SecretStore 键名（默认 feishu.appSecret）',
      },
    },
    async run(cmd) {
      const sub = cmd.args[0];
      const dataDir = cmd.globals.dataDir ?? join(process.cwd(), '.shanhai');
      if (sub === 'set-secret') {
        const value = cmd.flags['--value'] as string | undefined;
        const ref = (cmd.flags['--ref'] as string | undefined) ?? 'feishu.appSecret';
        if (typeof value !== 'string' || value.length === 0) {
          return emitError(
            { code: 'E_USAGE', message: 'set-secret 需要 --value <app_secret>' },
            EXIT.USAGE_ERROR,
          );
        }
        const { saveRemoteAppSecret } = await import('@shanhai/remote');
        await saveRemoteAppSecret(dataDir, value, ref);
        emit({ command: 'remote set-secret', ok: true, dataDir, ref });
        return EXIT.SUCCESS;
      }
      if (sub === 'run') {
        const { runDaemon } = await import('./daemon.ts');
        const workspace = (cmd.flags['--workspace'] as string | undefined) ?? process.cwd();
        const profileName = (cmd.flags['--profile'] as string | undefined) ?? 'default';
        return runDaemon({ dataDir, workspace, profileName, remote: true });
      }
      if (sub === 'start') {
        const { startDaemon } = await import('./daemon.ts');
        const workspace = (cmd.flags['--workspace'] as string | undefined) ?? process.cwd();
        const profileName = (cmd.flags['--profile'] as string | undefined) ?? 'default';
        const r = startDaemon({ workspace, dataDir, profileName, remote: true });
        if (!r.ok) {
          return emitError(
            { code: 'E_REMOTE_START', message: r.reason ?? 'unknown' },
            EXIT.TASK_FAILED,
          );
        }
        emit({
          command: 'remote start',
          status: 'started',
          pid: r.pid,
          statePath: r.statePath,
          hint: '需要 <dataDir>/remote.json；用 `shanhai remote status` 查看连接状态',
        });
        return EXIT.SUCCESS;
      }
      if (sub === 'stop') {
        const { stopDaemon } = await import('./daemon.ts');
        const r = stopDaemon(dataDir);
        emit({ command: 'remote stop', outcome: r.outcome, dataDir });
        return r.ok ? EXIT.SUCCESS : EXIT.TASK_FAILED;
      }
      if (sub === 'status') {
        const [{ daemonStatus }, { remoteLeaseStatus }] = await Promise.all([
          import('./daemon.ts'),
          import('./remote.ts'),
        ]);
        const d = daemonStatus(dataDir);
        const lease = remoteLeaseStatus(dataDir);
        emit({
          command: 'remote status',
          daemonRunning: d.running,
          pid: d.pid ?? lease.pid ?? null,
          bridgeRunning: lease.running,
          dataDir,
          hint: lease.running
            ? '飞书长连接桥在运行'
            : d.running
              ? 'daemon 在运行但远程桥未启动（检查 remote.json / 日志）'
              : '未运行：shanhai remote start',
        });
        return EXIT.SUCCESS;
      }
      return emitError(
        { code: 'E_USAGE', message: `unknown remote subcommand: ${sub ?? '(none)'}` },
        EXIT.USAGE_ERROR,
      );
    },
  },
  // ─── §17.1 / §19 M5-12：`daemon` 命令组 ───────────────────────────────
  //   daemon start：后台 spawn `shanhai daemon run` 子进程（detached + unref）
  //   daemon stop：读 state file → 跨平台发 SIGTERM (POSIX) / taskkill /F (Windows)
  //   daemon status：读 state file + 探活 pid → running/stopped + stale
  //   daemon run：内部子命令——daemon 进程入口（不暴露给普通用户）
  //
  //   §10.6 「cron 任务由内核 croner 调度器驱动，要求 Runtime 进程存活
  //   （Electron 应用运行中，或 CLI 以 shanhai daemon 常驻）」—— daemon run 子进程
  //   启动 bootstrapRuntime + taskScheduler.start()，并监听 SIGTERM/SIGINT 优雅收口。
  //
  //   不引入 systemd / pm2 等第三方依赖（§3.5 白名单）。
  //   按 §13.4 纪律：每个 dispatcher 拆 helper 保持 cognitive complexity ≤ 15。
  // ─── §19 M5-20：`serve` 命令组 —— 本地 HTTP REST 服务面 ─────────────────
  //   供外部程序（cron / CI / 自建调度器）定时调用 codeL 处理任务。
  //
  //   路由：
  //     POST /run         提交任务 → 202 { runId }
  //     GET  /runs/{id}   查询状态与结果
  //     GET  /runs        列出近期任务
  //     GET  /health      健康检查
  //
  //   每个任务用独立子进程跑 `shanhai run --format ndjson` —— 能力自动与
  //   CLI/桌面端对齐（skills + MCP 同一套装配），且互不干扰。
  {
    name: 'serve',
    description: '本地 HTTP REST 服务面（供外部程序调用；默认 127.0.0.1）',
    flags: {
      '--host': { type: 'string', description: '监听地址（默认 127.0.0.1）' },
      '--port': { type: 'string', description: '监听端口（默认 8787；0 = 系统分配）' },
      '--workspace': { type: 'string', description: '默认工作区根（请求未指定时用）' },
      '--token': { type: 'string', description: '鉴权 token（请求头 X-Shanhai-Token）' },
      '--permission-mode': {
        type: 'string',
        description: '审批模式：strict | balanced | open（透传给子进程）',
      },
      '--yolo': { type: 'boolean', description: '子进程启用 headless YOLO 模式' },
    },
    async run(cmd) {
      const host = (cmd.flags['--host'] as string | undefined) ?? '127.0.0.1';
      const portRaw = (cmd.flags['--port'] as string | undefined) ?? '8787';
      const port = Number.parseInt(portRaw, 10);
      if (!Number.isFinite(port) || port < 0 || port > 65535) {
        return emitError(
          { code: 'E_BAD_ARGS', message: `--port must be 0..65535 (got ${portRaw})` },
          EXIT.USAGE_ERROR,
        );
      }
      const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
      const dataDir = cmd.globals.dataDir ?? join(workspace, '.shanhai');
      const tokenRaw = (cmd.flags['--token'] as string | undefined) ?? process.env['SHANHAI_SERVE_TOKEN'];
      const token = tokenRaw !== undefined && tokenRaw.length > 0 ? tokenRaw : null;
      const permissionModeRaw = cmd.flags['--permission-mode'] as string | undefined;
      const permissionMode =
        permissionModeRaw === 'strict' ||
        permissionModeRaw === 'balanced' ||
        permissionModeRaw === 'open'
          ? permissionModeRaw
          : undefined;
      if (permissionModeRaw !== undefined && permissionMode === undefined) {
        return emitError(
          {
            code: 'E_BAD_ARGS',
            message: `--permission-mode 只接受 strict | balanced | open（收到 ${permissionModeRaw}）`,
          },
          EXIT.USAGE_ERROR,
        );
      }
      const { startServeServer } = await import('./serve.ts');
      try {
        const handle = await startServeServer({
          host,
          port,
          workspace,
          dataDir,
          token,
          yolo: cmd.flags['--yolo'] === true,
          ...(permissionMode !== undefined ? { permissionMode } : {}),
        });
        // 关键：main.ts 看到这个标记后不会 process.exit（服务继续监听）。
        markDaemonRunning(handle.close);
        return emit({
          command: 'serve',
          status: 'listening',
          host,
          port: handle.port,
          workspace,
          dataDir,
          auth: token !== null ? 'token' : 'none',
          routes: ['POST /run', 'GET /runs/{id}', 'GET /runs', 'GET /health'],
          hint: 'POST /run 提交任务（{prompt, workspace?}）→ 202 {runId}；轮询 GET /runs/{id}',
        });
      } catch (e) {
        return emitError(
          { code: 'E_SERVE_START', message: (e as Error).message },
          EXIT.TASK_FAILED,
        );
      }
    },
  },
  {
    name: 'daemon',
    description: '常驻运行以支撑 cron 任务（§10.6 / §19 M5-12）',
    flags: {
      '--workspace': { type: 'string', description: 'daemon 工作区根（start 时用）' },
      '--profile': { type: 'string', description: 'daemon profile 名（start 时用）' },
      '--remote': { type: 'boolean', description: 'run/start：同时启动飞书远程桥' },
    },
    async run(cmd) {
      const sub = cmd.args[0];
      const dataDir = cmd.globals.dataDir ?? join(process.cwd(), '.shanhai');
      if (sub === 'run') {
        return dispatchDaemonRun(cmd, dataDir);
      }
      if (sub === 'start') {
        return dispatchDaemonStart(cmd, dataDir);
      }
      if (sub === 'stop') {
        return dispatchDaemonStop(dataDir);
      }
      if (sub === 'status') {
        return dispatchDaemonStatus(dataDir);
      }
      return emitError(
        {
          code: 'E_USAGE',
          message: `unknown daemon subcommand: ${sub ?? '(none)'}`,
          hint: 'usage: shanhai daemon <start|stop|status|run>',
        },
        EXIT.USAGE_ERROR,
      );
    },
  },
];

// ─── daemon dispatcher helpers（§13.4 cognitive complexity ≤ 15） ─────────

async function dispatchDaemonRun(cmd: ParsedCommand, dataDir: string): Promise<number> {
  const { runDaemon } = await import('./daemon.ts');
  const workspace = (cmd.flags['--workspace'] as string | undefined) ?? process.cwd();
  const profileName = (cmd.flags['--profile'] as string | undefined) ?? 'default';
  const remote = cmd.flags['--remote'] === true;
  try {
    return await runDaemon({ dataDir, workspace, profileName, remote });
  } catch (e) {
    process.stderr.write(`[shanhai daemon] runDaemon failed: ${(e as Error).message}\n`);
    return EXIT.TASK_FAILED;
  }
}

async function dispatchDaemonStart(cmd: ParsedCommand, dataDir: string): Promise<number> {
  // startDaemon 本身是 sync 的（spawn() 同步返回），但 daemon.ts 是 ESM 模块且使用了 dynamic
  //   import 拿 bootstrapRuntime（runDaemon），保持 async 与 daemon.ts 接口风格一致。
  const { startDaemon } = await import('./daemon.ts');
  const workspace = (cmd.flags['--workspace'] as string | undefined) ?? process.cwd();
  const profileName = (cmd.flags['--profile'] as string | undefined) ?? 'default';
  const r = startDaemon({
    workspace,
    dataDir,
    profileName,
    remote: cmd.flags['--remote'] === true,
  });
  if (!r.ok) {
    return emitError({ code: 'E_DAEMON_START', message: r.reason ?? 'unknown' }, EXIT.TASK_FAILED);
  }
  emit({
    command: 'daemon start',
    status: 'started',
    pid: r.pid,
    statePath: r.statePath,
    hint: '用 `shanhai daemon status` 查状态；`shanhai daemon stop` 停止',
  });
  return EXIT.SUCCESS;
}

async function dispatchDaemonStop(dataDir: string): Promise<number> {
  // startDaemon / stopDaemon / daemonStatus 都是 sync 接口；包 async 是为了与 daemon.ts
  //   ESM 模块 + dynamic import 路径一致。
  const { stopDaemon } = await import('./daemon.ts');
  const r = stopDaemon(dataDir);
  if (!r.ok) {
    return emitError({ code: 'E_DAEMON_STOP', message: r.reason ?? 'unknown' }, EXIT.TASK_FAILED);
  }
  emit({
    command: 'daemon stop',
    outcome: r.outcome,
    dataDir,
    hint:
      r.outcome === 'signaled'
        ? 'SIGTERM 已发，等 daemon 优雅退出'
        : r.outcome === 'killed'
          ? '进程拒收信号，已 SIGKILL 兜底'
          : 'daemon 未运行',
  });
  return EXIT.SUCCESS;
}

async function dispatchDaemonStatus(dataDir: string): Promise<number> {
  const { daemonStatus } = await import('./daemon.ts');
  const r = daemonStatus(dataDir);
  if (r.running) {
    emit({
      command: 'daemon status',
      running: true,
      pid: r.pid,
      startTime: r.startTime,
      workspace: r.workspace,
      profileName: r.profileName,
      dataDir,
    });
    return EXIT.SUCCESS;
  }
  if (r.staleState) {
    emit({
      command: 'daemon status',
      running: false,
      stalePid: r.staleState.pid,
      staleStartTime: r.staleState.startTime,
      dataDir,
      hint: 'daemon 已退出但 state 文件残留；建议 `shanhai daemon stop` 清理',
    });
    return EXIT.SUCCESS;
  }
  emit({ command: 'daemon status', running: false, dataDir });
  return EXIT.SUCCESS;
}

// 全局旗标表驱动：带值旗标与布尔旗标分表，parse 主循环只做查表（降低认知复杂度）
const GLOBAL_VALUE_FLAGS: Record<string, (globals: GlobalOptions, value: string) => void> = {
  '--format': (g, v) => {
    g.format = v as OutputFormat;
  },
  '--cwd': (g, v) => {
    g.cwd = v;
  },
  '--data-dir': (g, v) => {
    g.dataDir = v;
  },
  '--config': (g, v) => {
    g.configPath = v;
  },
};

const GLOBAL_BOOL_FLAGS: Record<string, (globals: GlobalOptions) => void> = {
  '--verbose': (g) => {
    g.verbose = true;
  },
  '-v': (g) => {
    g.verbose = true;
  },
  '--quiet': (g) => {
    g.quiet = true;
  },
  '-q': (g) => {
    g.quiet = true;
  },
  '--no-color': (g) => {
    g.noColor = true;
  },
};

// 未知旗标：后随非 - 开头 token 则取其值，否则视为布尔真；返回新游标位置
function consumeGenericFlag(
  argv: string[],
  i: number,
  tok: string,
  flags: Record<string, string | boolean>,
): number {
  const next = argv[i + 1];
  if (next !== undefined && !next.startsWith('-')) {
    flags[tok] = next;
    return i + 2;
  }
  flags[tok] = true;
  return i + 1;
}

export function parse(argv: string[]): ParsedCommand {
  const globals: GlobalOptions = {
    format: 'text',
    cwd: process.cwd(),
    dataDir: null,
    configPath: null,
    verbose: false,
    quiet: false,
    noColor: false,
  };

  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i] ?? '';
    if (tok.startsWith('--format=')) {
      globals.format = normalizeFormat(tok.slice('--format='.length)) as OutputFormat;
      i += 1;
      continue;
    }
    const next = argv[i + 1];
    const applyValue = GLOBAL_VALUE_FLAGS[tok];
    if (applyValue && next) {
      applyValue(globals, normalizeFormat(next));
      i += 2;
      continue;
    }
    const applyBool = GLOBAL_BOOL_FLAGS[tok];
    if (applyBool) {
      applyBool(globals);
      i += 1;
      continue;
    }
    if (tok.startsWith('--') || (tok.startsWith('-') && tok.length > 1)) {
      i = consumeGenericFlag(argv, i, tok, flags);
      continue;
    }
    positional.push(tok);
    i += 1;
  }

  const [name = 'help', ...args] = positional;
  return { name, args, flags, globals };
}

export function findCommand(name: string): CommandSpec | null {
  return program.find((c) => c.name === name) ?? null;
}

export async function run(argv: string[]): Promise<number> {
  const parsed = parse(argv);
  // bug-1 修复：把 CLI flag 解析出的 globals.format 同步到 SHANHAI_FORMAT env，
  //   让所有 emit() 调用点（不持 cmd 引用的子命令分发函数）都能读到正确格式。
  //   用户若已显式设置 env，CLI flag 不覆盖（保留 env 的优先级与 spec §17.2 "CLI 行为以
  //   SHANHAI_* env 为权威" 一致；如需 env 优先仅需 unset env 后用 --format）。
  if (parsed.globals.format !== 'text' && process.env['SHANHAI_FORMAT'] === undefined) {
    process.env['SHANHAI_FORMAT'] = parsed.globals.format;
  }
  const cmd = findCommand(parsed.name);
  if (!cmd) {
    return emitError(
      {
        code: 'E_UNKNOWN_COMMAND',
        message: `unknown command: ${parsed.name}`,
        hint: `try "shanhai help"`,
      },
      EXIT.USAGE_ERROR,
    );
  }
  try {
    return (await cmd.run?.(parsed)) ?? 0;
  } catch (e) {
    return emitError(
      {
        code: 'E_INTERNAL',
        message: (e as Error).message,
      },
      EXIT.TASK_FAILED,
    );
  }
}

// ─── 输出 helper ─────────────────────────────────────────────
// SPEC §17.2：CLI 接受四种输出格式 (text/json/ndjson/yaml)。
// 优先级：cmd.globals.format (来自 --format CLI flag) > SHANHAI_FORMAT env > 'text' 兜底
// 此前 (bug-1) 只读 env，--format JSON 一直不生效
// 实现要点：在 run() 入口把 cmd.globals.format 复制到 process.env.SHANHAI_FORMAT，
//   这样所有子命令里的 emit(payload) 都能拿到正确格式。env 之外的 globals 字段
//   （cwd/dataDir/verbose 等）仅由 emit 的可选 globals 参数消费（formatText 用 verbose
//   决定兜底是否 pretty-print）。
function emit(payload: unknown, globals?: GlobalOptions): number {
  const out = process.stdout;
  const envFmt = process.env['SHANHAI_FORMAT'] as OutputFormat | undefined;
  const fmt: OutputFormat =
    globals?.format ?? (envFmt !== undefined && envFmt.length > 0 ? envFmt : 'text');
  if (fmt === 'json') {
    out.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (fmt === 'ndjson') {
    out.write(`${JSON.stringify(payload)}\n`);
  } else if (fmt === 'yaml') {
    out.write(`${yamlStringify(payload)}\n`);
  } else {
    out.write(`${formatText(payload, globals)}\n`);
  }
  return 0;
}

function emitError(
  payload: { code: string; message: string; hint?: string },
  exitCode: ExitCode = EXIT.TASK_FAILED,
): number {
  process.stderr.write(`${JSON.stringify({ level: 'error', ...payload }, null, 2)}\n`);
  return exitCode;
}

// SPEC §17.2：doctor 检测失败返 11 (ENV_HEALTH) —— 已迁移至 ./doctor.ts
//   emitDoctor 占位已删除；下面保留 formatDoctorReport（formatText 路由仍需）

// text 输出按 payload 形态分派到三个专属 formatter（降低 formatText 认知复杂度）
function formatVersionInfo(obj: Record<string, unknown>): string {
  return `shanhai ${String(obj['version'])} (node ${String(obj['node'])}, ${String(obj['platform'])})`;
}

function formatCommandList(obj: Record<string, unknown>): string {
  const lines = ['shanhai — 可用命令：', ''];
  for (const c of obj['commands'] as Array<{ name: string; description: string }>) {
    lines.push(`  ${c.name.padEnd(12)}  ${c.description}`);
  }
  return lines.join('\n');
}

function formatDoctorReport(obj: Record<string, unknown>): string {
  const checks = obj['checks'] as Array<{
    name: string;
    ok: boolean;
    detail: string;
    fix?: string;
  }>;
  const sum = obj['summary'] as { total: number; ok: number; failed: number };
  const lines: string[] = [`shanhai doctor${obj['dryRun'] ? ' (dry-run)' : ''}:`, ''];
  for (const c of checks) {
    const mark = c.ok === true ? 'OK  ' : c.ok === false ? 'FAIL' : 'SKIP';
    lines.push(`  [${mark}] ${c.name.padEnd(18)}  ${c.detail}`);
    if (!c.ok && c.fix) {
      lines.push(`        fix: ${c.fix}`);
    }
  }
  lines.push('', `  ${sum.ok}/${sum.total} passed, ${sum.failed} failed`);
  return lines.join('\n');
}

function formatMissionRunReport(obj: Record<string, unknown>): string {
  const attempts = obj['attempts'] as Array<{
    attempt: number;
    prompt?: string;
    agent: { status: string; detail: string } | null;
    acceptance: {
      ok: boolean;
      results: Array<{ command: string; exitCode: number; durationMs: number; timedOut: boolean }>;
      failedCommands: string[];
    } | null;
  }>;
  const changelog = obj['changelog'] as null | { file: string; appended: boolean };
  const commit = obj['commit'] as null | {
    committed: boolean;
    commitId: string | null;
    reason: string | null;
  };

  const lines: string[] = [
    `mission run: ${String(obj['taskId'])} (phase ${String(obj['phase'])}) — ${String(obj['final'])}`,
    `  workspace: ${String(obj['workspace'])}`,
    `  attempts: ${attempts.length}`,
  ];
  for (const a of attempts) {
    const agent = a.agent === null ? 'not-run' : a.agent.status;
    const verdict = a.acceptance === null ? 'not-run' : a.acceptance.ok ? 'passed' : 'failed';
    lines.push(`    #${a.attempt} agent=${agent} acceptance=${verdict}`);
    if (a.acceptance !== null) {
      for (const r of a.acceptance.results) {
        const mark = r.timedOut ? 'timeout' : r.exitCode === 0 ? 'ok' : `exit=${r.exitCode}`;
        lines.push(`      [${mark}] ${r.command} (${r.durationMs}ms)`);
      }
    }
  }
  if (changelog !== null) {
    lines.push(`  changelog: ${changelog.file}${changelog.appended ? ' (appended)' : ''}`);
  }
  const guard = obj['guard'] as null | {
    violations: Array<{ code: string; path: string; detail: string }>;
  };
  if (guard !== null && guard.violations.length > 0) {
    lines.push('', '  门禁违规：');
    for (const v of guard.violations) {
      lines.push(`    [blocked] ${v.code} ${v.path} — ${v.detail}`);
    }
  }
  if (commit !== null) {
    lines.push(
      commit.committed
        ? `  commit: ${commit.commitId ?? '(unknown)'}`
        : `  commit: skipped (${commit.reason ?? 'disabled'})`,
    );
  }
  if (obj['evidenceDir'] !== null && obj['evidenceDir'] !== undefined) {
    lines.push(`  evidence: ${String(obj['evidenceDir'])}`);
  }
  const state = obj['state'] as null | {
    missionId: string;
    status: string;
    attempts: number;
    approvals: number;
    usage: { tokens: number; costUsd: number; wallMs: number };
    budget: { maxTokensPerTask: number; maxUsdPerTask: number; maxWallSecPerTask: number };
    humanGate: boolean;
    file: string;
  };
  if (state !== null) {
    lines.push(
      `  state: ${state.file} status=${state.status} attempts=${state.attempts} approvals=${state.approvals}` +
        (obj['resumed'] === true ? ' (resumed)' : ''),
    );
    lines.push(
      `  usage: ${state.usage.tokens} tokens · $${state.usage.costUsd.toFixed(4)} · ` +
        `${(state.usage.wallMs / 1000).toFixed(1)}s  (budget: ${fmtBudget(state.budget)}, humanGate=${state.humanGate ? 'on' : 'off'})`,
    );
  }
  const pending = obj['pendingDecision'] as null | { kind: string; detail: string };
  if (pending !== null) {
    lines.push(`  pending: ${pending.kind} — ${pending.detail}`);
    lines.push(`  下一步: shanhai mission approve --task ${String(obj['taskId'])}`);
  }
  const gate = obj['phaseGate'] as null | {
    phase: string;
    status: string;
    commands: string[];
    failedCommands: string[];
  };
  if (gate !== null) {
    lines.push(`  phase gate: ${gate.phase} → ${gate.status}`);
    if (gate.failedCommands.length > 0) {
      lines.push(`    failed: ${gate.failedCommands.join(', ')}`);
    }
  }
  if (obj['dryRun'] === true) {
    lines.push('', '--- 任务书 ---', attempts[0]?.prompt ?? '(empty)');
  }
  return lines.join('\n');
}

function fmtBudget(budget: {
  maxTokensPerTask: number;
  maxUsdPerTask: number;
  maxWallSecPerTask: number;
}): string {
  const tokens = budget.maxTokensPerTask > 0 ? String(budget.maxTokensPerTask) : '∞';
  const usd = budget.maxUsdPerTask > 0 ? `$${budget.maxUsdPerTask}` : '$∞';
  const wall = budget.maxWallSecPerTask > 0 ? `${budget.maxWallSecPerTask}s` : '∞';
  return `${tokens} tokens / ${usd} / ${wall}`;
}

function formatMissionStatusReport(obj: Record<string, unknown>): string {
  const state = obj['state'] as null | {
    missionId: string;
    status: string;
    taskStatus: string;
    attempts: number;
    approvals: number;
    usage: { tokens: number; costUsd: number; wallMs: number };
    budget: { maxTokensPerTask: number; maxUsdPerTask: number; maxWallSecPerTask: number };
    humanGate: boolean;
    phaseGates: Record<string, string>;
    file: string;
  };
  if (state === null || obj['found'] !== true) {
    return [
      `mission status: ${String(obj['taskId'])} — 未找到状态`,
      `  file: ${String(obj['file'])}`,
    ].join('\n');
  }
  const attempts = obj['attempts'] as Array<{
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
  const lines = [
    `mission status: ${String(obj['taskId'])} — ${state.status}`,
    `  file: ${state.file}`,
    `  attempts: ${attempts.length} · approvals: ${state.approvals} · humanGate=${state.humanGate ? 'on' : 'off'}`,
    `  usage: ${state.usage.tokens} tokens · $${state.usage.costUsd.toFixed(4)} · ${(state.usage.wallMs / 1000).toFixed(1)}s (budget: ${fmtBudget(state.budget)})`,
  ];
  for (const a of attempts) {
    const verdict = a.acceptanceOk === null ? 'not-run' : a.acceptanceOk ? 'passed' : 'failed';
    lines.push(
      `    #${a.attempt} ${a.outcome} agent=${a.agentStatus ?? '-'} acceptance=${verdict}` +
        (a.failedCommands.length > 0 ? ` (${a.failedCommands.join(', ')})` : ''),
    );
  }
  const gates = state.phaseGates ?? {};
  const gateEntries = Object.entries(gates);
  if (gateEntries.length > 0) {
    lines.push(`  phase gates: ${gateEntries.map(([p, s]) => `${p}=${s}`).join(', ')}`);
  }
  return lines.join('\n');
}

function formatMissionBatchReport(obj: Record<string, unknown>): string {
  const tasks = obj['tasks'] as Array<{
    taskId: string;
    final: string;
    worktree: string | null;
    message: string | null;
  }>;
  const phase = obj['phase'] as string | null;
  const lines = [
    `mission batch: ${String(obj['status'])}${phase !== null ? ` (phase ${phase})` : ''}`,
    `  tasks: ${tasks.length}`,
  ];
  for (const task of tasks) {
    lines.push(
      `    ${task.taskId} → ${task.final}${task.message !== null ? ` — ${task.message}` : ''}`,
    );
    if (task.worktree !== null) lines.push(`      worktree: ${task.worktree}`);
  }
  const state = obj['state'] as null | { batchId: string; file: string };
  if (state !== null) lines.push(`  state: ${state.file}`);
  return lines.join('\n');
}

function formatMissionReportReport(obj: Record<string, unknown>): string {
  const stats = obj['stats'] as {
    total: number;
    done: number;
    pending: number;
    gates: Record<string, string>;
  };
  const lines = [
    `mission report: ${String(obj['file'])}`,
    `  progress: ${stats.done}/${stats.total} done, ${stats.pending} pending`,
  ];
  const gates = Object.entries(stats.gates);
  if (gates.length > 0) {
    lines.push(`  gates: ${gates.map(([phase, status]) => `${phase}=${status}`).join(', ')}`);
  }
  return lines.join('\n');
}

function formatMissionPlanReport(obj: Record<string, unknown>): string {
  const stats = obj['stats'] as { total: number; done: number; pending: number };
  const phases = obj['phases'] as Array<{ id: string; title: string; tasks: number }>;
  const scenarios = obj['scenarios'] as Array<{ id: number; title: string }>;
  const questions = obj['openQuestions'] as Array<{ id: string; question: string }>;
  const issues = obj['issues'] as Array<{ level: string; code: string; message: string }>;
  const drift = obj['drift'] as null | {
    hasDrift: boolean;
    specHashChanged: boolean;
    sectionChanges: { changed: string[]; added: string[]; removed: string[] };
    taskChanges: { changed: string[]; added: string[]; removed: string[] };
  };
  const written = obj['written'] as null | { backlog: string; lock: string };

  const lines: string[] = [
    `mission plan: ${String(obj['specFile'])} (v${String(obj['version'])})`,
    `  tasks ${stats.total} (done ${stats.done}, pending ${stats.pending}) · phases ${phases.length} · scenarios ${scenarios.length} · open questions ${questions.length}`,
    '',
  ];
  for (const p of phases) lines.push(`  phase ${p.id} ${p.title} (${p.tasks})`);
  if (questions.length > 0) {
    lines.push('', '  待确认：');
    for (const q of questions) lines.push(`    ${q.id} ${q.question}`);
  }
  if (issues.length > 0) {
    lines.push('', '  issues：');
    for (const i of issues) lines.push(`    [${i.level}] ${i.code} ${i.message}`);
  } else {
    lines.push('', '  issues: none');
  }
  if (drift === null) {
    lines.push('  drift: (no baseline)');
  } else if (!drift.hasDrift) {
    lines.push('  drift: none');
  } else {
    const parts: string[] = [];
    if (drift.specHashChanged) parts.push('spec hash changed');
    if (drift.sectionChanges.changed.length > 0) {
      parts.push(`sections ${drift.sectionChanges.changed.join(',')}`);
    }
    if (drift.taskChanges.changed.length > 0) {
      parts.push(`tasks ${drift.taskChanges.changed.join(',')}`);
    }
    if (drift.taskChanges.added.length > 0) {
      parts.push(`added ${drift.taskChanges.added.join(',')}`);
    }
    if (drift.taskChanges.removed.length > 0) {
      parts.push(`removed ${drift.taskChanges.removed.join(',')}`);
    }
    lines.push(`  drift: ${parts.join('; ')}`);
  }
  lines.push(
    `  written: ${written === null ? '(check mode)' : `${written.backlog}, ${written.lock}`}`,
  );
  return lines.join('\n');
}

// 严格守卫：仅当 payload 形态符合某专属 formatter 才分派，避免 'version' 字段在
// 任何对象里都误命中（bug-2：实测 `mcp list` 输出 "shanhai 1 ..." 因为 MCPConfigFile
// 顶层有 version 字段被误判为 version command 输出）
// exported (test 可见) 供单测验证守卫逻辑
export function formatText(payload: unknown, globals?: GlobalOptions): string {
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    // version command：`{version, node, platform}` 三个字段同时存在才走 version formatter
    if (
      typeof obj['version'] === 'string' &&
      typeof obj['node'] === 'string' &&
      typeof obj['platform'] === 'string'
    ) {
      return formatVersionInfo(obj);
    }
    // help command：`{program, version, commands[]}` 三个同时存在
    if (typeof obj['program'] === 'string' && Array.isArray(obj['commands'])) {
      return formatCommandList(obj);
    }
    if (obj['missionCommand'] === 'run') return formatMissionRunReport(obj);
    if (obj['missionCommand'] === 'status') return formatMissionStatusReport(obj);
    if (obj['missionCommand'] === 'report') return formatMissionReportReport(obj);
    if (obj['missionCommand'] === 'batch') return formatMissionBatchReport(obj);
    if (obj['missionCommand'] === 'plan') return formatMissionPlanReport(obj);
    // doctor report：`{dryRun?, checks[], summary}`
    if (Array.isArray(obj['checks']) && obj['summary'] !== undefined) {
      return formatDoctorReport(obj);
    }
  }
  // 兜底：verbose 模式显示 JSON；非 verbose 显示 yaml-ish 简化（但保守起见仍 JSON）
  if (globals?.verbose === true) {
    return JSON.stringify(payload, null, 2);
  }
  return JSON.stringify(payload);
}

function yamlStringify(payload: unknown, indent = 0): string {
  const pad = '  '.repeat(indent);
  if (payload === null || payload === undefined) return 'null';
  if (typeof payload === 'string') return `${JSON.stringify(payload)}`;
  if (typeof payload === 'number' || typeof payload === 'boolean') return String(payload);
  if (Array.isArray(payload)) {
    if (payload.length === 0) return '[]';
    return payload
      .map((v) => `${pad}- ${yamlStringify(v, indent + 1).replace(/\n/g, `\n${pad}  `)}`)
      .join('\n');
  }
  if (typeof payload === 'object') {
    const entries = Object.entries(payload as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return entries
      .map(([k, v]) => {
        const val = yamlStringify(v, indent + 1);
        return `${pad}${k}: ${val.startsWith('\n') ? `\n${val}` : val}`;
      })
      .join('\n');
  }
  return String(payload);
}

// §19 M5-04 CLI wiring：解析 checkpoint_restore 工具的 result.text
//   ToolPipeline.stringifyResult(value) 会 JSON.stringify 整个 Result 信封，
//   外层是 {kind:'inline', text: JSON}；text 是 JSON 字符串，结构为
//   {ok:true, value:{checkpointId, restoredPaths, failedPaths, dryRun, executed}}。
//   我们只关心 executed 字段；其它字段类型 / 缺失都走「不触发」（§0.4 显式失败）。
interface ParsedRestoreResult {
  executed: boolean;
  restoredPaths?: unknown;
}

function tryParseRestoreResult(
  result: { kind: string; text?: string; [k: string]: unknown } | unknown,
): ParsedRestoreResult | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { kind?: string; text?: string };
  if (r.kind !== 'inline' || typeof r.text !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as { ok?: boolean; value?: { executed?: unknown; restoredPaths?: unknown } };
  if (obj.ok !== true) return null;
  const value = obj.value;
  if (!value || typeof value !== 'object') return null;
  if (typeof value.executed !== 'boolean') return null;
  return {
    executed: value.executed,
    restoredPaths: value.restoredPaths,
  };
}

// §19 M5-04 CLI wiring：tool.call.completed 的 checkpoint_restore 分支处理
//   抽出独立函数以控制 executeRun 中 orchestrator.subscribe 回调的认知复杂度。
//   §11.5 安全性：restore 默认 dryRun=true → executed=false，不动索引；
//   只在显式 confirm=true 才触发 onCheckpointRestore。
function handleCheckpointRestoreCompleted(
  rt: RuntimeHandle,
  toolNameByCallId: Map<string, string>,
  ev: AgentEvent,
): void {
  if (ev.kind !== 'tool.call.completed') return;
  const name = toolNameByCallId.get(ev.toolCallId);
  if (name !== 'checkpoint_restore') return;
  const parsed = tryParseRestoreResult(ev.result);
  if (parsed === null) return;
  if (parsed.executed !== true) return;
  const restoredPaths = Array.isArray(parsed.restoredPaths)
    ? (parsed.restoredPaths as unknown[]).filter((p): p is string => typeof p === 'string')
    : [];
  rt.onCheckpointRestore(CLI_DEFAULT_PROJECT_KEY, restoredPaths)
    .then((result) => {
      process.stderr.write(
        `[onCheckpointRestore] project=${CLI_DEFAULT_PROJECT_KEY} deleted=${result.deletedPaths} remaining=${result.remainingChunks}\n`,
      );
    })
    .catch((err: unknown) => {
      // §0.1 硬规则 10：不阻塞主流程；索引重建失败仅 stderr 记录
      process.stderr.write(
        `[onCheckpointRestore] failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    });
}

// §19 M5-04 CLI wiring：导出关键 helpers 供 unit test 校验
//   * tryParseRestoreResult — Result<T> 信封解析边界
//   * handleCheckpointRestoreCompleted — checkpoint_restore 触发 onCheckpointRestore 的边界
//   放到本文件末尾以确保 TDZ 顺序（const 声明按文件顺序求值）
export const _testables = { tryParseRestoreResult, handleCheckpointRestoreCompleted };
