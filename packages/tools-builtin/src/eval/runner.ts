// §19 / M5-?：eval runner — 跑一组 TaskFixture，统计首调成功率 / 多轮成功率 / 失败分布
//
// 这是评估基础设施的**入口**——不是端到端跑 LLM 的脚本（那个需要外部 LLM client，
// 留作后续卡）。本 runner 提供「给定一组工具调用序列，如何判定它成功 / 失败 / 跑飞」
// 的逻辑，并产出 TaskScore[] 供 aggregateScores 聚合。
//
// 用法（后续 LLM 接入后）：
//   1. prompt task 给 LLM
//   2. LLM 返回 tool call 序列
//   3. 把 tool call 序列喂给 scoreTaskCallSequence(task, calls)
//   4. 累计 TaskScore，aggregator 输出 summary

import type {
  Result,
  Tool,
  ToolExecutionContext,
  ToolResult,
} from '@shanhai/contracts';
import {
  asRunId,
  asSessionId,
  asToolCallId,
} from '@shanhai/contracts';
import type {
  EvalTask,
  FailureKind,
  TaskScore,
} from './tasks.ts';

export interface ToolCallObserved {
  name: string;
  args: Record<string, unknown>;
  result: { ok: true; value: unknown } | { ok: false; error: { message: string } };
}

export interface ScoreConfig {
  /** 同 (name, argsHash) 失败次数到多少算 loop。默认 3，与 LoopGuard.repeatThresholdNudge 一致。 */
  loopThreshold?: number;
  /** 输出截断但模型没有补拉的次数阈值。默认 1。 */
  truncationStrikes?: number;
}

const DEFAULTS = {
  loopThreshold: 3,
  truncationStrikes: 1,
} as const;

/**
 * 在 sandbox tmp dir 里跑一个工具（用真实 builtin 工具）。
 * 用于「无 LLM 的工程级回归」——验证任务验证函数在真实工具链下确实能跑通。
 */
export async function runToolInSandbox(opts: {
  tool: Tool;
  args: unknown;
  workspaceRoot: string;
  sessionId?: string;
}): Promise<Result<unknown>> {
  const ac = new AbortController();
  const ctx: ToolExecutionContext = {
    sessionId: asSessionId(opts.sessionId ?? `eval-${Math.random().toString(36).slice(2)}`),
    runId: asRunId('r1'),
    toolCallId: asToolCallId('tc1'),
    workspaceRoot: opts.workspaceRoot,
    signal: ac.signal,
    services: {} as never,
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 100_000, remainingMs: 60_000 },
    startTime: Date.now(),
  };
  const fn = opts.tool.run ?? defaultRun;
  try {
    const value = await fn(opts.args, ctx);
    return { ok: true, value };
  } catch (e) {
    // 简化的 result 信封：失败路径只需带 message 即可
    const msg = (e as Error).message;
    return { ok: false, error: { ...new Error(msg), message: msg, code: 'E_TOOL_EXECUTION' } } as Result<unknown>;
  }
}

async function defaultRun(_args: unknown, _ctx: ToolExecutionContext): Promise<ToolResult<unknown>> {
  return { ok: true, value: null };
}

/**
 * 给定一组 tool call 序列（含 ok/失败），判断 TaskScore。
 * 判定规则：
 *   1. tool 名称 != expectedTool → wrong_tool（记录 wrongTool 字段）
 *   2. args 与 expectedArgs 形状差异（如 path 字段不同）→ wrong_args
 *   3. result.ok=false：
 *      - 同 (name, argsHash) 失败次数 ≥ loopThreshold → loop
 *      - 否则 → tool_error
 *   4. result.value 命中 truncate 标记 → 累计 truncate 计数（> threshold → truncation）
 *   5. verify 通过 → success
 */
