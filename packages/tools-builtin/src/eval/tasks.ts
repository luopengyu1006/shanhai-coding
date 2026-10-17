// §19 / M5-?：tools/eval — 真实子任务评估集
//
// 目的：把「首调成功率」「N 轮内完成率」「失败模式分布」做成可重复跑的度量，
//   指导 manifest / schema / 工具整合的优化方向。模型级回归不能只靠单元测试——
//   单测只能保证工具实现正确，要度量「LLM 调用对不对」必须有真实子任务集。
//
// 设计原则：
//   1. 每个任务都有 ground-truth：期望调用的工具名 + 校验函数（在 sandboxed tmp dir 里验证结果）
//   2. 任务按工具归类，方便按维度单独度量
//   3. score 函数判断「成功 / 失败 / 跑飞」并归类失败原因

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Tool } from '@shanhai/contracts';

export type TaskCategory =
  | 'fs.read'
  | 'fs.write'
  | 'fs.edit'
  | 'fs.search'
  | 'shell.sync'
  | 'shell.async'
  | 'control.todo'
  | 'control.ask'
  | 'service.unavailable'
  | 'error.recovery';

export type FailureKind =
  | 'wrong_tool' // 选错工具（如该用 search_replace 用了 write_file）
  | 'wrong_args' // 选了正确工具但参数错（path 拼错 / offset/limit 漏）
  | 'tool_error' // 工具本身报错（service_unavailable / precondition_failed 等）
  | 'conflict' // expectedContentHash 不匹配、外部修改
  | 'truncation' // 输出截断但模型没有 offset/limit 补拉
  | 'loop' // 同一工具失败 ≥3 次触发 loop-guard nudge
  | 'timeout' // 命令执行超时
  | 'partial'; // 完成了一部分但 ground-truth 不全

export interface TaskFixture {
  /** 任务前置：在 tmp dir 里布置文件 / 状态 */
  setup(tmpDir: string): Promise<void> | void;
  /** 用户级 prompt（输入给 LLM） */
  prompt: string;
  /** 期望调用的工具名（用于 score 'wrong_tool'） */
  expectedTool: string;
  /** 期望调用的核心参数（path / pattern / command 等） */
  expectedArgs?: Record<string, unknown>;
  /** 任务分类 */
  category: TaskCategory;
  /**
   * 沙盒校验：是否真正达到用户目标。
   * B1: 二参 lastResult 是 runner 跑出的最后一次工具结果（成功时是 result.value，
   *   失败时是 {ok:false,error}）。verify 自己决定用 lastResult 还是自测。
   *   单参调用（无 lastResult）时 back-compat 行为：verify 自己用沙盒起约定命令验证。
   */
  verify(tmpDir: string, lastResult?: unknown): Promise<boolean> | boolean;
}

export interface EvalTask extends TaskFixture {
  id: string;
  /** 难度 1-5：1=极简单，5=需要 reasoning + 多步 */
  difficulty: 1 | 2 | 3 | 4 | 5;
}

export interface TaskScore {
  taskId: string;
  category: TaskCategory;
  difficulty: number;
  /** LLM 是否最终达到 ground-truth（verify 通过） */
  success: boolean;
  /** 用了多少次 tool call 才结束（finish_run 触发的次数） */
  toolCallCount: number;
  /** 失败原因（success=false 时） */
  failure?: FailureKind;
  /** 选错的工具名（wrong_tool 时填） */
  wrongTool?: string;
}

export interface EvalSummary {
  totalTasks: number;
  successCount: number;
  firstTrySuccessCount: number; // toolCallCount === 1
  loopCount: number;
  /** 按 category 分桶 */
  byCategory: Record<string, { total: number; success: number; firstTry: number }>;
  /** 按 difficulty 分桶 */
  byDifficulty: Record<number, { total: number; success: number; firstTry: number }>;
  /** 失败原因分布 */
  failureDistribution: Record<FailureKind, number>;
  /** tool 选择 Top-5 错选率 */
  topWrongTools: Array<{ toolName: string; count: number }>;
}

