/**
 * §19 M5-04 Desktop wiring 单元 / 集成测试
 *
 * 覆盖（与 CLI §42 同型）：
 *   - tryParseRestoreResult 的 Result<T> 信封解析边界
 *   - handleCheckpointRestoreCompleted 的「checkpoint_restore.executed=true → onCheckpointRestore」
 *     触发链路 + executed=false 不触发 + 其它工具不触发 + 异常不阻塞
 *   - wireCheckpointRestoreObserver 端到端：subscribe → tool.call.started → tool.call.completed
 */
import type { AgentEvent, SessionId } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeHandle } from '../runtime/runtime-bootstrap.ts';
import { _testables, DESKTOP_DEFAULT_PROJECT_KEY } from './checkpoint-restore-handler.ts';

const { tryParseRestoreResult, handleCheckpointRestoreCompleted } = _testables;

function makeRestoreResultEvent(
  toolCallId: string,
  executed: boolean,
  restoredPaths: unknown = [],
): AgentEvent {
  return {
    kind: 'tool.call.completed',
    runId: 'r1' as never,
    toolCallId: toolCallId as never,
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
    // §34.4.2 Phase 4 P0 / L5.4a / ADR-0067：caller 改走 pool.subscribe
    //   测试替身直接返 noop（事件订阅不在本卡测试范围）
    pool: {
      subscribe: vi.fn(() => () => undefined),
    },
  } as unknown as RuntimeHandle;
  return { rt, hookSpy };
}

