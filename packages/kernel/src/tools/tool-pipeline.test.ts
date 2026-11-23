import type { Tool, ToolExecutionContext, ToolProgressEvent, ToolResult } from '@shanhai/contracts';
import {
  asCheckpointId,
  asRunId,
  asSessionId,
  asToolCallId,
  err,
  ok,
  ToolValidationError,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './tool-pipeline.ts';

function ctx(
  signal: AbortSignal,
  workspaceRoot = '/home/u/workspace',
  services: Record<string, unknown> = {},
): ToolExecutionContext {
  return {
    sessionId: asSessionId('s1'),
    runId: asRunId('r1'),
    toolCallId: asToolCallId('tc1'),
    workspaceRoot,
    signal,
    services: services as never,
    emit(_ev: ToolProgressEvent) {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 100_000, remainingMs: 60_000 },
    startTime: Date.now(),
  } as ToolExecutionContext;
}

function buildTool(
  name: string,
  permission: 'read' | 'write' | 'execute' | 'destructive',
  run: (input: unknown, ctx: ToolExecutionContext) => Promise<{ ok: true; value: unknown }>,
  validate: (i: unknown) => ToolResult<unknown> = (i) => ok(i),
): Tool {
  return {
    manifest: {
      name,
      version: '1.0.0',
      title: name,
      description: name,
      whenToUse: '',
      inputSchema: { type: 'object' },
      permission,
      cost: { tier: 'low' },
      stages: ['explore'],
      tags: [],
      concurrencySafe: true,
      externalizesResult: false,
      timeoutMs: 30_000,
      retryable: false,
      maxRetries: 0,
      requires: [],
      origin: 'builtin',
      cacheable: false,
      schemaTokens: 0,
    } as Tool['manifest'],
    validate,
    execute: run,
    run,
  };
}

/** buildTool 的失败变体 —— 让 run 返回 ok:false 的 Result。 */
function buildFailingTool(name: string, run: (input: unknown) => Promise<unknown>): Tool {
  const t = buildTool(name, 'read', async () => {
    throw new Error('unreachable');
  });
  return {
    ...t,
    async execute(input, _ctx) {
      return (await run(input)) as { ok: true; value: unknown };
    },
    async run(input, _ctx) {
      return (await run(input)) as { ok: true; value: unknown };
    },
  } as Tool;
}

describe('ToolPipeline', () => {
  it('runs an allow path and produces a succeeded record', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('read_file', 'read', async () => ({ ok: true as const, value: 'hello' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(r.record.status).toBe('succeeded');
    expect(r.record.isError).toBe(false);
  });

  it('strips __view from model value and exposes it as PipelineOutput.view', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('demo', 'read', async () => ({
        ok: true as const,
        value: {
          answer: 42,
          __view: {
            kind: 'keyvalue',
            items: [{ label: 'answer', value: '42' }],
          },
        },
      })),
      args: {},
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(r.value).toEqual({ answer: 42 });
    expect(r.view?.view.kind).toBe('keyvalue');
  });

  it('write_file gets an implicit file view resolved against workspaceRoot', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('write_file', 'write', async () => ({
        ok: true as const,
        value: { bytes: 1, lines: 1, contentHash: 'x', meta: {} },
      })),
      args: { path: 'out/chart.png', content: 'x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(r.view?.view.kind).toBe('image');
    if (r.view?.view.kind === 'image') {
      expect(r.view.view.path.replace(/\\/g, '/')).toContain('home/u/workspace/out/chart.png');
    }
  });

  it('returns validation failure with E_TOOL_VALIDATION', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const t = buildTool(
      'x',
      'read',
      async () => ({ ok: true as const, value: null }),
      () => err(new ToolValidationError({ message: 'bad input' })),
    );
    const r = await p.run({ tool: t, args: {}, ctx: ctx(ac.signal) });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_TOOL_VALIDATION');
  });

  // P1-8：requiredCapabilities 未装配 → 在权限判定前 fail-fast
  it('fails fast when requiredCapabilities is not assembled', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const base = buildTool('todo_write', 'read', async () => ({
      ok: true as const,
      value: null,
    }));
    const t: Tool = {
      ...base,
      manifest: { ...base.manifest, requiredCapabilities: ['working'] },
    };
    const r = await p.run({ tool: t, args: {}, ctx: ctx(ac.signal) });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_TOOL_NOT_FOUND');
    expect(r.error?.toolErrorCode).toBe('service_unavailable');
    expect(r.error?.details?.['requiredCapabilities']).toEqual(['working']);
  });

  it('runs when requiredCapabilities is available', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const base = buildTool('todo_write', 'read', async () => ({ ok: true as const, value: 1 }));
    const t: Tool = {
      ...base,
      manifest: { ...base.manifest, requiredCapabilities: ['working'] },
    };
    const r = await p.run({
      tool: t,
      args: {},
      ctx: ctx(ac.signal, '/home/u/workspace', { working: {} }),
    });
    expect(r.status).toBe('ok');
  });

  it('returns denied when authorization denies', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: false, reason: 'rule' };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('denied');
    expect(r.error?.code).toBe('E_PERMISSION_DENIED');
  });

  it('consults requestPermissionDecision when ask', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'write_file',
              toolName: 'write_file',
              tier: 'write',
              args: {},
              argsSummary: '',
              argsDigest: '',
              riskFactors: [],
              explanation: '',
            },
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      async requestPermissionDecision() {
        return { effect: 'allow', scope: 'once', remembered: false };
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
  });

  it('步骤 4：promptLevel=notice 直接放行，不调用 requestPermissionDecision', async () => {
    let asked = false;
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'run_command',
              toolName: 'run_command',
              tier: 'execute',
              args: {},
            },
            promptLevel: 'notice' as const,
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      async requestPermissionDecision() {
        asked = true;
        return { effect: 'allow', scope: 'once', remembered: false };
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('run_command', 'execute', async () => ({ ok: true as const, value: 'x' })),
      args: { command: 'pnpm add left-pad' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(asked).toBe(false);
  });

  it('P1.5：forcePermissionPrompt=true 时 notice 也走人工决策', async () => {
    let asked = false;
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'write_file',
              toolName: 'write_file',
              tier: 'write',
              args: {},
            },
            promptLevel: 'notice' as const,
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      forcePermissionPrompt: true,
      async requestPermissionDecision() {
        asked = true;
        return { effect: 'allow', scope: 'once', remembered: false };
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(asked).toBe(true);
  });

  it('P1.5：forcePermissionPrompt=true 时 notice 的 deny 生效', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'write_file',
              toolName: 'write_file',
              tier: 'write',
              args: {},
            },
            promptLevel: 'notice' as const,
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      forcePermissionPrompt: true,
      async requestPermissionDecision() {
        return { effect: 'deny', scope: 'once', remembered: false, reason: 'denied by user' };
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('denied');
    expect(r.error?.code).toBe('E_PERMISSION_DENIED');
  });

  it('步骤 4：promptLevel=modal 仍走人工决策', async () => {
    let asked = false;
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'run_command',
              toolName: 'run_command',
              tier: 'execute',
              args: {},
            },
            promptLevel: 'modal' as const,
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      async requestPermissionDecision() {
        asked = true;
        return { effect: 'allow', scope: 'once', remembered: false };
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('run_command', 'execute', async () => ({ ok: true as const, value: 'x' })),
      args: { command: 'sudo rm -rf /' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(asked).toBe(true);
  });

  it('步骤 1：manifest.effects 透传给 authorize', async () => {
    const effects = [{ kind: 'in_process' as const, scope: 'workspace' as const }];
    let seen: unknown;
    const p = new ToolPipeline({
      authorize: {
        async authorize(req) {
          seen = req.detail.effects;
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const tool = buildTool('memory_write', 'write', async () => ({
      ok: true as const,
      value: 'x',
    }));
    tool.manifest.effects = effects;
    const r = await p.run({ tool, args: { text: 'x' }, ctx: ctx(ac.signal) });
    expect(r.status).toBe('ok');
    expect(seen).toEqual(effects);
  });

  it('remembers allow_session decisions through rememberPermission', async () => {
    const remembered: Array<{ tool: string; scope: string }> = [];
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'write_file',
              toolName: 'write_file',
              tier: 'write',
              args: {},
            },
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      async requestPermissionDecision() {
        return { effect: 'allow', scope: 'session', remembered: true };
      },
      rememberPermission(detail, decision) {
        remembered.push({ tool: detail.toolName, scope: decision.scope });
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(remembered).toEqual([{ tool: 'write_file', scope: 'session' }]);
  });

  it('maps permission timeout to E_PERMISSION_TIMEOUT (not a user denial)', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'run_command',
              toolName: 'run_command',
              tier: 'execute',
              args: { command: 'pnpm test' },
            },
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      async requestPermissionDecision() {
        return {
          effect: 'deny',
          scope: 'once',
          remembered: false,
          reason: 'permission request timed out — denied by default',
        };
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('run_command', 'execute', async () => ({ ok: true as const, value: 'x' })),
      args: { command: 'pnpm test' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('denied');
    expect(r.error?.code).toBe('E_PERMISSION_TIMEOUT');
    // §permission-timeout-loop：超时不是明确拒绝 —— 必须给模型可执行的下一步，
    //   且不能再把 suggestedTool 指回 ask_user（否则模型把同一问题再问一遍，
    //   用户看不到权限弹窗只看到 ask_user，形成自激循环）。
    expect(r.error?.retryable).toBe(true);
    expect(r.error?.suggestedTool).toBe('run_command');
    expect(r.error?.humanHint).toContain('Re-run the same tool once');
  });

  it('never remembers critical requiresReview decisions', async () => {
    const remembered: string[] = [];
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            requiresReview: true,
            request: {
              tool: 'run_command',
              toolName: 'run_command',
              tier: 'execute',
              args: {},
              requiresReview: true,
            },
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      async requestPermissionDecision() {
        return { effect: 'allow', scope: 'project', remembered: true };
      },
      rememberPermission(detail) {
        remembered.push(detail.toolName);
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('run_command', 'execute', async () => ({ ok: true as const, value: 'x' })),
      args: { command: 'node x.js' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(remembered).toEqual([]);
  });

  it('respects user deny during ask', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return {
            allowed: 'ask',
            request: {
              tool: 'x',
              toolName: 'x',
              tier: 'write',
              args: {},
              argsSummary: '',
              argsDigest: '',
              riskFactors: [],
              explanation: '',
            },
          };
        },
      },
      snapshot: makeNoopSnapshot(),
      async requestPermissionDecision() {
        return { effect: 'deny', scope: 'once', remembered: false };
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('x', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('denied');
  });

  it('aborts on signal', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 5);
    const r = await p.run({
      tool: buildTool('slow', 'read', async () => {
        await new Promise((res) => setTimeout(res, 200));
        return { ok: true as const, value: 'late' };
      }),
      args: {},
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_TOOL_ABORTED');
  });

  it('captures snapshot for write tool when ready', async () => {
    let captured = false;
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: {
        backend: 'file_backup',
        async isReady() {
          return true;
        },
        async capture(_reason, _targets) {
          captured = true;
          return asCheckpointId('ckp_1');
        },
        async list() {
          return [];
        },
        async diff() {
          return [];
        },
        async restore() {
          return {
            checkpointId: asCheckpointId('ckp_1'),
            restoredPaths: [],
            failedPaths: [],
            dryRun: false,
          };
        },
      },
    });
    const ac = new AbortController();
    const r = await p.run({
      tool: buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(captured).toBe(true);
    expect(r.snapshotId).toBe('ckp_1');
  });

  it('skips snapshot when backend is not ready', async () => {
    let called = false;
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: {
        backend: 'disabled',
        async isReady() {
          return false;
        },
        async capture() {
          called = true;
          return asCheckpointId('x');
        },
        async list() {
          return [];
        },
        async diff() {
          return [];
        },
        async restore() {
          return {
            checkpointId: asCheckpointId('x'),
            restoredPaths: [],
            failedPaths: [],
            dryRun: false,
          };
        },
      },
    });
    const ac = new AbortController();
    await p.run({
      tool: buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' })),
      args: { path: '/tmp/x' },
      ctx: ctx(ac.signal),
    });
    expect(called).toBe(false);
  });

  it('externalizes large string results when externalizesResult=true', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
      async artifactWriter(_c, content) {
        return {
          artifactId: 'art1',
          uri: 'artifact://art1',
          preview: content.slice(0, 12),
          summary: `${content.length}b`,
          totalBytes: content.length,
        };
      },
    });
    const ac = new AbortController();
    const t = buildTool('big', 'read', async () => ({
      ok: true as const,
      value: 'x'.repeat(20_000),
    }));
    (t.manifest as { externalizesResult?: boolean }).externalizesResult = true;
    const r = await p.run({ tool: t, args: {}, ctx: ctx(ac.signal) });
    expect(r.artifactRef?.artifactId).toBe('art1');
    expect(r.record.resultKind).toBe('externalized');
  });

  it('externalizes object results by serializing them', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
      async artifactWriter(_c, content) {
        return {
          externalized: true as const,
          artifactId: 'art-obj',
          uri: 'artifact://art-obj',
          preview: content.slice(0, 12),
          summary: `${content.length}b`,
          totalBytes: content.length,
        };
      },
    });
    const ac = new AbortController();
    const t = buildTool('git_diff', 'read', async () => ({
      ok: true as const,
      value: { files: ['a.ts'], unifiedDiff: 'x'.repeat(20_000), truncated: true },
    }));
    (t.manifest as { externalizesResult?: boolean }).externalizesResult = true;
    const r = await p.run({ tool: t, args: {}, ctx: ctx(ac.signal) });
    expect(r.artifactRef?.artifactId).toBe('art-obj');
    expect(r.record.resultKind).toBe('externalized');
  });

  it('keeps results inline when the writer declines externalization', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
      async artifactWriter() {
        return { externalized: false as const };
      },
    });
    const ac = new AbortController();
    const t = buildTool('git_diff', 'read', async () => ({
      ok: true as const,
      value: 'small output',
    }));
    (t.manifest as { externalizesResult?: boolean }).externalizesResult = true;
    const r = await p.run({ tool: t, args: {}, ctx: ctx(ac.signal) });
    expect(r.artifactRef).toBeUndefined();
    expect(r.record.resultKind).toBe('inline');
  });

  it('invokes hooks before and after', async () => {
    const calls: string[] = [];
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
      hooks: {
        async before() {
          calls.push('before');
        },
        async after() {
          calls.push('after');
        },
      },
    });
    const ac = new AbortController();
    await p.run({
      tool: buildTool('read_file', 'read', async () => ({ ok: true as const, value: 'x' })),
      args: {},
      ctx: ctx(ac.signal),
    });
    expect(calls).toEqual(['before', 'after']);
  });

  // §19 M5-?：工具在 error.details.toolError 注入 ToolErrorPayload 时，
  //   pipeline 把它提到顶层 PipelineOutput.error（不再丢失 nextAction /
  //   suggestedTool / toolErrorCode）。
  it('extracts toolError payload from failed tool result and surfaces it', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    // 模拟 tools-builtin 失败路径：ShanhaiError 子类 + details.toolError 注入
    //   ToolErrorPayload（见 packages/contracts/src/errors/shanhai-error.ts）。
    const t = buildFailingTool('read_file', async () => ({
      ok: false as const,
      error: Object.assign(new Error('not found: /x.ts'), {
        name: 'ToolExecutionError',
        code: 'E_TOOL_EXECUTION',
        details: {
          toolError: {
            toolErrorCode: 'resource_not_found',
            message: 'not found: /x.ts',
            retryable: false,
            nextAction: 'Run list_dir or glob to verify',
            suggestedTool: 'list_dir',
          },
        },
      }),
    }));
    const r = await p.run({ tool: t, args: { path: '/x.ts' }, ctx: ctx(ac.signal) });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_TOOL_EXECUTION');
    expect(r.error?.toolErrorCode).toBe('resource_not_found');
    expect(r.error?.nextAction).toBe('Run list_dir or glob to verify');
    expect(r.error?.suggestedTool).toBe('list_dir');
    expect(r.error?.retryable).toBe(false);
  });

  // 工具抛异常（同步 throw）时不会注入 toolError；仍以 E_TOOL_EXECUTION 失败收尾。
  it('handles synchronous tool throws without toolError gracefully', async () => {
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const executeImpl = (): Promise<{ ok: true; value: unknown }> => {
      throw new Error('boom');
    };
    const t = buildTool('broken', 'read', executeImpl);
    const r = await p.run({ tool: t, args: {}, ctx: ctx(ac.signal) });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('E_TOOL_EXECUTION');
    expect(r.error?.toolErrorCode).toBeUndefined();
  });
});