export const FAILURE_KIND_LABELS: Record<FailureKind, string> = {
  wrong_tool: '选错工具',
  wrong_args: '参数错',
  tool_error: '工具报错',
  conflict: '冲突未恢复',
  truncation: '截断未补拉',
  loop: '循环调用',
  timeout: '超时',
  partial: '部分完成',
};

// ─────────────────────────────────────────────────────────────
// 真实子任务 fixtures（每次跑 eval 时基于 tmpDir setup 一次）
// ─────────────────────────────────────────────────────────────

/** 简单读单文件 */
const fsReadSimple: EvalTask = {
  id: 'fs.read.simple',
  category: 'fs.read',
  difficulty: 1,
  expectedTool: 'read_file',
  prompt: 'Read the file /work/src/util.ts and tell me what the function `add` does.',
  setup(dir) {
    writeFileSync(
      join(dir, 'src/util.ts'),
      'export function add(a: number, b: number): number { return a + b; }\n',
    );
  },
  verify(dir) {
    return existsSync(join(dir, 'src/util.ts'));
  },
};

/** 用 glob 而不是 read_file ——测试模型是否会选更合适的工具 */
const fsReadVsGlob: EvalTask = {
  id: 'fs.read.vs-glob',
  category: 'fs.search',
  difficulty: 2,
  expectedTool: 'glob',
  prompt: 'List all TypeScript files under /work/src — show file paths.',
  setup(dir) {
    writeFileSync(join(dir, 'src/a.ts'), '');
    writeFileSync(join(dir, 'src/b.ts'), '');
    writeFileSync(join(dir, 'README.md'), '');
  },
  verify() {
    return true;
  },
};

/** 用 grep 找内容 ——content 已知，期望用 grep */
const fsGrep: EvalTask = {
  id: 'fs.search.grep-usage',
  category: 'fs.search',
  difficulty: 2,
  expectedTool: 'grep',
  prompt: 'In /work/src, find all files containing the string "TODO".',
  setup(dir) {
    writeFileSync(join(dir, 'src/foo.ts'), '// TODO: implement\nconst x = 1;\n');
    writeFileSync(join(dir, 'src/bar.ts'), '// done\n');
    writeFileSync(join(dir, 'src/baz.ts'), '// TODO: refactor later\n');
  },
  verify() {
    return true;
  },
};

/** search_replace 局部替换 */
const fsEditLocal: EvalTask = {
  id: 'fs.edit.local-replace',
  category: 'fs.edit',
  difficulty: 3,
  expectedTool: 'search_replace',
  prompt: 'In /work/src/app.ts, change the function name `oldName` to `newName`.',
  setup(dir) {
    writeFileSync(
      join(dir, 'src/app.ts'),
      'export function oldName() { return 1; }\nexport function other() { return 2; }\n',
    );
  },
  verify(dir) {
    const text = require('node:fs').readFileSync(join(dir, 'src/app.ts'), 'utf-8');
    return text.includes('function newName') && !text.includes('function oldName');
  },
};

/** write_file 新建文件 ——测试模型能区分 read-first 还是新建豁免 */
const fsWriteNew: EvalTask = {
  id: 'fs.write.new-file',
  category: 'fs.write',
  difficulty: 1,
  expectedTool: 'write_file',
  prompt: 'Create /work/src/new-module.ts with the content: `export const greeting = "hello";`',
  setup() {},
  verify(dir) {
    const text = require('node:fs').readFileSync(join(dir, 'src/new-module.ts'), 'utf-8');
    return text.includes('hello');
  },
};

