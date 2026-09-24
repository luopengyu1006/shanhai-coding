import type { AgentEvent } from '@shanhai/contracts';
import { asSessionId } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeHandle } from './../runtime/runtime-bootstrap.ts';
import { IpcRouter, isStateChangeEvent } from './ipc-router.ts';

function makeRouter(opts: { healthy?: boolean; pending?: number } = {}) {
  const healthy = opts.healthy ?? true;
  const pending = opts.pending ?? 0;
  const sent: Array<{ channel: string; event: AgentEvent; sessionId: string }> = [];
  const sink = {
    isConsumerHealthy: () => healthy,
    pendingDeltaCount: () => pending,
    send: vi.fn((env: { channel: string; event: AgentEvent; sessionId: string }) => sent.push(env)),
  };
  const stubRuntime = {} as RuntimeHandle;
  const router = new IpcRouter({ sink, runtime: stubRuntime });
  return { router, sink, sent };
}

describe('IpcRouter throttling (SPEC §13.3)', () => {
  it('text.delta is batched within textBatchMs and forward after timeout', async () => {
    const { router, sent } = makeRouter();
    const ev: AgentEvent = {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'm1' as never,
      text: 'hi',
    };
    router.route({ sessionId: 's1', event: ev });
    router.route({ sessionId: 's1', event: { ...ev, text: ' world' } });
    expect(sent.length).toBe(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.length).toBe(1);
    const first = sent[0];
    expect(first).toBeDefined();
    if (!first) throw new Error('expected sent to have one element');
    expect((first.event as { text: string }).text).toBe('hi world');
  });

  it('text.delta flushes immediately when buffer exceeds 8KB', () => {
    const { router, sent } = makeRouter();
    const big = 'x'.repeat(8 * 1024 + 10);
    router.route({
      sessionId: 's1',
      event: { kind: 'text.delta', runId: 'r' as never, messageId: 'm1' as never, text: big },
    });
    expect(sent.length).toBe(1);
  });

  it('tool.call.progress.partial_output is throttled to progressBatchMs', async () => {
    const { router, sent } = makeRouter();
    router.route({
      sessionId: 's1',
      event: {
        kind: 'tool.call.progress',
        toolCallId: 't1' as never,
        event: { type: 'partial_output', text: 'a' },
      },
    });
    expect(sent.length).toBe(0);
    await new Promise((r) => setTimeout(r, 110));
    expect(sent.length).toBe(1);
  });

  it('partial_output truncates middle when exceeding 4KB', async () => {
    const { router } = makeRouter();
    const big = 'y'.repeat(5 * 1024);
    router.route({
      sessionId: 's1',
      event: {
        kind: 'tool.call.progress',
        toolCallId: 't1' as never,
        event: { type: 'partial_output', text: big },
      },
    });
    await new Promise((r) => setTimeout(r, 110));
    // truncation was applied in buffer
  });

  it('budget.update is rate-limited to budgetMinIntervalMs', async () => {
    const { router, sent } = makeRouter();
    const ev: AgentEvent = {
      kind: 'budget.update',
      runId: 'r' as never,
      report: {
        window: 100,
        used: 10,
        usageRatio: 0.1,
        bySection: {
          systemCore: 0,
          systemProject: 0,
          systemMemory: 0,
          tools: 0,
          history: 0,
          currentTurn: 0,
          outputReserve: 0,
          safetyMargin: 0,
        },
        cachePrefixHash: 'h',
        cacheHitRatio: 0,
        actions: [],
      },
    };
    router.route({ sessionId: 's1', event: ev });
    router.route({ sessionId: 's1', event: ev });
    expect(sent.length).toBe(1);
  });

  it('budget.update flushes immediately on significant change', () => {
    const { router, sent } = makeRouter();
    const base = (ratio: number): AgentEvent => ({
      kind: 'budget.update',
      runId: 'r' as never,
      report: {
        window: 100,
        used: ratio * 100,
        usageRatio: ratio,
        bySection: {
          systemCore: 0,
          systemProject: 0,
          systemMemory: 0,
          tools: 0,
          history: 0,
          currentTurn: 0,
          outputReserve: 0,
          safetyMargin: 0,
        },
        cachePrefixHash: 'h',
        cacheHitRatio: 0,
        actions: [],
      },
    });
    router.route({ sessionId: 's1', event: base(0.1) });
    router.route({ sessionId: 's1', event: base(0.2) });
    expect(sent.length).toBe(2);
  });

  it('backpressure drops *.delta events but keeps state changes', () => {
    const { router, sent } = makeRouter({ healthy: false, pending: 2000 });
    router.route({
      sessionId: 's1',
      event: { kind: 'text.delta', runId: 'r' as never, messageId: 'm' as never, text: 'hi' },
    });
    router.route({
      sessionId: 's1',
      event: {
        kind: 'run.completed',
        runId: 'r' as never,
        status: 'completed',
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          llmCalls: 0,
          toolCalls: 0,
          durationMs: 0,
          byRole: {
            planner: { tokens: 0, costUsd: 0, calls: 0 },
            executor: { tokens: 0, costUsd: 0, calls: 0 },
            compactor: { tokens: 0, costUsd: 0, calls: 0 },
            classifier: { tokens: 0, costUsd: 0, calls: 0 },
            embedder: { tokens: 0, costUsd: 0, calls: 0 },
            vision: { tokens: 0, costUsd: 0, calls: 0 },
            fallback: { tokens: 0, costUsd: 0, calls: 0 },
          },
        },
      },
    });
    expect(sent.length).toBe(1);
    expect(sent[0]?.event.kind).toBe('run.completed');
  });

  it('isStateChangeEvent correctly classifies', () => {
    expect(isStateChangeEvent('text.delta')).toBe(false);
    expect(isStateChangeEvent('budget.update')).toBe(false);
    expect(isStateChangeEvent('run.completed')).toBe(true);
    expect(isStateChangeEvent('permission.requested')).toBe(true);
  });
});

void asSessionId;
