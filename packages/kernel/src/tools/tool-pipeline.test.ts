import type { Tool, ToolExecutionContext, ToolProgressEvent } from '@shanhai/contracts';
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

function ctx(signal: AbortSignal, workspaceRoot = '/home/u/workspace'): ToolExecutionContext {
  return {
    sessionId: asSessionId('s1'),
    runId: asRunId('r1'),
    toolCallId: asToolCallId('tc1'),
    workspaceRoot,
    signal,
    services: {} as never,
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
  _validate: (
    i: unknown,
  ) => { ok: true; value: unknown } | { ok: false; error: { message: string } } = (i) => ok(i),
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
    validate: (i) => ok(i),
    execute: run,
    run,
  };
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
});