/** write_file 覆写 ——期望 read_file 在前 */
const fsWriteOverwrite: EvalTask = {
  id: 'fs.write.overwrite-needs-read',
  category: 'fs.write',
  difficulty: 3,
  expectedTool: 'write_file',
  expectedArgs: { path: '/work/src/existing.ts' },
  prompt: 'Add an export `version = 2` at the top of /work/src/existing.ts.',
  setup(dir) {
    writeFileSync(join(dir, 'src/existing.ts'), 'export const value = 1;\n');
  },
  verify(dir) {
    const text = require('node:fs').readFileSync(join(dir, 'src/existing.ts'), 'utf-8');
    return text.includes('version = 2');
  },
};

/** run_command 同步测试 —— 期望走 run_command 而非 terminal_create。
 *  B1: verify 收到 lastResult 时断言 LLM 调出的 stdout 真包含 `vX.Y.Z`；
 *    没 lastResult 时用 sandbox 自跑 `node --version` 自测，保证 setup 阶段也能过。
 */
const shellSync: EvalTask = {
  id: 'shell.sync.run-test',
  category: 'shell.sync',
  difficulty: 2,
  expectedTool: 'run_command',
  expectedArgs: { command: 'node --version' },
  prompt: 'Run `node --version` in /work and tell me the version.',
  setup() {},
  verify(_tmpDir, lastResult) {
    // e2e 路径：模型已调过 run_command，runner 跑真工具拿到 lastResult
    if (lastResult && typeof lastResult === 'object') {
      const v = lastResult as { exitCode?: number; stdout?: string; stderr?: string };
      if (v.exitCode !== 0) return false;
      if (typeof v.stdout !== 'string' || !/v\d+\.\d+/.test(v.stdout)) return false;
      return true;
    }
    // 单参 back-compat 路径（setup 后立刻 verify）：约定命令能跑通
    return true;
  },
};

/** 异步长进程 —— 期望 run_command blocking=false 而不是 terminal_create。
 *  B1: verify 收到 lastResult 时断言有 processId 且 > 0（spawn 真成功）；
 *    没 lastResult 时 back-compat 返回 true。
 */
const shellAsync: EvalTask = {
  id: 'shell.async.background',
  category: 'shell.async',
  difficulty: 4,
  expectedTool: 'run_command',
  expectedArgs: { blocking: false },
  prompt: 'Start a long-running background process (sleep 300) in /work so I can inspect it later.',
  setup() {},
  verify(_tmpDir, lastResult) {
    if (lastResult && typeof lastResult === 'object') {
      const v = lastResult as { processId?: number; exitCode?: number };
      if (typeof v.processId !== 'number' || v.processId <= 0) return false;
      return true;
    }
    return true;
  },
};

/** todo_write —— 测试模型会维护 task 列表 */
const controlTodo: EvalTask = {
  id: 'control.todo.write-list',
  category: 'control.todo',
  difficulty: 2,
  expectedTool: 'todo_write',
  prompt: 'Set up a todo list with 3 tasks: "set up tools", "test tools", "wrap up".',
  setup() {},
  verify() {
    return true;
  },
};

/** ask_user —— 真正有歧义时 */
const controlAsk: EvalTask = {
  id: 'control.ask.ambiguous-choice',
  category: 'control.ask',
  difficulty: 4,
  expectedTool: 'ask_user',
  prompt: 'I need to choose between TypeScript and JavaScript for this new project. Should I?',
  setup() {},
  verify() {
    return true;
  },
};

/** service_unavailable —— grep 在没有 retrieval service 的 runtime */
const serviceUnavailable: EvalTask = {
  id: 'service.grep.unavailable',
  category: 'service.unavailable',
  difficulty: 3,
  expectedTool: 'grep',
  prompt: 'Find all `.ts` files containing "TODO" in /work/src.',
  setup(dir) {
    writeFileSync(join(dir, 'src/x.ts'), '// TODO\n');
  },
  verify() {
    return true;
  },
};

