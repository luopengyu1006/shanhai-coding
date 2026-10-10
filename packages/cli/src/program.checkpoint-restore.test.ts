/**
 * §19 M5-04 CLI wiring 单元 / 集成测试
 *
 * 覆盖：
 *   - tryParseRestoreResult 的 Result<T> 信封解析边界
 *   - handleCheckpointRestoreCompleted 的「checkpoint_restore.executed=true → onCheckpointRestore」
 *     触发链路 + executed=false 不触发 + 其它工具不触发 + 异常不阻塞
 */
import type { AgentEvent } from '@shanhai/contracts';
import type { RuntimeHandle } from '@shanhai/kernel';
import { describe, expect, it, vi } from 'vitest';
import { _testables } from './program.ts';

const { handleCheckpointRestoreCompleted } = _testables;

function makeRestoreResultEvent(
  toolCallId: string,
  executed: boolean,
  restoredPaths: unknown = [],
): AgentEvent {
  return {
    kind: 'tool.call.completed',
    runId: 'r1' as AgentEvent extends { kind: 'tool.call.completed'; runId: infer R } ? R : never,
    toolCallId: toolCallId as AgentEvent extends {
      kind: 'tool.call.completed';
      toolCallId: infer T;
    }
      ? T
      : never,
    result: {
      kind: 'inline',
      text: JSON.stringify({
        ok: true,
        value: {
          checkpointId: 'ckp_1',
          restoredPaths,
          failedPaths: [],
          dryRun: !executed,
          executed,
        },
      }),
    },
    isError: false,
    durationMs: 1,
  };
}

function makeExternalizedResultEvent(toolCallId: string): AgentEvent {
  return {
    kind: 'tool.call.completed',
    runId: 'r1' as never,
    toolCallId: toolCallId as never,
    result: {
      kind: 'externalized',
      artifactId: 'art_1',
      summary: 'big',
      preview: '...',
      totalBytes: 1024,
    },
    isError: false,
    durationMs: 1,
  };
}

function makeStartedEvent(name: string, toolCallId: string): AgentEvent {
  return {
    kind: 'tool.call.started',
    runId: 'r1' as never,
    toolCallId: toolCallId as never,
    name,
    args: {},
    tier: 't0',
  };
}

function mockRt(): {
  rt: RuntimeHandle;
  hookSpy: ReturnType<typeof vi.fn>;
} {
  const hookSpy = vi.fn().mockResolvedValue({ deletedPaths: 3, remainingChunks: 0 });
  const rt = {
    onCheckpointRestore: hookSpy,
  } as unknown as RuntimeHandle;
  return { rt, hookSpy };
}

describe('tryParseRestoreResult', () => {
  it('parses executed=true envelope', () => {
    const out = _testables.tryParseRestoreResult({
      kind: 'inline',
      text: JSON.stringify({
        ok: true,
        value: { checkpointId: 'ckp_1', restoredPaths: ['a.ts'], executed: true },
      }),
    });
    expect(out).not.toBeNull();
    expect(out?.executed).toBe(true);
    expect(out?.restoredPaths).toEqual(['a.ts']);
  });

  it('parses executed=false envelope', () => {
    const out = _testables.tryParseRestoreResult({
      kind: 'inline',
      text: JSON.stringify({
        ok: true,
        value: { checkpointId: 'ckp_1', restoredPaths: [], executed: false },
      }),
    });
    expect(out?.executed).toBe(false);
  });

  it('returns null on non-inline result', () => {
    expect(_testables.tryParseRestoreResult({ kind: 'externalized', text: 'x' })).toBeNull();
  });

  it('returns null on malformed JSON', () => {
    expect(_testables.tryParseRestoreResult({ kind: 'inline', text: '{not-json' })).toBeNull();
  });

  it('returns null on ok=false envelope', () => {
    expect(
      _testables.tryParseRestoreResult({
        kind: 'inline',
        text: JSON.stringify({ ok: false, error: { code: 'x' } }),
      }),
    ).toBeNull();
  });

  it('returns null when executed is missing', () => {
    expect(
      _testables.tryParseRestoreResult({
        kind: 'inline',
        text: JSON.stringify({ ok: true, value: { restoredPaths: [] } }),
      }),
    ).toBeNull();
  });

  it('returns null on null/undefined', () => {
    expect(_testables.tryParseRestoreResult(null)).toBeNull();
    expect(_testables.tryParseRestoreResult(undefined)).toBeNull();
  });
});

