import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { ScratchpadWriteInput } from '@shanhai/contracts';
import { err, ok, type Result, type Tool, ToolValidationError } from '@shanhai/contracts';
import {
  type AskUserInput,
  type AskUserOutput,
  type FinishRunInput,
  type FinishRunOutput,
  makeManifest,
  type ReportProgressInput,
  type ReportProgressOutput,
  type RunCommandInput,
  type RunCommandOutput,
  type ScratchpadWriteOutput,
  type TodoWriteInput,
  type TodoWriteOutput,
} from './manifest.ts';

const execFileP = promisify(execFile);

export const runCommandTool: Tool<RunCommandInput, RunCommandOutput> = {
  manifest: makeManifest({
    name: 'run_command',
    title: 'Run Command',
    description: '执行 shell 命令，超阈值自动外部化输出；命令静态分析护栏（§11.4）',
    whenToUse: '需要执行测试、构建等 shell 命令时',
    whenNotToUse: '可被专用工具替代时（如 git_*、test_analyze）',
    permission: 'execute',
    stages: ['implement', 'verify'],
    tags: ['shell'],
    concurrencySafe: false,
    externalizesResult: true,
    cost: { tier: 'medium', estOutputBytes: 4096, typicalDurationMs: 5_000 },
    schema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
        blocking: { type: 'boolean' },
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
    return {
      ok: true,
      value: {
        command: i['command'] as string,
        ...(typeof i['cwd'] === 'string' ? { cwd: i['cwd'] as string } : {}),
        ...(typeof i['timeoutMs'] === 'number' ? { timeoutMs: i['timeoutMs'] as number } : {}),
        ...(typeof i['blocking'] === 'boolean' ? { blocking: i['blocking'] as boolean } : {}),
      },
    };
  },
  async execute(input, ctx): Promise<Result<RunCommandOutput>> {
    const start = Date.now();
    const timeout = input.timeoutMs ?? 30_000;
    const blocking = input.blocking ?? true;
    const cwd = input.cwd ?? ctx.workspaceRoot;

    if (!blocking) {
      const child = spawn(input.command, { shell: true, cwd, detached: true, stdio: 'ignore' });
      return {
        ok: true,
        value: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: Date.now() - start,
          ...(child.pid != null ? { artifactId: String(child.pid) } : {}),
        },
      };
    }

    try {
      const { stdout, stderr } = await execFileP(input.command, {
        cwd,
        timeout,
        shell: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      const durationMs = Date.now() - start;
      return ok({ exitCode: 0, stdout, stderr, durationMs });
    } catch (e) {
      const err_ = e as { stdout?: string; stderr?: string; code?: number; message: string };
      return ok({
        exitCode: typeof err_.code === 'number' ? err_.code : 1,
        stdout: err_.stdout ?? '',
        stderr: err_.stderr ?? err_.message,
        durationMs: Date.now() - start,
      });
    }
  },
};

const todoStore = new Map<
  string,
  Array<{
    id: string;
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
    priority: 'low' | 'medium' | 'high';
  }>
>();

export const todoWriteTool: Tool<TodoWriteInput, TodoWriteOutput> = {
  manifest: makeManifest({
    name: 'todo_write',
    title: 'Write Todo List',
    description: '维护结构化任务清单（覆盖式）。',
    whenToUse: '需要追踪子任务进度时',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'cleanup'],
    tags: ['todo'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['items'], properties: { items: { type: 'array' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (!Array.isArray(i['items']))
      return err(new ToolValidationError({ message: 'items must be array' }));
    return ok({ items: i['items'] as TodoWriteInput['items'] });
  },
  async execute(input, ctx): Promise<Result<TodoWriteOutput>> {
    todoStore.set(ctx.sessionId, input.items);
    return ok({ count: input.items.length });
  },
};

export const askUserTool: Tool<AskUserInput, AskUserOutput> = {
  manifest: makeManifest({
    name: 'ask_user',
    title: 'Ask User',
    description: '结构化向用户提问，阻塞等待回答。',
    whenToUse: '遇到歧义或需要用户决策时',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['question'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['questions'],
      properties: { questions: { type: 'array' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (!Array.isArray(i['questions']))
      return err(new ToolValidationError({ message: 'questions must be array' }));
    return ok({ questions: i['questions'] as AskUserInput['questions'] });
  },
  async execute(input, ctx): Promise<Result<AskUserOutput>> {
    const answers = await ctx.requestPermission({
      tool: 'ask_user',
      tier: 'read',
      args: input,
      argsSummary: '',
      argsDigest: '',
      riskFactors: [],
      explanation: '',
    });
    return ok({
      answers: (answers as unknown as { answers?: Record<string, string> }).answers ?? {},
    });
  },
};

export const finishRunTool: Tool<FinishRunInput, FinishRunOutput> = {
  manifest: makeManifest({
    name: 'finish_run',
    title: 'Finish Run',
    description: '显式声明任务完成。',
    whenToUse: '任务已完成或失败需要终止时',
    permission: 'read',
    stages: ['verify', 'review', 'cleanup'],
    tags: ['control'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['summary'],
      properties: {
        summary: { type: 'string' },
        status: { type: 'string', enum: ['completed', 'failed'] },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['summary'] !== 'string')
      return err(new ToolValidationError({ message: 'summary required' }));
    return ok({
      summary: i['summary'] as string,
      ...(i['status'] === 'completed' || i['status'] === 'failed'
        ? { status: i['status'] as 'completed' | 'failed' }
        : {}),
    } as FinishRunInput);
  },
  async execute(input): Promise<Result<FinishRunOutput>> {
    return { ok: true, value: { status: input.status ?? 'completed' } };
  },
};

export const reportProgressTool: Tool<ReportProgressInput, ReportProgressOutput> = {
  manifest: makeManifest({
    name: 'report_progress',
    title: 'Report Progress',
    description: '向 UI 推送阶段性说明（不进模型上下文）。',
    whenToUse: '耗时操作期间更新 UI 时',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'cleanup'],
    tags: ['ui'],
    concurrencySafe: true,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['label'],
      properties: {
        label: { type: 'string' },
        done: { type: 'number' },
        total: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['label'] !== 'string')
      return err(new ToolValidationError({ message: 'label required' }));
    return ok({
      label: i['label'] as string,
      ...(typeof i['done'] === 'number' ? { done: i['done'] as number } : {}),
      ...(i['total'] === null || typeof i['total'] === 'number'
        ? { total: (i['total'] as number | null) ?? null }
        : {}),
    } as ReportProgressInput);
  },
  async execute(input, ctx): Promise<Result<ReportProgressOutput>> {
    ctx.emit({
      type: 'progress',
      done: input.done ?? 0,
      total: input.total ?? null,
      label: input.label,
    });
    return ok({ emitted: true });
  },
};

const scratchpadStore = new Map<string, string>();

export const scratchpadWriteTool: Tool<ScratchpadWriteInput, ScratchpadWriteOutput> = {
  manifest: makeManifest({
    name: 'scratchpad_write',
    title: 'Scratchpad Write',
    description: '写入工作记忆便签（working memory）。',
    whenToUse: '需要记录临时结论/假设时',
    permission: 'read',
    stages: ['explore', 'implement', 'verify', 'cleanup'],
    tags: ['memory'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'low' },
    schema: { type: 'object', required: ['content'], properties: { content: { type: 'string' } } },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['content'] !== 'string')
      return err(new ToolValidationError({ message: 'content required' }));
    return ok({ content: i['content'] as string });
  },
  async execute(input, ctx): Promise<Result<ScratchpadWriteOutput>> {
    scratchpadStore.set(ctx.sessionId, input.content);
    return ok({ written: true });
  },
};