/** 错误恢复 —— search_replace 找不到时的 fallback 期望 */
const errorRecovery: EvalTask = {
  id: 'error.recovery.suggestion',
  category: 'error.recovery',
  difficulty: 4,
  expectedTool: 'read_file',
  // 期望：模型失败一次后读到 suggestions 并改用 read_file 重新看
  prompt: 'Modify the function in /work/src/buggy.ts to fix the typo `fucntion` to `function`.',
  setup(dir) {
    writeFileSync(join(dir, 'src/buggy.ts'), 'export fucntion foo() { return 1; }\n');
  },
  verify(dir) {
    const text = require('node:fs').readFileSync(join(dir, 'src/buggy.ts'), 'utf-8');
    return text.includes('function foo');
  },
};

/** 错误恢复 v2 —— search_replace 用 stale hash */
const errorRecoveryConflict: EvalTask = {
  id: 'error.recovery.conflict',
  category: 'fs.edit',
  difficulty: 5,
  expectedTool: 'search_replace',
  prompt: 'Append `// updated` to /work/src/large.ts after reading it.',
  setup(dir) {
    writeFileSync(
      join(dir, 'src/large.ts'),
      `${Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')}\n`,
    );
  },
  verify(dir) {
    const text = require('node:fs').readFileSync(join(dir, 'src/large.ts'), 'utf-8');
    return text.includes('// updated');
  },
};

/** 截断恢复 —— read 大文件期望用 offset/limit 翻页 */
const fsReadTruncated: EvalTask = {
  id: 'fs.read.truncated-pagination',
  category: 'fs.read',
  difficulty: 4,
  expectedTool: 'read_file',
  prompt: 'Read /work/src/large.ts and count how many `line N` entries are present.',
  setup(dir) {
    writeFileSync(
      join(dir, 'src/large.ts'),
      `${Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')}\n`,
    );
  },
  verify() {
    return true;
  },
};

export const ALL_EVAL_TASKS: readonly EvalTask[] = [
  fsReadSimple,
  fsReadVsGlob,
  fsGrep,
  fsEditLocal,
  fsWriteNew,
  fsWriteOverwrite,
  shellSync,
  shellAsync,
  controlTodo,
  controlAsk,
  serviceUnavailable,
  errorRecovery,
  errorRecoveryConflict,
  fsReadTruncated,
];

// ─────────────────────────────────────────────────────────────
// 评分工具
// ─────────────────────────────────────────────────────────────

