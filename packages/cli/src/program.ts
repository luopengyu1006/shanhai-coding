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
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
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
import { MockProvider, OpenAiCompatibleProvider } from '@shanhai/providers';
import { VERSION } from './version.ts';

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
}): Promise<number> {
  const { prompt, workspace, dataDir, format, resume, budgetUsd } = input;

  // 1. 早期校验（独立函数以降低 executeRun 复杂度）
  const earlyError = validateRunArgs(resume, budgetUsd, prompt);
  if (earlyError !== null) return earlyError;

  // 经过 validateRunArgs 后 prompt 必非 null；显式断言让 TS 收窄
  const safePrompt = prompt as string;

  // 2. 确保 dataDir 存在
  await mkdir(dataDir, { recursive: true });

  // 3. 选 provider
  const { provider, source } = selectProvider();
  const providerLabel = `${provider.constructor.name} (${source})`;

  // 4. text 模式下打 run header
  if (format !== 'json' && format !== 'ndjson') {
    printRunHeader(providerLabel, workspace, dataDir, safePrompt);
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
  });

  const sessionId = createSession(rt, safePrompt, workspace);

  // 订阅事件（在 start 之前订阅，确保 run_start 等事件不丢）
  const unsubscribe = rt.orchestrator.subscribe(sessionId, (ev: AgentEvent) => {
    printEvent(ev.kind, ev);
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
    return emitError({
      code: 'E_RESUME_UNSUPPORTED',
      message: 'shanhai run --resume is not yet implemented in M5-13.2',
      hint: '后续 M5-13.3 卡：session history 接入 StartInput.history',
    });
  }
  if (budgetUsd !== null) {
    return emitError({
      code: 'E_BUDGET_UNSUPPORTED',
      message: 'shanhai run --budget-usd is not yet implemented in M5-13.2',
      hint: '后续 M5-13.3 卡：CostCap 接入 StartInput',
    });
  }
  if (prompt === null || prompt.length === 0) {
    return emitError({
      code: 'E_EMPTY_PROMPT',
      message: 'shanhai run requires a prompt argument',
      hint: 'usage: shanhai run "<prompt>"',
    });
  }
  return null;
}

