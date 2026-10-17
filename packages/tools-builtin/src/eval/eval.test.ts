// §19 / M5-?：eval 基础设施的单元测试 —— 验证 tasks / runner / aggregator 的核心逻辑
//
// 不依赖 LLM；只用预置的 tool call 序列驱动 scoreTaskCallSequence 判定。

import { afterEach, describe, expect, it } from 'vitest';
import { scoreTaskCallSequence } from './runner.ts';
import {
  ALL_EVAL_TASKS,
  aggregateScores,
  type FailureKind,
  formatSummary,
  prepareTaskSandbox,
} from './tasks.ts';

const sandboxCleanup: Array<() => void> = [];
afterEach(() => {
  while (sandboxCleanup.length > 0) {
    const fn = sandboxCleanup.pop();
    try {
      fn?.();
    } catch {
      /* §0.1 硬规则 10：清理失败不应当影响后续测试 */
    }
  }
});

function useSandbox(task = ALL_EVAL_TASKS[0]!) {
  const sb = prepareTaskSandbox(task);
  sandboxCleanup.push(sb.cleanup);
  return sb;
}

describe('eval/tasks fixtures', () => {
  it('contains at least 12 tasks covering all categories', () => {
    expect(ALL_EVAL_TASKS.length).toBeGreaterThanOrEqual(12);
    const cats = new Set(ALL_EVAL_TASKS.map((t) => t.category));
    expect(cats.size).toBeGreaterThanOrEqual(7);
  });

  it('each task has id / category / difficulty / prompt / expectedTool / verify', () => {
    for (const t of ALL_EVAL_TASKS) {
      expect(t.id).toMatch(/^[a-z]+\.[a-z-]+\.[a-z-]+$/);
      expect(t.difficulty).toBeGreaterThanOrEqual(1);
      expect(t.difficulty).toBeLessThanOrEqual(5);
      expect(t.prompt.length).toBeGreaterThan(10);
      expect(t.expectedTool).toMatch(/^[a-z_]+$/);
      expect(typeof t.verify).toBe('function');
    }
  });

  it('sandbox setup + cleanup round-trips for tasks where verify reads post-setup state', () => {
    // 「模型要创建文件」类任务的 verify 依赖 LLM 行为，setup 阶段不会落地。
    // 这里只覆盖 verify 只读取（不依赖 LLM 写入）的任务。
    // 「写入类」任务的 verify 在模型执行后才通过；setup 阶段不应通过 verify。
    const writeThenVerifyTasks = new Set([
      'fs.write.new-file',
      'fs.edit.local-replace',
      'fs.write.overwrite-needs-read',
      'error.recovery.suggestion',
      'error.recovery.conflict',
    ]);
    const readOnlyVerifyTasks = ALL_EVAL_TASKS.filter((t) => !writeThenVerifyTasks.has(t.id));
    for (const task of readOnlyVerifyTasks) {
      const sb = prepareTaskSandbox(task);
      try {
        const ok = task.verify(sb.workspaceRoot);
        if (!ok) {
          throw new Error(`task ${task.id} verify returned false after setup`);
        }
      } finally {
        sb.cleanup();
      }
    }
  });
});

