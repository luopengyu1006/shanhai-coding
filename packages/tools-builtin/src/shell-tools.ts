import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { err, ok, type Result, type Tool, ToolValidationError } from '@shanhai/contracts';
import type { ScratchpadWriteInput } from './manifest.ts';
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

// SPEC §7.3 / §19 M1-13 / M3-08 — todo_write + scratchpad_write 持久化路径
//
// §7.3 工作记忆四组件（Scratchpad / TodoStore / FileTouchSet / OpenQuestions）
//   中可被工具直接写入的是 Scratchpad 与 TodoStore。本文件覆盖二者。
//
// §0.4 + ADR-0018：占位必须物理删除。两处模块级 Map（todoStore / scratchpadStore）
//   在审计快照 §4 中被列为"内存 Map，进程重启即丢"——是占位。
//   现改为"ctx.services.working 注入 + 缺失必抛"，runtime 装配（M1-21/M5-*）
//   把 kernel.WorkingMemoryService（或 storage.WorkingMemoryRepository 的等价包装）
//   挂到 ctx.services.working。工具侧不直接依赖 kernel（防循环），与 memory_*
//   同型。
//
// §0.4 + QQ-0006(b) 教训：无 service 时**绝不**退回内存 Map——必须显式抛错。
//   单元测试可注入 Stub；e2e / runtime 必须保证装配到位。
import type { SessionId, TodoStatus } from '@shanhai/contracts';

// ── WorkingMemory 服务接口（避免循环依赖 §3.2）─────────
//   runtime 在 ToolPipeline 装配时挂到 ctx.services.working。
//   与 memory-tools.ts 中 MemoryServiceHandle 同型。
export interface TodoWriteItemInput {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority: 'low' | 'medium' | 'high';
}

export interface WorkingMemoryServiceHandle {
  replaceTodos(sessionId: SessionId, items: TodoWriteItemInput[]): void;
  upsertScratchpad(sessionId: SessionId, text: string): void;
}

export function getWorkingMemoryService(ctx: {
  services: { working?: unknown };
}): WorkingMemoryServiceHandle | null {
  const svc = ctx.services.working;
  if (svc && typeof svc === 'object' && 'replaceTodos' in svc && 'upsertScratchpad' in svc) {
    return svc as WorkingMemoryServiceHandle;
  }
  return null;
}

// §7.3 TodoStatus 契约（kernel/storage 用 done/cancelled）vs 工具入参（completed）的桥接：
//   工具入参保留 'completed' 以保 API 稳定；运行时由 kernel.WorkingMemoryService 接管
//   'completed'→'done' 的转换（§7.3 / §7.6）。本函数在工具层暴露最小可重用的桥接
//   供 adapter / runtime 装配调用，避免重复实现。
export function toCanonicalTodoStatus(s: TodoWriteItemInput['status']): TodoStatus {
  return s === 'completed' ? 'done' : s;
}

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
    const svc = getWorkingMemoryService(ctx);
    if (!svc) {
      return err(
        new ToolValidationError({
          message:
            'working memory service not available; todo_write requires runtime assembly (M1-21/M5-*)',
        }),
      );
    }
    svc.replaceTodos(ctx.sessionId, input.items);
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

// §7.3 Scratchpad 写入接真：见文件头注释（与 todo_write 同型）。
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
    const svc = getWorkingMemoryService(ctx);
    if (!svc) {
      return err(
        new ToolValidationError({
          message:
            'working memory service not available; scratchpad_write requires runtime assembly (M1-21/M5-*)',
        }),
      );
    }
    svc.upsertScratchpad(ctx.sessionId, input.content);
    return ok({ written: true });
  },
};