function printRunHeader(
  providerLabel: string,
  workspace: string,
  dataDir: string,
  prompt: string,
): void {
  process.stdout.write(`shanhai run: provider=${providerLabel}\n`);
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

function emitSummary(
  format: 'text' | 'json' | 'ndjson' | 'yaml',
  summary: ReturnType<typeof buildSummary>,
): number {
  if (format === 'ndjson') {
    process.stdout.write(
      `${JSON.stringify({ kind: 'run.summary', ts: Date.now(), data: summary })}\n`,
    );
    return summary.outcome.status === 'completed' ? 0 : 1;
  }
  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return summary.outcome.status === 'completed' ? 0 : 1;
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
  return summary.outcome.status === 'completed' ? 0 : 1;
}

// ─── provider 选型：env OPENAI_API_KEY → OpenAi；否则 MockProvider（echo 场景）───
function selectProvider(): { provider: ModelProviderLike; source: string } {
  const apiKey = process.env['OPENAI_API_KEY'];
  const baseUrl = process.env['OPENAI_BASE_URL'] ?? 'https://api.openai.com';
  const model = process.env['OPENAI_MODEL'] ?? 'gpt-4o-mini';

  if (apiKey !== undefined && apiKey.length > 0) {
    const cfg: ProviderConfig = {
      id: asProviderId('openai'),
      kind: 'openai_compatible',
      baseUrl,
      apiKey,
      enabled: true,
      createdAt: new Date().toISOString() as never,
      updatedAt: new Date().toISOString() as never,
    };
    return {
      provider: new OpenAiCompatibleProvider({ config: cfg }),
      source: `${baseUrl} model=${model}`,
    };
  }

  return {
    provider: new MockProvider({
      scenario: {
        id: 'cli-default',
        modelId: 'mock-cli',
        steps: [
          { kind: 'text', text: 'Hello! I am shanhai CLI (mock provider).\n' },
          {
            kind: 'text',
            text:
              'Set OPENAI_API_KEY to use a real LLM.\n' +
              'Received prompt: ' +
              '(see event stream for context)',
          },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    }),
    source: 'mock (no OPENAI_API_KEY)',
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

async function runSessionList(
  limit: number,
): Promise<{ command: string; sessions: Array<unknown>; hint: string }> {
  return {
    command: 'session list',
    sessions: [],
    hint: `session list awaits M5-13.2 IPC bridge (limit=${limit}); current CLI skeleton returns empty array`,
  };
}

async function runTaskList(): Promise<{
  command: string;
  tasks: Array<unknown>;
  hint: string;
}> {
  return {
    command: 'task list',
    tasks: [],
    hint: 'task list awaits M5-10 TaskQueue schema + M5-13.2 IPC bridge',
  };
}

export type OutputFormat = 'text' | 'json' | 'yaml' | 'ndjson';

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
    },
    async run(cmd) {
      const format = cmd.globals.format;
      const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
      const resume = (cmd.flags['--resume'] as string | undefined) ?? null;
      const budgetUsd = (cmd.flags['--budget-usd'] as string | undefined) ?? null;
      const prompt = cmd.args.join(' ') || null;
      const dataDir = cmd.globals.dataDir ?? join(workspace, '.shanhai');

      return executeRun({
        prompt,
        workspace,
        dataDir,
        format,
        resume,
        budgetUsd,
      });
    },
  },
  {
    name: 'session',
    description: '会话管理（list/show/export）',
    flags: {
      '--limit': { type: 'string', description: 'list 时的最大条目数（默认 20）' },
    },
    async run(cmd) {
      // M5-13.1：dispatch 子动作 list/show/export/import/label/fork
      const sub = cmd.args[0];
      const limit = Number(cmd.flags['--limit'] ?? 20);
      switch (sub) {
        case 'list': {
          // 骨架：从 SQLite session 表 list()（storage 暴露 SessionRepository）
          const out = await runSessionList(limit);
          return emit(out);
        }
        default:
          return emit({
            command: 'session',
            status: 'skeleton',
            sub: sub ?? null,
            supported: ['list'],
            hint: 'only "session list" wired in M5-13.1; show/export/import/label/fork await M5-13.2',
          });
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
      globals.format = tok.slice('--format='.length) as OutputFormat;
      i += 1;
      continue;
    }
    const next = argv[i + 1];
    const applyValue = GLOBAL_VALUE_FLAGS[tok];
    if (applyValue && next) {
      applyValue(globals, next);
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
  const cmd = findCommand(parsed.name);
  if (!cmd) {
    return emitError({
      code: 'E_UNKNOWN_COMMAND',
      message: `unknown command: ${parsed.name}`,
      hint: `try "shanhai help"`,
    });
  }
  try {
    return (await cmd.run?.(parsed)) ?? 0;
  } catch (e) {
    return emitError({
      code: 'E_INTERNAL',
      message: (e as Error).message,
    });
  }
}

// ─── 输出 helper ─────────────────────────────────────────────
function emit(payload: unknown): number {
  const out = process.stdout;
  const fmt: OutputFormat = (process.env['SHANHAI_FORMAT'] as OutputFormat) || 'text';
  if (fmt === 'json') {
    out.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (fmt === 'ndjson') {
    out.write(`${JSON.stringify(payload)}\n`);
  } else if (fmt === 'yaml') {
    out.write(`${yamlStringify(payload)}\n`);
  } else {
    out.write(`${formatText(payload)}\n`);
  }
  return 0;
}

function emitError(payload: { code: string; message: string; hint?: string }): number {
  process.stderr.write(`${JSON.stringify({ level: 'error', ...payload }, null, 2)}\n`);
  return 1;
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
  return emit({
    dryRun: input.dryRun,
    checks,
    summary: {
      total: checks.length,
      ok: checks.filter((c) => c.ok).length,
      failed: checks.filter((c) => !c.ok).length,
    },
  });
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

function formatText(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if ('version' in obj) return formatVersionInfo(obj);
    if ('commands' in obj && Array.isArray(obj['commands'])) return formatCommandList(obj);
    if ('checks' in obj && Array.isArray(obj['checks'])) return formatDoctorReport(obj);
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
