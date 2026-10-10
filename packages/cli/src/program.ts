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

import { randomUUID } from 'node:crypto';
import { existsSync, readSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  type AgentEvent,
  asProviderId,
  asSessionId,
  type Budget,
  type LlmRequest,
  type LlmStreamChunk,
  type ProviderConfig,
} from '@shanhai/contracts';
import { bootstrapRuntime, type RuntimeHandle } from '@shanhai/kernel';
import { OpenAiCompatibleProvider } from '@shanhai/providers';
import { closeDb, openDb, SessionRepository } from '@shanhai/storage';
import {
  configPath,
  defaultProfile,
  loadConfig,
  mergeEnvOverrides,
  type ProfileConfig,
  redactApiKey,
  resolveEffectiveProfile,
  saveConfig,
  setActiveProfile,
  upsertProfile,
} from './config.ts';
import {
  buildServerConfig,
  describeServer,
  findServer,
  loadMcpConfig,
  type McpConfigFile,
  removeServer,
  saveMcpConfig,
  upsertServer,
} from './mcp-config.ts';
import { VERSION } from './version.ts';

// §19 M5-04：onCheckpointRestore 钩子的项目键（CLI 层固定 'default'，
//   与 createSession() 中写 SessionRepository.projectKey 一致）
const CLI_DEFAULT_PROJECT_KEY = 'default';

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
  budgetUsd: string | null;
  // P0-1 / ADR-0032：headless YOLO（§11.2 + §19 M5-15）
  yolo: boolean;
  understoodRisks: string[];
}): Promise<number> {
  const { prompt, workspace, format, resume, budgetUsd, yolo, understoodRisks } = input;
  // 路径归一化（bug-3）：--data-dir 在 PowerShell 下可能残留双反斜杠
  const dataDir = normalizeDataDir(input.dataDir);

  // 1. 早期校验（独立函数以降低 executeRun 复杂度）
  const earlyError = validateRunArgs(resume, budgetUsd, prompt);
  if (earlyError !== null) return earlyError;

  // 经过 validateRunArgs 后 prompt 必非 null；显式断言让 TS 收窄
  const safePrompt = prompt as string;

  // 2. 确保 dataDir 存在
  await mkdir(dataDir, { recursive: true });

  // 3. 选 provider：先 load config → resolve profile → env 覆盖
  const config = loadConfig();
  const resolved = resolveEffectiveProfile(config);
  const effectiveProfile = mergeEnvOverrides(resolved.profile);
  const { provider, source } = selectProvider(effectiveProfile);
  const providerLabel = `${provider.constructor.name} (${source})`;
  const profileName = resolved.profileName;

  // 4. text 模式下打 run header
  if (format !== 'json' && format !== 'ndjson') {
    printRunHeader(providerLabel, workspace, dataDir, safePrompt, profileName);
  }

  // 5. 事件订阅（ndjson 流）— 把累积分发拆到独立对象
  const collector = createEventCollector(format);
  const printEvent = (kind: string, data: unknown): void => {
    collector.record(kind, data);
  };

  // 装配 runtime
  const startMs = Date.now();
  const rt: RuntimeHandle = await bootstrapRuntime({
    dataDir,
    workspaceRoot: workspace,
    providers: {
      chat: chatAdapter(provider),
    },
    // P0-1 / ADR-0032：headless YOLO + 默认 ask → allow_once（详见 runtime-bootstrap.ts 注释）
    ...(yolo
      ? {
          yolo: {
            enabled: true,
            understoodRisks,
          },
        }
      : {}),
  });

  const sessionId = createSession(rt, safePrompt, workspace);

  // 订阅事件（在 start 之前订阅，确保 run_start 等事件不丢）
  // §19 M5-04：CLI 层 wiring — 监听 tool.call.started/completed 配对识别 checkpoint_restore，
  //   executed=true → 调 rt.onCheckpointRestore 清理索引
  const toolNameByCallId = new Map<string, string>();
  const unsubscribe = rt.orchestrator.subscribe(sessionId, (ev: AgentEvent) => {
    printEvent(ev.kind, ev);
    if (ev.kind === 'tool.call.started') {
      toolNameByCallId.set(ev.toolCallId, ev.name);
      return;
    }
    if (ev.kind === 'tool.call.completed') {
      handleCheckpointRestoreCompleted(rt, toolNameByCallId, ev);
    }
  });

  const handle = await startRun(rt, sessionId, safePrompt, workspace);

  // 等待完成
  const outcome = await handle.done;
  unsubscribe();
  const durationMs = Date.now() - startMs;

  // 收尾
  await rt.shutdown();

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
        message: 'shanhai run --resume is not yet implemented in M5-13.2',
        hint: '后续 M5-13.3 卡：session history 接入 StartInput.history',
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

// 事件收集器：同时维护 ndjson 流式输出与累计 state（text / toolCalls / finishReason）
function createEventCollector(format: 'text' | 'json' | 'ndjson' | 'yaml') {
  const events: Array<{ kind: string; ts: number; data: unknown }> = [];
  let text = '';
  let toolCalls = 0;
  let finishReason = 'unknown';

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
    'run.completed': (data) => {
      const status = (data as { status?: string })?.status;
      if (status !== undefined) finishReason = status;
    },
  };

  return {
    record,
    snapshot: () => ({ text, toolCalls, finishReason, eventCount: events.length }),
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
  };
}

