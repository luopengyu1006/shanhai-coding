// §human-input regression：ToolPipeline.run 走 defaultRun 路径时必须真调 tool.execute。
//   修前 defaultRun 是空函数，return undefined，导致 ask_user 工具的 ctx.requestPermission
//   永远不被 await，runLoop 不会真挂起等 UI 答案。
//   本测试：构造一个只实现 validate/execute 的 tool（不写 run），验证 execute 真被调。

import type { Tool, ToolExecutionContext } from '@shanhai/contracts';
import {
  asRunId,
  asSessionId,
  asToolCallId,
  err,
  ok,
  ToolValidationError,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './tool-pipeline.ts';

function ctx(signal: AbortSignal): ToolExecutionContext {
  return {
    sessionId: asSessionId('s1'),
    runId: asRunId('r1'),
    toolCallId: asToolCallId('tc1'),
    workspaceRoot: '/home/u/workspace',
    signal,
    services: {} as never,
    emit: () => undefined,
    requestPermission: async () => ({ effect: 'allow' }),
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 100_000, remainingMs: 60_000 },
    startTime: Date.now(),
  };
}

describe('ToolPipeline §human-input defaultRun 路径', () => {
  it('只实现 execute 的 tool：execute 真被调，return value 真返回', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    let executeCalled = 0;
    const tool: Tool<{ q: string }, { echoed: string }> = {
      manifest: {
        name: 'echo',
        version: '1.0.0',
        title: 'echo',
        description: 'echo test',
        whenToUse: 'test',
        inputSchema: { type: 'object' },
        permission: 'read',
        cost: { tier: 'low' },
        stages: ['implement'],
        tags: [],
        concurrencySafe: true,
        externalizesResult: false,
        timeoutMs: 30_000,
        retryable: false,
        maxRetries: 0,
        requires: [],
        origin: 'builtin',
        cacheable: false,
        schemaTokens: 100 as never,
      },
      validate(input) {
        if (!input || typeof input !== 'object') {
          return err(new ToolValidationError({ message: 'bad input' }));
        }
        return ok({ q: String((input as { q: unknown }).q ?? '') });
      },
      async execute(input) {
        executeCalled += 1;
        return ok({ echoed: input.q });
      },
      // 注意：没写 run —— 走 defaultRun 路径
    };

    const ac = new AbortController();
    const r = await p.run({
      tool,
      args: { q: 'hello' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(executeCalled).toBe(1);
    // §human-input 关键：execute 真的被 await；它的 return value 真的进了 pipeline output
    if (r.status === 'ok') expect((r.value as { echoed: string }).echoed).toBe('hello');
  });

  it('execute 抛错时 pipeline 走到 E_TOOL_EXECUTION 而非 silent undefined', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const tool: Tool<{ q: string }, never> = {
      manifest: {
        name: 'boom',
        version: '1.0.0',
        title: 'boom',
        description: 'throw test',
        whenToUse: 'test',
        inputSchema: { type: 'object' },
        permission: 'read',
        cost: { tier: 'low' },
        stages: ['implement'],
        tags: [],
        concurrencySafe: true,
        externalizesResult: false,
        timeoutMs: 30_000,
        retryable: false,
        maxRetries: 0,
        requires: [],
        origin: 'builtin',
        cacheable: false,
        schemaTokens: 100 as never,
      },
      validate: (i) => ok({ q: String((i as { q?: unknown })?.q ?? '') }),
      async execute() {
        throw new Error('boom-test');
      },
    };
    const ac = new AbortController();
    const r = await p.run({ tool, args: { q: 'x' }, ctx: ctx(ac.signal) });
    expect(r.status).toBe('failed');
  });
});