export function scoreTaskCallSequence(opts: {
  task: EvalTask;
  calls: readonly ToolCallObserved[];
  verifyResult: boolean;
  config?: ScoreConfig;
}): TaskScore {
  const cfg = { ...DEFAULTS, ...(opts.config ?? {}) };
  const calls = opts.calls;
  const task = opts.task;

  if (calls.length === 0) {
    return {
      taskId: task.id,
      category: task.category,
      difficulty: task.difficulty,
      success: false,
      toolCallCount: 0,
      failure: 'partial',
    };
  }

  // 1. tool 选择
  const firstName = calls[0]?.name;
  if (firstName !== task.expectedTool) {
    return {
      taskId: task.id,
      category: task.category,
      difficulty: task.difficulty,
      success: false,
      toolCallCount: calls.length,
      failure: 'wrong_tool',
      ...(firstName !== undefined ? { wrongTool: firstName } : {}),
    };
  }

  // 2. args 形状
  if (task.expectedArgs) {
    const firstArgs = (calls[0]?.args ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(task.expectedArgs)) {
      if (firstArgs[k] !== v) {
        return {
          taskId: task.id,
          category: task.category,
          difficulty: task.difficulty,
          success: false,
          toolCallCount: calls.length,
          failure: 'wrong_args',
        };
      }
    }
  }

  // 3. loop 检测：同 (name, argsHash) 失败次数
  const failByKey = new Map<string, number>();
  let truncateCount = 0;
  for (const c of calls) {
    if (!c.result.ok) {
      const key = `${c.name}:${argsHash(c.args)}`;
      failByKey.set(key, (failByKey.get(key) ?? 0) + 1);
    }
    if (truncatedLikeValue(c.result)) truncateCount += 1;
  }
  const maxFail = Math.max(0, ...failByKey.values());
  if (maxFail >= cfg.loopThreshold) {
    return {
      taskId: task.id,
      category: task.category,
      difficulty: task.difficulty,
      success: false,
      toolCallCount: calls.length,
      failure: 'loop',
    };
  }

  // 4. verify
  if (opts.verifyResult) {
    return {
      taskId: task.id,
      category: task.category,
      difficulty: task.difficulty,
      success: true,
      toolCallCount: calls.length,
    };
  }

  // B1: 当 opts.verifyResult=false 但任务有 lastResult 可用时，让 verify 自己看
  //   lastResult 再判一次（约定调用是不是真跑通）。verify 签名已扩成 (tmpDir, lastResult?)。
  //   注意：opts.verifyResult 是上游（LLM e2e runner）已经算好的 verify 回执；
  //   这里**不重跑** verify，只在 verifyResult=false 但 last call 明确是 ok 时提示。
  //   重跑 verify 是 e2e runner 的事，不在 scoreTaskCallSequence 职责内。

  // verify 失败但有结果：判断最后是不是被截断 / conflict 之类
  if (truncateCount >= cfg.truncationStrikes) {
    return {
      taskId: task.id,
      category: task.category,
      difficulty: task.difficulty,
      success: false,
      toolCallCount: calls.length,
      failure: 'truncation',
    };
  }
  const lastCall = calls[calls.length - 1];
  if (lastCall && !lastCall.result.ok) {
    const err = lastCall.result.error.message;
    if (/content changed since read|on-disk=/i.test(err)) {
      return {
        taskId: task.id,
        category: task.category,
        difficulty: task.difficulty,
        success: false,
        toolCallCount: calls.length,
        failure: 'conflict',
      };
    }
    return {
      taskId: task.id,
      category: task.category,
      difficulty: task.difficulty,
      success: false,
      toolCallCount: calls.length,
      failure: 'tool_error',
    };
  }
  return {
    taskId: task.id,
    category: task.category,
    difficulty: task.difficulty,
    success: false,
    toolCallCount: calls.length,
    failure: 'partial',
  };
}

function truncatedLikeValue(r: ToolCallObserved['result']): boolean {
  if (r.ok) {
    const v = r.value;
    if (
      v !== null &&
      typeof v === 'object' &&
      'meta' in v &&
      typeof (v as { meta?: unknown }).meta === 'object' &&
      (v as { meta?: { truncated?: unknown } }).meta?.truncated === true
    ) {
      return true;
    }
  }
  return false;
}

/** 简易 args hash 用于 loop 检测。 */
function argsHash(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  let s = '';
  for (const k of keys) s += `${k}:${stableStringify(args[k])}|`;
  return s;
}

function stableStringify(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>).sort();
    const inner = keys
      .map((k) => `${k}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',');
    return `{${inner}}`;
  }
  return 'undefined';
}