describe('eval/runner scoreTaskCallSequence', () => {
  it('marks wrong_tool when name != expectedTool', () => {
    const t = ALL_EVAL_TASKS.find((x) => x.id === 'fs.read.simple')!;
    const _sb = useSandbox(t);
    const score = scoreTaskCallSequence({
      task: t,
      verifyResult: false,
      calls: [
        { name: 'glob', args: { pattern: '**/*' }, result: { ok: true, value: { files: [] } } },
      ],
    });
    expect(score.success).toBe(false);
    expect(score.failure).toBe('wrong_tool');
    expect(score.wrongTool).toBe('glob');
  });

  it('marks success when tool + args + verify all pass', () => {
    const t = ALL_EVAL_TASKS.find((x) => x.id === 'fs.read.simple')!;
    const score = scoreTaskCallSequence({
      task: t,
      verifyResult: true,
      calls: [
        {
          name: 'read_file',
          args: { path: '/work/src/util.ts' },
          result: { ok: true, value: { content: 'x' } },
        },
      ],
    });
    expect(score.success).toBe(true);
    expect(score.toolCallCount).toBe(1);
  });

  it('detects loop: same (name, argsHash) failing 3+ times', () => {
    const t = ALL_EVAL_TASKS.find((x) => x.id === 'fs.read.simple')!;
    const failedCall = {
      name: 'read_file',
      args: { path: '/work/src/util.ts' },
      result: { ok: false as const, error: { message: 'offline' } },
    };
    const score = scoreTaskCallSequence({
      task: t,
      verifyResult: false,
      calls: [failedCall, failedCall, failedCall, failedCall],
    });
    expect(score.failure).toBe('loop');
  });

  it('marks conflict when last call message contains "on-disk="', () => {
    const t = ALL_EVAL_TASKS.find((x) => x.id === 'fs.write.overwrite-needs-read')!;
    const score = scoreTaskCallSequence({
      task: t,
      verifyResult: false,
      calls: [
        {
          name: 'write_file',
          args: { path: '/work/src/existing.ts', content: 'x' },
          result: {
            ok: false,
            error: { message: 'content changed since read (expected=A, on-disk=B)' },
          },
        },
      ],
    });
    expect(score.failure).toBe('conflict');
  });

  it('counts truncated=true meta as truncation signal', () => {
    const t = ALL_EVAL_TASKS.find((x) => x.id === 'fs.read.truncated-pagination')!;
    const truncatedResult = {
      ok: true as const,
      value: { content: 'x', meta: { truncated: true, totalItems: 5000, returnedItems: 2000 } },
    };
    // 第一步调 read 看到 truncated 但没有翻页补拉 → 应判 truncation
    const score = scoreTaskCallSequence({
      task: t,
      verifyResult: false,
      calls: [{ name: 'read_file', args: { path: '/work/src/large.ts' }, result: truncatedResult }],
    });
    expect(score.failure).toBe('truncation');
  });

  it('marks wrong_args when expectedArgs does not match', () => {
    const t = ALL_EVAL_TASKS.find((x) => x.id === 'fs.write.overwrite-needs-read')!;
    const score = scoreTaskCallSequence({
      task: t,
      verifyResult: false,
      calls: [
        {
          name: 'write_file',
          args: { path: '/work/src/WRONG.ts', content: 'x' },
          result: { ok: true, value: null },
        },
      ],
    });
    expect(score.failure).toBe('wrong_args');
  });
});

describe('eval/aggregateScores + formatSummary', () => {
  it('aggregates a synthetic batch into summary buckets', () => {
    const scores = [
      // cat=fs.read: 2 success (1 first-try + 1 multi-call), 1 wrong_tool
      // cat=fs.write: 1 success first-try, 1 conflict
      {
        taskId: 'fs.read.simple',
        category: 'fs.read' as const,
        difficulty: 1 as const,
        success: true,
        toolCallCount: 1,
      },
      {
        taskId: 'fs.read.large',
        category: 'fs.read' as const,
        difficulty: 4 as const,
        success: true,
        toolCallCount: 3,
      },
      {
        taskId: 'fs.read.wrong',
        category: 'fs.read' as const,
        difficulty: 1 as const,
        success: false,
        toolCallCount: 2,
        failure: 'wrong_tool' as FailureKind,
        wrongTool: 'run_command',
      },
      {
        taskId: 'fs.write.new',
        category: 'fs.write' as const,
        difficulty: 1 as const,
        success: true,
        toolCallCount: 1,
      },
      {
        taskId: 'fs.write.conflict',
        category: 'fs.write' as const,
        difficulty: 3 as const,
        success: false,
        toolCallCount: 1,
        failure: 'conflict' as FailureKind,
      },
    ];
    const summary = aggregateScores(scores);
    expect(summary.totalTasks).toBe(5);
    expect(summary.successCount).toBe(3);
    expect(summary.firstTrySuccessCount).toBe(2);
    expect(summary.failureDistribution.wrong_tool).toBe(1);
    expect(summary.failureDistribution.conflict).toBe(1);
    expect(summary.topWrongTools[0]).toEqual({ toolName: 'run_command', count: 1 });
    expect(summary.byCategory['fs.read']?.total).toBe(3);
    expect(summary.byCategory['fs.write']?.total).toBe(2);
    expect(summary.byDifficulty[1]?.total).toBe(3);
    expect(summary.byDifficulty[4]?.total).toBe(1);
    const text = formatSummary(summary);
    expect(text).toContain('总任务: 5');
    expect(text).toContain('整体成功率: 60.0%');
    expect(text).toContain('首调成功');
    expect(text).toContain('-- byCategory --');
    expect(text).toContain('-- byDifficulty --');
  });

  it('handles all-failure batch with zero success', () => {
    const summary = aggregateScores([
      {
        taskId: 'a',
        category: 'fs.read' as const,
        difficulty: 1 as const,
        success: false,
        toolCallCount: 4,
        failure: 'loop' as FailureKind,
      },
      {
        taskId: 'b',
        category: 'fs.read' as const,
        difficulty: 1 as const,
        success: false,
        toolCallCount: 2,
        failure: 'tool_error' as FailureKind,
      },
    ]);
    expect(summary.successCount).toBe(0);
    expect(summary.firstTrySuccessCount).toBe(0);
    expect(summary.loopCount).toBe(1);
    expect(summary.failureDistribution.loop).toBe(1);
    expect(summary.failureDistribution.tool_error).toBe(1);
  });
});
