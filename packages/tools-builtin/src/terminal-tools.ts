// SPEC §9.3.2 terminal_* 五个工具 + interactive REPL/dev server
//   terminal_create / terminal_send / terminal_read / terminal_status / terminal_kill
// M2 使用子进程 backend（环境无 node-pty）；M5 runtime 可切换到 PTY
// 关键属性：outputPriority (top/bottom/split), skipCharCount, filter (regex)

import { type ChildProcess, spawn } from 'node:child_process';
import {
  err,
  ok,
  type Result,
  type Tool,
  ToolNotFoundError,
  ToolValidationError,
} from '@shanhai/contracts';
import { makeManifest } from './manifest.ts';

export interface TerminalCreateInput {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface TerminalCreateOutput {
  terminalId: string;
  pid: number | null;
  cols: number;
  rows: number;
  alive: boolean;
}

export interface TerminalSendInput {
  terminalId: string;
  data: string;
}

export interface TerminalSendOutput {
  accepted: boolean;
}

export interface TerminalReadInput {
  terminalId: string;
  outputPriority?: 'top' | 'bottom' | 'split';
  skipCharCount?: number;
  filter?: string;
}

export interface TerminalReadOutput {
  data: string;
  remainingChars: number;
}

export interface TerminalStatusInput {
  terminalId: string;
}

export interface TerminalStatusOutput {
  alive: boolean;
  exitCode: number | null;
  pid: number | null;
  bufferedChars: number;
}

export interface TerminalKillInput {
  terminalId: string;
  signal?: 'SIGTERM' | 'SIGKILL';
}

export interface TerminalKillOutput {
  killed: boolean;
}

interface TerminalState {
  proc: ChildProcess | null;
  buffer: string;
  maxBuffer: number;
  alive: boolean;
  exitCode: number | null;
  pid: number | null;
}

const TERMINAL_REGISTRY = new Map<string, TerminalState>();
let terminalCounter = 0;

function nextId(): string {
  terminalCounter += 1;
  return `t_${Date.now().toString(36)}_${terminalCounter}`;
}

function services(ctx: { services: unknown }): { terminals?: Map<string, TerminalState> } {
  return (ctx.services ?? {}) as { terminals?: Map<string, TerminalState> };
}

function registryOf(ctx: { services: unknown }): Map<string, TerminalState> {
  return services(ctx).terminals ?? TERMINAL_REGISTRY;
}

export const terminalCreateTool: Tool<TerminalCreateInput, TerminalCreateOutput> = {
  manifest: makeManifest({
    name: 'terminal_create',
    title: 'Create Terminal',
    description: '创建持久终端会话（交互式程序、REPL、dev server）。',
    whenToUse: '需要交互式运行 shell 或 dev server',
    permission: 'execute',
    stages: ['implement', 'verify'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        env: { type: 'object' },
        cols: { type: 'number' },
        rows: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['command'] !== 'string')
      return err(new ToolValidationError({ message: 'command required' }));
    return ok({
      command: i['command'],
      ...(i['cwd'] !== undefined ? { cwd: i['cwd'] as string } : {}),
      ...(i['env'] !== undefined ? { env: i['env'] as Record<string, string> } : {}),
      ...(i['cols'] !== undefined ? { cols: i['cols'] as number } : {}),
      ...(i['rows'] !== undefined ? { rows: i['rows'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<TerminalCreateOutput>> {
    const reg = registryOf(ctx);
    const id = nextId();
    const proc = spawn(input.command, {
      cwd: input.cwd,
      env: { ...process.env, ...(input.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const state: TerminalState = {
      proc,
      buffer: '',
      maxBuffer: 64 * 1024,
      alive: true,
      exitCode: null,
      pid: proc.pid ?? null,
    };
    proc.stdout?.on('data', (chunk: Buffer) => appendBuf(state, chunk.toString('utf-8')));
    proc.stderr?.on('data', (chunk: Buffer) => appendBuf(state, chunk.toString('utf-8')));
    proc.on('exit', (code) => {
      state.alive = false;
      state.exitCode = code;
    });
    reg.set(id, state);
    return ok({
      terminalId: id,
      pid: state.pid,
      cols: input.cols ?? 80,
      rows: input.rows ?? 24,
      alive: true,
    });
  },
};

export const terminalSendTool: Tool<TerminalSendInput, TerminalSendOutput> = {
  manifest: makeManifest({
    name: 'terminal_send',
    title: 'Send To Terminal',
    description: '向终端写入内容（stdin）。',
    whenToUse: '需要给 REPL 或交互式程序输入',
    permission: 'execute',
    stages: ['implement', 'verify'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId', 'data'],
      properties: { terminalId: { type: 'string' }, data: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string' || typeof i['data'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId and data required' }));
    return ok({ terminalId: i['terminalId'], data: i['data'] });
  },
  async execute(input, ctx): Promise<Result<TerminalSendOutput>> {
    const reg = registryOf(ctx);
    const t = reg.get(input.terminalId);
    if (!t?.proc || !t.alive)
      return err(new ToolNotFoundError({ message: `terminal ${input.terminalId} not alive` }));
    t.proc.stdin?.write(input.data);
    return ok({ accepted: true });
  },
};

export const terminalReadTool: Tool<TerminalReadInput, TerminalReadOutput> = {
  manifest: makeManifest({
    name: 'terminal_read',
    title: 'Read Terminal',
    description:
      '读取终端输出，支持 outputPriority (top/bottom/split)、skipCharCount、filter 正则。',
    whenToUse: '读取交互式程序输出',
    permission: 'read',
    stages: ['implement', 'verify'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId'],
      properties: {
        terminalId: { type: 'string' },
        outputPriority: { type: 'string', enum: ['top', 'bottom', 'split'] },
        skipCharCount: { type: 'number' },
        filter: { type: 'string' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    return ok({
      terminalId: i['terminalId'],
      outputPriority: (i['outputPriority'] as TerminalReadInput['outputPriority']) ?? 'bottom',
      skipCharCount: (i['skipCharCount'] as number | undefined) ?? 0,
      ...(i['filter'] !== undefined ? { filter: i['filter'] as string } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<TerminalReadOutput>> {
    const reg = registryOf(ctx);
    const t = reg.get(input.terminalId);
    if (!t)
      return err(new ToolNotFoundError({ message: `terminal ${input.terminalId} not found` }));
    let data = t.buffer;
    if (input.skipCharCount && input.skipCharCount > 0) data = data.slice(input.skipCharCount);
    if (input.filter) {
      try {
        const re = new RegExp(input.filter, 'gm');
        data = data
          .split('\n')
          .filter((l) => re.test(l))
          .join('\n');
      } catch {
        // ignore bad regex
      }
    }
    const priority = input.outputPriority ?? 'bottom';
    const totalBuffered = t.buffer.length;
    if (priority === 'top') {
      const lines = data.split('\n');
      data = lines.slice(0, 30).join('\n');
    } else if (priority === 'bottom') {
      const lines = data.split('\n');
      data = lines.slice(-30).join('\n');
    } else {
      const half = Math.floor(data.length / 2);
      data = `${data.slice(0, half)}\n...[truncated]...\n${data.slice(-half)}`;
    }
    return ok({ data, remainingChars: totalBuffered - data.length });
  },
};

export const terminalStatusTool: Tool<TerminalStatusInput, TerminalStatusOutput> = {
  manifest: makeManifest({
    name: 'terminal_status',
    title: 'Terminal Status',
    description: '查询终端进程状态与退出码。',
    whenToUse: '检查后台 dev server / REPL 状态',
    permission: 'read',
    stages: ['implement', 'verify'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId'],
      properties: { terminalId: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    return ok({ terminalId: i['terminalId'] });
  },
  async execute(input, ctx): Promise<Result<TerminalStatusOutput>> {
    const reg = registryOf(ctx);
    const t = reg.get(input.terminalId);
    if (!t)
      return err(new ToolNotFoundError({ message: `terminal ${input.terminalId} not found` }));
    return ok({ alive: t.alive, exitCode: t.exitCode, pid: t.pid, bufferedChars: t.buffer.length });
  },
};

export const terminalKillTool: Tool<TerminalKillInput, TerminalKillOutput> = {
  manifest: makeManifest({
    name: 'terminal_kill',
    title: 'Kill Terminal',
    description: '终止终端进程（默认 SIGTERM）。',
    whenToUse: 'dev server 跑完需要关停',
    permission: 'execute',
    stages: ['implement', 'verify', 'cleanup'],
    tags: ['terminal'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['terminalId'],
      properties: {
        terminalId: { type: 'string' },
        signal: { type: 'string', enum: ['SIGTERM', 'SIGKILL'] },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['terminalId'] !== 'string')
      return err(new ToolValidationError({ message: 'terminalId required' }));
    return ok({
      terminalId: i['terminalId'],
      signal: (i['signal'] as TerminalKillInput['signal']) ?? 'SIGTERM',
    });
  },
  async execute(input, ctx): Promise<Result<TerminalKillOutput>> {
    const reg = registryOf(ctx);
    const t = reg.get(input.terminalId);
    if (!t?.proc || !t.alive) return ok({ killed: false });
    t.proc.kill(input.signal ?? 'SIGTERM');
    t.alive = false;
    return ok({ killed: true });
  },
};

function appendBuf(state: TerminalState, chunk: string): void {
  state.buffer += chunk;
  if (state.buffer.length > state.maxBuffer) state.buffer = state.buffer.slice(-state.maxBuffer);
}