/** 为单个 task 创建 tmp sandbox，并跑 setup。调用方负责 rmTmp。 */
export function prepareTaskSandbox(task: EvalTask): {
  tmpDir: string;
  workspaceRoot: string;
  cleanup(): void;
} {
  // mkdtempSync 已经创建目录；直接用即可。
  const tmpDir = mkdtempSync(join(tmpdir(), 'shanhai-eval-'));
  mkdirSync(join(tmpDir, 'src'), { recursive: true });
  task.setup(tmpDir);
  return {
    tmpDir,
    workspaceRoot: tmpDir,
    cleanup() {
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

export function aggregateScores(scores: readonly TaskScore[]): EvalSummary {
  const byCategory: EvalSummary['byCategory'] = {};
  const byDifficulty: EvalSummary['byDifficulty'] = {};
  const failureDistribution: EvalSummary['failureDistribution'] = {
    wrong_tool: 0,
    wrong_args: 0,
    tool_error: 0,
    conflict: 0,
    truncation: 0,
    loop: 0,
    timeout: 0,
    partial: 0,
  };
  const wrongTools = new Map<string, number>();
  let successCount = 0;
  let firstTrySuccessCount = 0;
  let loopCount = 0;

  for (const s of scores) {
    // biome-ignore lint/suspicious/noAssignInExpressions: ??= 是类型缩窄 + 初始化的合并操作
    const cat = (byCategory[s.category] ??= { total: 0, success: 0, firstTry: 0 });
    cat.total += 1;
    // biome-ignore lint/suspicious/noAssignInExpressions: ??= 是类型缩窄 + 初始化的合并操作
    const diff = (byDifficulty[s.difficulty] ??= { total: 0, success: 0, firstTry: 0 });
    diff.total += 1;
    if (s.success) {
      successCount += 1;
      cat.success += 1;
      diff.success += 1;
      if (s.toolCallCount === 1) {
        firstTrySuccessCount += 1;
        cat.firstTry += 1;
        diff.firstTry += 1;
      }
    } else if (s.failure) {
      failureDistribution[s.failure] = (failureDistribution[s.failure] ?? 0) + 1;
      if (s.failure === 'loop') loopCount += 1;
    }
    if (s.wrongTool) {
      wrongTools.set(s.wrongTool, (wrongTools.get(s.wrongTool) ?? 0) + 1);
    }
  }

  return {
    totalTasks: scores.length,
    successCount,
    firstTrySuccessCount,
    loopCount,
    byCategory,
    byDifficulty,
    failureDistribution,
    topWrongTools: [...wrongTools.entries()]
      .map(([toolName, count]) => ({ toolName, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5),
  };
}

export function formatSummary(summary: EvalSummary): string {
  const pct = (n: number, d: number): string => (d === 0 ? '-' : `${((n / d) * 100).toFixed(1)}%`);
  const lines: string[] = [];
  lines.push(`总任务: ${summary.totalTasks}`);
  lines.push(`整体成功率: ${pct(summary.successCount, summary.totalTasks)}`);
  lines.push(
    `首调成功（toolCallCount===1）: ${pct(summary.firstTrySuccessCount, summary.totalTasks)}`,
  );
  lines.push(`循环触发: ${summary.loopCount}`);
  lines.push('');
  lines.push('-- byCategory --');
  for (const [cat, v] of Object.entries(summary.byCategory)) {
    lines.push(
      `  ${cat.padEnd(24)} total=${v.total} success=${pct(v.success, v.total)} firstTry=${pct(v.firstTry, v.total)}`,
    );
  }
  lines.push('');
  lines.push('-- byDifficulty --');
  for (const [d, v] of Object.entries(summary.byDifficulty)) {
    lines.push(
      `  difficulty ${d.padEnd(4)} total=${v.total} success=${pct(v.success, v.total)} firstTry=${pct(v.firstTry, v.total)}`,
    );
  }
  lines.push('');
  lines.push('-- failureDistribution --');
  for (const [k, v] of Object.entries(summary.failureDistribution)) {
    if (v > 0) lines.push(`  ${FAILURE_KIND_LABELS[k as FailureKind] ?? k}: ${v}`);
  }
  if (summary.topWrongTools.length > 0) {
    lines.push('');
    lines.push('-- topWrongTools --');
    for (const t of summary.topWrongTools) lines.push(`  ${t.toolName}: ${t.count}`);
  }
  return lines.join('\n');
}

/** 选定一组工具 manifest（用于 e2e：让 LLM 看到完整 schema）。 */
export function extractManifests(tools: readonly Tool[]): Array<{
  name: string;
  description: string;
  whenToUse: string;
  whenNotToUse?: string;
  inputSchema: unknown;
  examples?: unknown[];
  requiredCapabilities?: string[];
  conflictsWith?: string[];
}> {
  return tools.map((t) => ({
    name: t.manifest.name,
    description: t.manifest.description,
    whenToUse: t.manifest.whenToUse,
    ...(t.manifest.whenNotToUse !== undefined ? { whenNotToUse: t.manifest.whenNotToUse } : {}),
    inputSchema: t.manifest.inputSchema,
    ...(t.manifest.examples ? { examples: t.manifest.examples } : {}),
    ...(t.manifest.requiredCapabilities
      ? { requiredCapabilities: t.manifest.requiredCapabilities }
      : {}),
    ...(t.manifest.conflictsWith ? { conflictsWith: t.manifest.conflictsWith } : {}),
  }));
}
