// ADR-0085 / P2-1：tool-recovery dispatch 表测试
import type { ToolErrorCode } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { PipelineOutput } from '../tools/tool-pipeline.ts';
import { _dispatch, defaultRecoveryHook } from './tool-recovery.ts';

function mkErrorOutput(toolErrorCode: ToolErrorCode): PipelineOutput {
  return {
    status: 'failed',
    error: {
      code: 'E_TOOL_EXECUTION',
      message: `test failure: ${toolErrorCode}`,
      toolErrorCode,
      retryable: false,
    },
    durationMs: 0,
    record: undefined as never,
  };
}

describe('tool-recovery / dispatch table', () => {
  it('covers 6 toolErrorCodes', () => {
    const codes = new Set(_dispatch.map((e) => e.code));
    expect(codes.size).toBeGreaterThanOrEqual(6);
    expect(codes).toContain('precondition_failed');
    expect(codes).toContain('conflict');
    expect(codes).toContain('resource_not_found');
    expect(codes).toContain('invalid_input');
    expect(codes).toContain('timeout');
    expect(codes).toContain('output_truncated');
  });
});

describe('defaultRecoveryHook', () => {
  it('returns null when no toolErrorCode', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'write_file',
        args: { path: '/a' },
        out: { status: 'failed', durationMs: 0, record: undefined as never },
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r).toBeNull();
  });

  it('returns null when code not in dispatch', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'run_command',
        args: { command: 'ls' },
        out: mkErrorOutput('service_unavailable'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r).toBeNull();
  });

  it('returns null when toolName not allowed for code', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'read_file',
        args: { path: '/a' },
        out: mkErrorOutput('timeout'), // timeout only in dispatch for run_command
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r).toBeNull();
  });

  it('handles invalid_input for write_file → text hint', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'write_file',
        args: { path: '/tmp' },
        out: mkErrorOutput('invalid_input'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r).not.toBeNull();
    expect(r?.invoked).toBe(false);
    expect(r?.toolResultText).toContain('auto-recovery');
    expect(r?.toolResultText).toContain('/tmp');
    expect(r?.toolResultText).toContain('regular file');
  });

  it('handles timeout for run_command → text hint', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'run_command',
        args: { command: 'pnpm test' },
        out: mkErrorOutput('timeout'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r).not.toBeNull();
    expect(r?.invoked).toBe(false);
    expect(r?.toolResultText).toContain('timeoutMs');
    expect(r?.toolResultText).toContain('terminal_create');
  });

  it('handles output_truncated for read_file → text hint', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'read_file',
        args: { path: '/big.ts' },
        out: mkErrorOutput('output_truncated'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r).not.toBeNull();
    expect(r?.invoked).toBe(false);
    expect(r?.toolResultText).toContain('offset');
    expect(r?.toolResultText).toContain('limit');
  });

  it('handles output_truncated for grep → narrows pattern hint', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'grep',
        args: { pattern: '.*' },
        out: mkErrorOutput('output_truncated'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r?.toolResultText).toContain('narrower pattern');
  });

  it('handles output_truncated for glob → specific pattern hint', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'glob',
        args: { pattern: '**/*' },
        out: mkErrorOutput('output_truncated'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r?.toolResultText).toContain('more specific pattern');
  });

  it('handles precondition_failed for write_file → no read_tool in map → null', async () => {
    // read_file 不在 tools map 时，recoverEditPrecondition 返 null
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'write_file',
        args: { path: '/x.ts' },
        out: mkErrorOutput('precondition_failed'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    expect(r).toBeNull();
  });

  it('handles conflict for search_replace → same as precondition (need read_file)', async () => {
    const r = await defaultRecoveryHook({
      primary: {
        toolName: 'search_replace',
        args: { path: '/x.ts' },
        out: mkErrorOutput('conflict'),
      },
      tools: new Map(),
      ctx: {} as never,
    });
    // 没有 read_file 工具 → null（与 precondition 行为一致）
    expect(r).toBeNull();
  });

  it('returns null when handler throws (caller no-op)', async () => {
    // invalid_input 的 handler 不调任何工具（pure 函数），应正常返 result
    // 这里测试 dispatch 自身抛错降级：通过 mock
    const orig = _dispatch[3]?.handler; // invalid_input
    if (_dispatch[3]) {
      const originalHandler = _dispatch[3].handler;
      // 临时把 handler 替换为抛错函数
      Object.defineProperty(_dispatch[3], 'handler', {
        value: async () => {
          throw new Error('test boom');
        },
        configurable: true,
        writable: true,
      });
      const r = await defaultRecoveryHook({
        primary: {
          toolName: 'write_file',
          args: { path: '/x' },
          out: mkErrorOutput('invalid_input'),
        },
        tools: new Map(),
        ctx: {} as never,
      });
      // 还原
      Object.defineProperty(_dispatch[3], 'handler', {
        value: originalHandler,
        configurable: true,
        writable: true,
      });
      expect(r).toBeNull();
    } else {
      throw new Error('dispatch entry 3 not found');
    }
    void orig;
  });
});