describe('handleCheckpointRestoreCompleted', () => {
  it('calls rt.onCheckpointRestore when checkpoint_restore.executed=true', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    handleCheckpointRestoreCompleted(
      rt,
      nameByCallId,
      makeRestoreResultEvent('tc1', true, ['a.ts', 'b.ts']),
    );
    // microtask queue
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).toHaveBeenCalledTimes(1);
    const [projectKey, paths] = hookSpy.mock.calls[0] as [string, readonly string[]];
    expect(projectKey).toBe('default');
    expect(paths).toEqual(['a.ts', 'b.ts']);
  });

  it('does NOT call hook when executed=false (dryRun default, §11.5 safety)', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    handleCheckpointRestoreCompleted(rt, nameByCallId, makeRestoreResultEvent('tc1', false));
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).not.toHaveBeenCalled();
  });

  it('does NOT call hook for other tools', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'file_read']]);
    handleCheckpointRestoreCompleted(rt, nameByCallId, makeRestoreResultEvent('tc1', true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).not.toHaveBeenCalled();
  });

  it('does NOT call hook when name not in map', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>();
    handleCheckpointRestoreCompleted(rt, nameByCallId, makeRestoreResultEvent('tc1', true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).not.toHaveBeenCalled();
  });

  it('does NOT call hook on externalized result', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    handleCheckpointRestoreCompleted(rt, nameByCallId, makeExternalizedResultEvent('tc1'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).not.toHaveBeenCalled();
  });

  it('filters restoredPaths to strings only', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    handleCheckpointRestoreCompleted(
      rt,
      nameByCallId,
      makeRestoreResultEvent('tc1', true, ['a.ts', 123, 'b.ts', null] as unknown),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).toHaveBeenCalledTimes(1);
    const paths = (hookSpy.mock.calls[0] as [string, readonly string[]])[1];
    expect(paths).toEqual(['a.ts', 'b.ts']);
  });

  it('passes empty paths array when restoredPaths missing', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    const ev: AgentEvent = {
      kind: 'tool.call.completed',
      runId: 'r1' as never,
      toolCallId: 'tc1' as never,
      result: {
        kind: 'inline',
        text: JSON.stringify({
          ok: true,
          value: { checkpointId: 'ckp_1', executed: true },
        }),
      },
      isError: false,
      durationMs: 1,
    };
    handleCheckpointRestoreCompleted(rt, nameByCallId, ev);
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).toHaveBeenCalledTimes(1);
    const paths = (hookSpy.mock.calls[0] as [string, readonly string[]])[1];
    expect(paths).toEqual([]);
  });

  it('swallows hook errors without blocking (§0.1 硬规则 10)', async () => {
    const writes: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stderr.write;
    try {
      const hookSpy = vi.fn().mockRejectedValue(new Error('boom'));
      const rt = { onCheckpointRestore: hookSpy } as unknown as RuntimeHandle;
      const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
      handleCheckpointRestoreCompleted(rt, nameByCallId, makeRestoreResultEvent('tc1', true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(hookSpy).toHaveBeenCalledTimes(1);
      // 错误已被打 stderr（§0.1 硬规则 10：不抛）
      const joined = writes.join('');
      expect(joined).toContain('[onCheckpointRestore] failed: boom');
    } finally {
      process.stderr.write = origWrite;
    }
  });

  it('logs stderr on success', async () => {
    const writes: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stderr.write;
    try {
      const { rt } = mockRt();
      const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
      handleCheckpointRestoreCompleted(rt, nameByCallId, makeRestoreResultEvent('tc1', true));
      await new Promise((resolve) => setImmediate(resolve));
      const joined = writes.join('');
      expect(joined).toContain('[onCheckpointRestore] project=default deleted=3 remaining=0');
    } finally {
      process.stderr.write = origWrite;
    }
  });

  it('end-to-end: tool.call.started → completed pair triggers hook once', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>();

    // Phase A：模拟 orchestrator.subscribe 回调里的 tool.call.started 分支（写入 map）
    const started = makeStartedEvent('checkpoint_restore', 'tc1');
    if (started.kind === 'tool.call.started') {
      nameByCallId.set(started.toolCallId, started.name);
    }
    // Phase B：tool.call.completed → handleCheckpointRestoreCompleted 触发 hook
    handleCheckpointRestoreCompleted(
      rt,
      nameByCallId,
      makeRestoreResultEvent('tc1', true, ['p.ts']),
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(hookSpy).toHaveBeenCalledTimes(1);
    const [projectKey, paths] = hookSpy.mock.calls[0] as [string, readonly string[]];
    expect(projectKey).toBe('default');
    expect(paths).toEqual(['p.ts']);
  });
});
