// §19 M5-?：tool-recovery 单元测试 —— 验证 auto-recovery hook 在各种失败模式下的行为

import type { Tool, ToolExecutionContext } from '@shanhai/contracts';
import type { PipelineOutput } from '../tools/tool-pipeline.ts';
import { describe, expect, it } from 'vitest';
import {
  composeToolResultText,
  defaultRecoveryHook,
} from './tool-recovery.ts';

function makeTool(name: string, run: (input: unknown) => Promise<unknown>): Tool {
  const t: Tool = {
    manifest: {
      name,
      version: '1.0.0',
      title: name,
      description: '',
      whenToUse: '',
      inputSchema: { type: 'object' },
      permission: 'read',
      cost: { tier: 'low' },
      stages: ['explore'],
      tags: [],
      concurrencySafe: true,
      externalizesResult: false,
      timeoutMs: 1000,
      retryable: false,
      maxRetries: 0,
      requires: [],
      origin: 'builtin',
      cacheable: false,
      schemaTokens: 0 as never,
    },
    validate: () => ({ ok: true, value: {} }),
    async execute(input: unknown) {
      return (await run(input)) as { ok: true; value: unknown };
    },
    async run(input: unknown) {
      return (await run(input)) as { ok: true; value: unknown };
    },
  };
  return t;
}

function failingOut(toolErrorCode: string, message: string): PipelineOutput {
  return {
    status: 'failed',
    error: {
      code: 'E_TOOL_EXECUTION',
      message,
      toolErrorCode: toolErrorCode as never,
      retryable: false,
    },
    durationMs: 1,
    record: {
      id: 'tc' as never,
      sessionId: 's' as never,
      runId: 'r' as never,
      name: 'write_file',
      args: {},
      argsHash: 'h',
      tier: 'write',
      status: 'failed',
      isError: true,
      durationMs: 1,
      createdAt: '0',
      completedAt: '0',
    },
  };
}

function stubCtx(): ToolExecutionContext {
  const ac = new AbortController();
  return {
    sessionId: 's' as never,
    runId: 'r' as never,
    toolCallId: 'tc' as never,
    workspaceRoot: '/tmp',
    signal: ac.signal,
    services: {} as never,
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 0, remainingMs: 0 },
    startTime: 0,
  };
}

describe('tool-recovery defaultRecoveryHook', () => {
  it('returns null when toolErrorCode is not precondition_failed', async () => {
    const tools = new Map<string, Tool>();
    const r = await defaultRecoveryHook({
      primary: { toolName: 'write_file', args: { path: '/x' }, out: failingOut('service_unavailable', 'x') },
      tools,
      ctx: stubCtx(),
    });
    expect(r).toBeNull();
  });

  it('returns null when primary tool is not in the write family', async () => {
    const r = await defaultRecoveryHook({
      primary: { toolName: 'list_dir', args: { path: '/x' }, out: failingOut('precondition_failed', 'x') },
      tools: new Map(),
      ctx: stubCtx(),
    });
    expect(r).toBeNull();
  });

  it('returns null when path arg is missing', async () => {
    const tools = new Map<string, Tool>([['read_file', makeTool('read_file', async () => ({ content: 'x' }))]]);
    const r = await defaultRecoveryHook({
      primary: { toolName: 'write_file', args: {}, out: failingOut('precondition_failed', 'x') },
      tools,
      ctx: stubCtx(),
    });
    expect(r).toBeNull();
  });

  it('returns null when read_file tool is not available', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'write_file',
        args: { path: '/x' },
        out: failingOut('precondition_failed', 'x'),
      },
      tools: new Map(),
      ctx: stubCtx(),
    });
    expect(r).toBeNull();
  });

  it('returns recovery text with read_file preview when precondition_failed', async () => {
    const tools = new Map<string, Tool>([
      [
        'read_file',
        makeTool('read_file', async () => ({ content: 'export const x = 1;\n', meta: { truncated: false } })),
      ],
    ]);
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'write_file',
        args: { path: '/x' },
        out: failingOut('precondition_failed', 'must read_file first'),
      },
      tools,
      ctx: stubCtx(),
    });
    expect(r).not.toBeNull();
    expect(r?.invoked).toBe(true);
    expect(r?.toolResultText).toContain('auto-recovery');
    expect(r?.toolResultText).toContain('export const x = 1');
    expect(r?.toolResultText).toContain('pre-fetched');
  });

  it('truncates large read_file content in preview (4 KiB cap)', async () => {
    const big = 'x'.repeat(8000);
    const tools = new Map<string, Tool>([
      [
        'read_file',
        makeTool('read_file', async () => ({ content: big, meta: { truncated: false } })),
      ],
    ]);
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'search_replace',
        args: { path: '/x' },
        out: failingOut('precondition_failed', 'x'),
      },
      tools,
      ctx: stubCtx(),
    });
    expect(r).not.toBeNull();
    // 验证 preview 包含「truncated」提示，避免大文件污染 context
    expect(r?.toolResultText).toMatch(/truncated/);
  });

  it('reports failure when read_file itself throws', async () => {
    const tools = new Map<string, Tool>([
      [
        'read_file',
        makeTool('read_file', async () => {
          throw new Error('disk error');
        }),
      ],
    ]);
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'write_file',
        args: { path: '/x' },
        out: failingOut('precondition_failed', 'x'),
      },
      tools,
      ctx: stubCtx(),
    });
    expect(r).not.toBeNull();
    expect(r?.toolResultText).toContain('failed');
    expect(r?.toolResultText).toContain('disk error');
  });
});