describe('ToolPipeline args normalization', () => {
  it('unpacks a __raw envelope before validate and execute', async () => {
    let seen: unknown = null;
    const tool = buildTool(
      'run_command',
      'execute',
      async (input) => ({ ok: true as const, value: input }),
      (input) => {
        seen = input;
        const candidate = input as { command?: unknown };
        return typeof candidate?.command === 'string'
          ? ok(candidate)
          : err(new ToolValidationError({ message: 'command required' }));
      },
    );
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const ac = new AbortController();
    const r = await p.run({
      tool,
      args: { __raw: '{"command":"ls -la"}' },
      ctx: ctx(ac.signal),
    });
    expect(r.status).toBe('ok');
    expect(seen).toEqual({ command: 'ls -la' });
    expect(r.record.args).toEqual({ command: 'ls -la' });
  });
});

describe('ToolPipeline preWriteBarrier', () => {
  function makeBarrierPipeline(): {
    p: ToolPipeline;
    calls: Array<{ toolName: string; effects?: unknown }>;
  } {
    const calls: Array<{ toolName: string; effects?: unknown }> = [];
    const p = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
      preWriteBarrier: {
        async beforeWrite(input) {
          calls.push({ toolName: input.toolName, effects: input.effects });
          return { ok: true };
        },
      },
    });
    return { p, calls };
  }

  it('effects 全是 in_process（memory_* 等）→ 不触发写前栅栏', async () => {
    const { p, calls } = makeBarrierPipeline();
    const ac = new AbortController();
    const tool = buildTool('memory_write', 'write', async () => ({ ok: true as const, value: 'x' }));
    tool.manifest.effects = [{ kind: 'in_process', scope: 'workspace' }];
    const r = await p.run({ tool, args: { text: 'x' }, ctx: ctx(ac.signal) });
    expect(r.status).toBe('ok');
    // 内存/DB 写入不动工作区 → 不该产生任何快照
    expect(calls).toEqual([]);
  });

  it('普通 write 工具 → 触发写前栅栏，并把 effects 透传下去', async () => {
    const { p, calls } = makeBarrierPipeline();
    const ac = new AbortController();
    const tool = buildTool('write_file', 'write', async () => ({ ok: true as const, value: 'x' }));
    const r = await p.run({ tool, args: { path: '/tmp/x' }, ctx: ctx(ac.signal) });
    expect(r.status).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.toolName).toBe('write_file');
  });

  it('effects 混合 in_process 与 write → 仍然触发写前栅栏', async () => {
    const { p, calls } = makeBarrierPipeline();
    const ac = new AbortController();
    const tool = buildTool('mixed', 'write', async () => ({ ok: true as const, value: 'x' }));
    tool.manifest.effects = [
      { kind: 'in_process', scope: 'workspace' },
      { kind: 'write', scope: 'workspace', path: '$workspace/a.txt' },
    ];
    const r = await p.run({ tool, args: {}, ctx: ctx(ac.signal) });
    expect(r.status).toBe('ok');
    expect(calls).toHaveLength(1);
  });
});
