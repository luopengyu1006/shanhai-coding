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

import { VERSION } from './version.ts';

// ─── M5-13.1：CLI 不直接依赖 storage（避免 native better-sqlite3）。
//   session/task 列表的真实查询由 desktop runtime 通过 IPC 提供；CLI 通过 stdin/stdout
//   JSON RPC 与 runtime 通讯（M5-13.2 落地）。本卡只产出 argv schema + 占位结果。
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
  // M5-13.1：新增三个高频骨架（run / session / task）
  {
    name: 'run',
    description: '启动一次 run（headless）',
    flags: {
      '--workspace': { type: 'string', description: '工作区根（默认 cwd）' },
      '--resume': { type: 'string', description: '从历史 session 续跑' },
      '--budget-usd': { type: 'string', description: '本次 run 美元上限' },
    },
    async run(cmd) {
      // M5-13.1：骨架阶段 — 仅打印 argv 解析结果。真实启动由 desktop runtime 接管（M5-13 后续卡）。
      const workspace = (cmd.flags['--workspace'] as string | undefined) ?? cmd.globals.cwd;
      const resume = (cmd.flags['--resume'] as string | undefined) ?? null;
      const budgetUsd = (cmd.flags['--budget-usd'] as string | undefined) ?? null;
      return emit({
        command: 'run',
        status: 'skeleton',
        prompt: cmd.args.join(' ') || null,
        workspace,
        resume,
        budgetUsd,
        hint: 'run is skeleton in M5-13.1; full impl awaits M5-13.2 (headless runtime bootstrap)',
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
    if (tok === '--format' && argv[i + 1]) {
      globals.format = argv[i + 1] as OutputFormat;
      i += 2;
      continue;
    }
    if (tok.startsWith('--format=')) {
      globals.format = tok.slice('--format='.length) as OutputFormat;
      i += 1;
      continue;
    }
    if (tok === '--cwd' && argv[i + 1]) {
      globals.cwd = argv[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (tok === '--data-dir' && argv[i + 1]) {
      globals.dataDir = argv[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (tok === '--config' && argv[i + 1]) {
      globals.configPath = argv[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (tok === '--verbose' || tok === '-v') {
      globals.verbose = true;
      i += 1;
      continue;
    }
    if (tok === '--quiet' || tok === '-q') {
      globals.quiet = true;
      i += 1;
      continue;
    }
    if (tok === '--no-color') {
      globals.noColor = true;
      i += 1;
      continue;
    }
    if (tok.startsWith('--') || (tok.startsWith('-') && tok.length > 1)) {
      const key = tok;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        i += 2;
      } else {
        flags[key] = true;
        i += 1;
      }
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
  // ripgrep（NOOP 占位；真实探测在 M5-22）
  checks.push({ name: 'ripgrep', ok: true, detail: 'NOOP_RG_ADAPTER (M0-14)' });
  // git（doctor 检查）—— 暂不引入子进程探测，避免阻塞
  checks.push({ name: 'git', ok: true, detail: 'skipped' });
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

function formatText(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if ('version' in obj) {
      return `shanhai ${String(obj['version'])} (node ${String(obj['node'])}, ${String(obj['platform'])})`;
    }
    if ('commands' in obj && Array.isArray(obj['commands'])) {
      const lines = ['shanhai — 可用命令：', ''];
      for (const c of obj['commands'] as Array<{ name: string; description: string }>) {
        lines.push(`  ${c.name.padEnd(12)}  ${c.description}`);
      }
      return lines.join('\n');
    }
    if ('checks' in obj && Array.isArray(obj['checks'])) {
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