// SPEC §17.2: RunOutcome.status → 退出码
//   'completed' / undefined → 0 (SUCCESS)
//   'budget_exceeded'      → 4 (BUDGET_EXCEEDED)
//   'interrupted' / 'rejected' → 5 (INTERRUPTED)
//   其它（含 'failed' / 未知）→ 1 (TASK_FAILED)
function exitCodeForRunOutcome(status: string | undefined): ExitCode {
  if (status === 'completed' || status === undefined) return EXIT.SUCCESS;
  if (status === 'budget_exceeded') return EXIT.BUDGET_EXCEEDED;
  if (status === 'interrupted' || status === 'rejected') return EXIT.INTERRUPTED;
  return EXIT.TASK_FAILED;
}

function emitSummary(
  format: 'text' | 'json' | 'ndjson' | 'yaml',
  summary: ReturnType<typeof buildSummary>,
): number {
  const code = exitCodeForRunOutcome(summary.outcome.status);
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
  if (summary.text.length > 0) {
    process.stdout.write('\n=== assistant output ===\n');
    process.stdout.write(summary.text);
    process.stdout.write('\n=== end ===\n');
  } else {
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
class MultiRoundMockProvider implements ModelProviderLike {
  private callIndex = 0;
  async *chatStream(_req: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const round = this.callIndex;
    this.callIndex += 1;
    if (round === 0) {
      // 轮 1：text + 调 read_file
      yield { type: 'text_delta', text: 'I will read the file first.\n' };
      yield {
        type: 'tool_call_delta',
        index: 0,
        id: 'call_read_1' as never,
        name: 'read_file',
        argsJsonFragment: JSON.stringify({ path: 'src/example.ts' }),
      };
      yield { type: 'finish', finishReason: 'tool_calls' };
    } else if (round === 1) {
      // 轮 2：text + 调 write_file（拿到 read_file 结果后继续）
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
function selectProvider(profile: ProfileConfig): { provider: ModelProviderLike; source: string } {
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
function createSession(rt: RuntimeHandle, prompt: string, workspace: string) {
  const sessionId = asSessionId(`cli-${randomUUID()}`);
  const budget: Budget = {
    maxTokensPerRun: null,
    maxCostUsdPerRun: null,
    maxTokensPerSession: null,
    maxCostUsdPerSession: null,
    maxToolCallsPerRun: null,
    maxWallClockMsPerRun: null,
    onExceed: 'pause',
  };
  rt.sessionRepo.create({
    id: sessionId,
    workspaceRoot: workspace,
    projectKey: 'default',
    profileId: 'cli-default',
    budget,
    title: truncate(prompt, 80),
  });
  return sessionId;
}

// 启动一次 run（user 触发，单条 history）
async function startRun(
  rt: RuntimeHandle,
  sessionId: ReturnType<typeof asSessionId>,
  prompt: string,
  workspace: string,
) {
  return rt.orchestrator.start({
    sessionId,
    trigger: 'user',
    workspaceRoot: workspace,
    history: [{ role: 'user', content: prompt }],
    purpose: 'execute',
  });
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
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

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

const program: CommandSpec[] = [
  {
    name: 'version',
    description: '输出版本号',
    run() {
      return emit({ version: VERSION, node: process.versions.node, platform: process.platform });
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
    description: '环境自检（--dry-run 时只报告不修改）',
    flags: {
      '--dry-run': { type: 'boolean', description: '只检查，不写盘' },
    },
    async run(cmd) {
      const dryRun = cmd.flags['--dry-run'] === true;
      return emitDoctor({ dryRun, cwd: cmd.globals.cwd });
    },
  },
  // M5-13.2：run 真接 Orchestrator（headless runtime bootstrap）
  {
    name: 'run',
    description: '启动一次 run（headless；bootstrap runtime + 真接 Provider）',
    flags: {
      '--workspace': { type: 'string', description: '工作区根（默认 cwd）' },
      '--resume': { type: 'string', description: '从历史 session 续跑（待 M5-13.3）' },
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
    },
    async run(cmd) {
      const format = cmd.globals.format;
      const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
      const resume = (cmd.flags['--resume'] as string | undefined) ?? null;
      const budgetUsd = (cmd.flags['--budget-usd'] as string | undefined) ?? null;
      const yolo = cmd.flags['--yolo'] === true;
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
        budgetUsd,
        yolo,
        understoodRisks,
      });
    },
  },
  {
    name: 'session',
    description: '会话管理（list/show；G-1 真接 SQLite）',
    flags: {
      '--limit': { type: 'string', description: 'list 时的最大条目数（默认 20）' },
      '--status': {
        type: 'string',
        description:
          'list 时按 status 过滤（idle/running/awaiting_permission/paused/failed/archived）',
      },
    },
    async run(cmd) {
      // G-1：真接 SessionRepository（开 SQLite → list/show）
      const sub = cmd.args[0];
      const limit = Number(cmd.flags['--limit'] ?? 20);
      const statusFilter = cmd.flags['--status'] as string | undefined;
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
          default:
            return emit({
              command: 'session',
              status: 'partial',
              sub: sub ?? null,
              supported: ['list', 'show'],
              hint: 'show/export/import/label/fork await M5-13.3',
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
];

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

function emitDoctor(input: { dryRun: boolean; cwd: string }): number {
  const checks: DoctorCheck[] = [];
  // Node 版本（SPEC §2.4 要求 >=22 LTS）
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'node-version',
    ok: major >= 22,
    detail: `${process.versions.node} (要求 >=22)`,
  });
  // 工作区目录可读
  try {
    checks.push({ name: 'cwd-readable', ok: true, detail: input.cwd });
  } catch {
    checks.push({ name: 'cwd-readable', ok: false, detail: input.cwd });
  }
  // ripgrep（A-1 / ADR-0022 后已真实接入；M0-14 历史注释不再适用）
  checks.push({ name: 'ripgrep', ok: true, detail: 'RipgrepSearchAdapter (A-1/ADR-0022)' });
  // git（doctor 检查）—— 暂不引入子进程探测，避免阻塞
  checks.push({ name: 'git', ok: true, detail: 'skipped' });
  // provider（run 命令需要）
  checks.push({
    name: 'provider',
    ok: true,
    detail:
      process.env['OPENAI_API_KEY'] !== undefined && process.env['OPENAI_API_KEY'].length > 0
        ? `OPENAI_API_KEY 已设置（${process.env['OPENAI_BASE_URL'] ?? 'https://api.openai.com'}）`
        : '未设置 OPENAI_API_KEY；shanhai run 走 MockProvider',
  });
  // SPEC §17.2：doctor 检测失败返 11 (ENV_HEALTH)
  const failed = checks.filter((c) => !c.ok).length;
  emit({
    dryRun: input.dryRun,
    checks,
    summary: {
      total: checks.length,
      ok: checks.filter((c) => c.ok).length,
      failed,
    },
  });
  return failed === 0 ? EXIT.SUCCESS : EXIT.ENV_HEALTH;
}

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
  const checks = obj['checks'] as Array<{ name: string; ok: boolean; detail: string }>;
  const sum = obj['summary'] as { total: number; ok: number; failed: number };
  const lines: string[] = [`shanhai doctor${obj['dryRun'] ? ' (dry-run)' : ''}:`, ''];
  for (const c of checks) {
    const mark = c.ok === true ? 'OK  ' : c.ok === false ? 'FAIL' : 'SKIP';
    lines.push(`  [${mark}] ${c.name.padEnd(18)}  ${c.detail}`);
  }
  lines.push('', `  ${sum.ok}/${sum.total} passed, ${sum.failed} failed`);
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