describe('tool-recovery defaultRecoveryHook — recoverReadFileNotFound', () => {
  it('runs list_dir on parent path when read_file fails with resource_not_found', async () => {
    let listDirCalledWith: unknown = null;
    const tools = new Map<string, Tool>([
      [
        'list_dir',
        makeTool('list_dir', async (input) => {
          listDirCalledWith = input;
          return {
            entries: [
              { path: '/x/vitest.config.ts', type: 'file' },
              { path: '/x/package.json', type: 'file' },
            ],
          };
        }),
      ],
    ]);
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'read_file',
        args: { path: '/x/vites.conf.ts' },
        out: failingOut('resource_not_found', 'file not found: /x/vites.conf.ts'),
      },
      tools,
      ctx: stubCtx(),
    });
    expect(r).not.toBeNull();
    expect(r?.invoked).toBe(true);
    expect(r?.toolResultText).toContain('auto-recovery');
    expect(r?.toolResultText).toContain('Directory listing of');
    expect(r?.toolResultText).toContain('vitest.config.ts');
    expect((listDirCalledWith as { path?: string })?.path).toBe('/x');
  });

  it('returns null when tool is not read_file / file_info', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'list_dir',
        args: { path: '/x' },
        out: failingOut('resource_not_found', 'no entry'),
      },
      tools: new Map(),
      ctx: stubCtx(),
    });
    expect(r).toBeNull();
  });

  it('returns null when path arg is missing', async () => {
    const tools = new Map<string, Tool>([['list_dir', makeTool('list_dir', async () => ({}))]]);
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'read_file',
        args: {},
        out: failingOut('resource_not_found', 'no path'),
      },
      tools,
      ctx: stubCtx(),
    });
    expect(r).toBeNull();
  });

  it('limits directory listing to 20 entries (avoids context blow-up)', async () => {
    const big = Array.from({ length: 50 }, (_, i) => ({
      path: `/x/file${i}.ts`,
      type: 'file' as const,
    }));
    const tools = new Map<string, Tool>([
      ['list_dir', makeTool('list_dir', async () => ({ entries: big }))],
    ]);
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'read_file',
        args: { path: '/x/missing.ts' },
        out: failingOut('resource_not_found', 'no'),
      },
      tools,
      ctx: stubCtx(),
    });
    expect(r).not.toBeNull();
    const listed = r!.toolResultText.match(/\/x\/file\d+\.ts/g) ?? [];
    expect(listed.length).toBeLessThanOrEqual(20);
  });
});

describe('composeToolResultText', () => {
  it('returns baseText when no recovery', () => {
    expect(composeToolResultText({ primaryText: '[tool failed] X', recovery: null })).toBe(
      '[tool failed] X',
    );
  });

  it('returns baseText when recovery was not invoked', () => {
    expect(
      composeToolResultText({
        primaryText: '[tool failed] X',
        recovery: { invoked: false, summary: '', toolResultText: '[ignored]' },
      }),
    ).toBe('[tool failed] X');
  });

  it('concatenates baseText + recoveryText when invoked', () => {
    expect(
      composeToolResultText({
        primaryText: '[tool failed] precondition_failed',
        recovery: {
          invoked: true,
          summary: 'auto-read',
          toolResultText: '\n[auto-recovery] ...',
        },
      }),
    ).toBe('[tool failed] precondition_failed\n[auto-recovery] ...');
  });
});