describe('tryParseRestoreResult', () => {
  it('parses executed=true envelope', () => {
    const out = tryParseRestoreResult({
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
    const out = tryParseRestoreResult({
      kind: 'inline',
      text: JSON.stringify({
        ok: true,
        value: { checkpointId: 'ckp_1', restoredPaths: [], executed: false },
      }),
    });
    expect(out?.executed).toBe(false);
  });

  it('returns null on non-inline result', () => {
    expect(tryParseRestoreResult({ kind: 'externalized', text: 'x' })).toBeNull();
  });

  it('returns null on malformed JSON', () => {
    expect(tryParseRestoreResult({ kind: 'inline', text: '{not-json' })).toBeNull();
  });

  it('returns null on ok=false envelope', () => {
    expect(
      tryParseRestoreResult({
        kind: 'inline',
        text: JSON.stringify({ ok: false, error: { code: 'x' } }),
      }),
    ).toBeNull();
  });

  it('returns null when executed is missing', () => {
    expect(
      tryParseRestoreResult({
        kind: 'inline',
        text: JSON.stringify({ ok: true, value: { restoredPaths: [] } }),
      }),
    ).toBeNull();
  });

  it('returns null on null/undefined', () => {
    expect(tryParseRestoreResult(null)).toBeNull();
    expect(tryParseRestoreResult(undefined)).toBeNull();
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
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).toHaveBeenCalledTimes(1);
    const [projectKey, paths] = hookSpy.mock.calls[0] as [string, readonly string[]];
    expect(projectKey).toBe(DESKTOP_DEFAULT_PROJECT_KEY);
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

  it('uses custom projectKey when provided', async () => {
    const { rt, hookSpy } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    handleCheckpointRestoreCompleted(
      rt,
      nameByCallId,
      makeRestoreResultEvent('tc1', true, ['x.ts']),
      { projectKey: 'my-project' },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).toHaveBeenCalledTimes(1);
    const [projectKey] = hookSpy.mock.calls[0] as [string, readonly string[]];
    expect(projectKey).toBe('my-project');
  });

  it('uses custom logger when provided', async () => {
    const logs: string[] = [];
    const { rt } = mockRt();
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    handleCheckpointRestoreCompleted(rt, nameByCallId, makeRestoreResultEvent('tc1', true), {
      logger: (line) => logs.push(line),
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(logs.join('\n')).toContain('[onCheckpointRestore]');
    expect(logs.join('\n')).toContain(`project=${DESKTOP_DEFAULT_PROJECT_KEY}`);
  });

  it('swallows hook errors without blocking (§0.1 硬规则 10)', async () => {
    const logs: string[] = [];
    const hookSpy = vi.fn().mockRejectedValue(new Error('boom'));
    const rt = { onCheckpointRestore: hookSpy } as unknown as RuntimeHandle;
    const nameByCallId = new Map<string, string>([['tc1', 'checkpoint_restore']]);
    handleCheckpointRestoreCompleted(rt, nameByCallId, makeRestoreResultEvent('tc1', true), {
      logger: (line) => logs.push(line),
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).toContain('[onCheckpointRestore] failed: boom');
  });
});

describe('wireCheckpointRestoreObserver', () => {
  it('end-to-end: tool.call.started → completed pair triggers hook once', async () => {
    const { rt, hookSpy } = mockRt();
    const handlers: Array<(ev: AgentEvent) => void> = [];
    const sessionId = 's-1' as SessionId;
    // §34.4.2 Phase 4 P0 / L5.4a / ADR-0067：caller 改走 pool.subscribe
    //   （RuntimePool.subscribe 真接 orchestrator.subscribe；测试替身直接
    //   把 subscribe hook 替换为 handlers.push）
    const mockPool = {
      subscribe: (_sid: SessionId, fn: (ev: AgentEvent) => void) => {
        handlers.push(fn);
        return () => {
          const idx = handlers.indexOf(fn);
          if (idx >= 0) handlers.splice(idx, 1);
        };
      },
    };
    (rt as unknown as { pool: unknown }).pool = mockPool;

    const unsubscribe = _testables.wireCheckpointRestoreObserver(rt, sessionId);
    expect(handlers.length).toBe(1);

    // Phase A：tool.call.started 写入内部 map
    const started = makeStartedEvent('checkpoint_restore', 'tc1');
    handlers[0]?.(started);

    // Phase B：tool.call.completed 触发 hook
    handlers[0]?.(makeRestoreResultEvent('tc1', true, ['p.ts']));
    await new Promise((resolve) => setImmediate(resolve));

    expect(hookSpy).toHaveBeenCalledTimes(1);
    const [projectKey, paths] = hookSpy.mock.calls[0] as [string, readonly string[]];
    expect(projectKey).toBe(DESKTOP_DEFAULT_PROJECT_KEY);
    expect(paths).toEqual(['p.ts']);

    // 验证 unsubscribe 清理
    unsubscribe();
    expect(handlers.length).toBe(0);
  });

  it('end-to-end: other tool names do not trigger hook', async () => {
    const { rt, hookSpy } = mockRt();
    const handlers: Array<(ev: AgentEvent) => void> = [];
    const mockOrchestrator = {
      subscribe: (_sid: SessionId, fn: (ev: AgentEvent) => void) => {
        handlers.push(fn);
        return () => {};
      },
    };
    (rt as unknown as { orchestrator: unknown }).orchestrator = mockOrchestrator;

    _testables.wireCheckpointRestoreObserver(rt, 's-1' as SessionId);
    handlers[0]?.(makeStartedEvent('file_read', 'tc1'));
    handlers[0]?.(makeRestoreResultEvent('tc1', true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).not.toHaveBeenCalled();
  });

  it('end-to-end: completed without started → no hook (defensive)', async () => {
    const { rt, hookSpy } = mockRt();
    const handlers: Array<(ev: AgentEvent) => void> = [];
    const mockOrchestrator = {
      subscribe: (_sid: SessionId, fn: (ev: AgentEvent) => void) => {
        handlers.push(fn);
        return () => {};
      },
    };
    (rt as unknown as { orchestrator: unknown }).orchestrator = mockOrchestrator;

    _testables.wireCheckpointRestoreObserver(rt, 's-1' as SessionId);
    // 直接 completed，没看到 started
    handlers[0]?.(makeRestoreResultEvent('tc1', true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(hookSpy).not.toHaveBeenCalled();
  });
});
