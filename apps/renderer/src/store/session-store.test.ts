/**
 * §C.2 — Session reducer 单测
 *   覆盖 reducer 全部 switch case：
 *     - text.delta / reasoning.delta：累积
 *     - message.completed：flush streaming
 *     - tool.call.started / completed / progress
 *     - budget.update：节流 + dashboard 更新
 *     - run.started / completed、cost.cap.exceeded、error、permission.*
 *     - reset / seed / setActive
 *   reducer 是纯函数，所有 case 测都不依赖 React / IPC / DOM。
 */

import type { AgentEvent, SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { initialSessionState, type SessionState, sessionReducer } from './session-store.ts';

const SID_A: SessionId = 'sess_a_00000000000000000000000000000' as SessionId;

function deltaEv(text: string, messageId = 'm1', runId = 'r1'): AgentEvent {
  return { kind: 'text.delta', runId: runId as never, messageId: messageId as never, text };
}
function reasoningEv(text: string, runId = 'r1'): AgentEvent {
  return { kind: 'reasoning.delta', runId: runId as never, text };
}
function messageCompletedEv(messageId: string, content: string, runId = 'r1'): AgentEvent {
  return {
    kind: 'message.completed',
    runId: runId as never,
    message: {
      id: messageId,
      role: 'assistant',
      parts: [{ type: 'text', text: content }],
      tokens: 0 as never,
      createdAt: '2026-10-13T10:00:00.000Z',
      compactionLevel: 'none' as never,
      meta: {} as never,
    } as never,
  };
}
function toolStarted(name: string, args: unknown, runId = 'r1'): AgentEvent {
  return {
    kind: 'tool.call.started',
    runId: runId as never,
    toolCallId: name as never,
    name,
    args,
    tier: 'read',
  };
}
function toolCompleted(toolCallId: string, isError = false, text = 'ok', runId = 'r1'): AgentEvent {
  return {
    kind: 'tool.call.completed',
    runId: runId as never,
    toolCallId: toolCallId as never,
    result: { kind: 'inline', text },
    isError,
    durationMs: 5,
  };
}
function toolProgress(toolCallId: string, partial: string): AgentEvent {
  return {
    kind: 'tool.call.progress',
    toolCallId: toolCallId as never,
    event: { type: 'partial_output', text: partial },
  };
}
function budgetEv(usageRatio: number, cacheHitRatio = 0.5, runId = 'r1'): AgentEvent {
  return {
    kind: 'budget.update',
    runId: runId as never,
    report: {
      window: 100000 as never,
      used: Math.floor(usageRatio * 100000) as never,
      usageRatio,
      bySection: {} as never,
      cachePrefixHash: '',
      cacheHitRatio,
      actions: [],
    },
  };
}

describe('sessionReducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: SessionState = { ...initialSessionState, busy: true, activeSessionId: SID_A };
    const next = sessionReducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.activeSessionId).toBeNull();
    expect(next.lastAction).toBe('reset');
  });

  it('seed 覆盖 messagesBySession', () => {
    const next = sessionReducer(initialSessionState, {
      type: 'seed',
      messagesBySession: { [SID_A]: [{ id: 'x', role: 'user', text: 'hi', timestamp: 't' }] },
    });
    expect(next.messagesBySession[SID_A]?.[0]?.text).toBe('hi');
    expect(next.lastAction).toBe('seed');
  });

  it('setActive 改 activeSessionId', () => {
    const next = sessionReducer(initialSessionState, { type: 'setActive', sessionId: SID_A });
    expect(next.activeSessionId).toBe(SID_A);
    expect(next.lastAction).toBe('setActive');
  });

  it('setActive 接受 null', () => {
    const s = { ...initialSessionState, activeSessionId: SID_A };
    const next = sessionReducer(s, { type: 'setActive', sessionId: null });
    expect(next.activeSessionId).toBeNull();
  });
});

describe('sessionReducer — text.delta / reasoning.delta 累积', () => {
  it('首次 text.delta → 新建 streaming 消息', () => {
    const next = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: deltaEv('hi '),
    });
    const list = next.messagesBySession[SID_A] ?? [];
    const m = list[0];
    if (!m) throw new Error('expected message[0]');
    expect(m.text).toBe('hi ');
    expect(m.streaming).toBe(true);
    expect(m.role).toBe('assistant');
  });

  it('同 messageId 多次 text.delta → 累积 text', () => {
    let s = initialSessionState;
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('hello ') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('world') });
    expect(s.messagesBySession[SID_A]?.length).toBe(1);
    expect(s.messagesBySession[SID_A]?.[0]?.text).toBe('hello world');
  });

  it('不同 messageId → 独立条目', () => {
    let s = initialSessionState;
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('a', 'm1') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('b', 'm2') });
    expect(s.messagesBySession[SID_A]?.length).toBe(2);
  });

  it('不同 sessionId → 独立 bucket', () => {
    const SID_B: SessionId = 'sess_b_00000000000000000000000000000' as SessionId;
    let s = initialSessionState;
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('A') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_B, event: deltaEv('B') });
    expect(s.messagesBySession[SID_A]?.[0]?.text).toBe('A');
    expect(s.messagesBySession[SID_B]?.[0]?.text).toBe('B');
  });

  it('reasoning.delta 按 runId 累积（不与 text.delta 撞）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: reasoningEv('thinking... ', 'r1'),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: reasoningEv('still...', 'r1'),
    });
    expect(s.messagesBySession[SID_A]?.length).toBe(1);
    expect(s.messagesBySession[SID_A]?.[0]?.text).toBe('thinking... still...');
  });
});

describe('sessionReducer — message.completed flush', () => {
  it('complete 清 streaming 标志，替换 text', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: deltaEv('partial '),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: messageCompletedEv('m1', 'final answer'),
    });
    const list = s.messagesBySession[SID_A] ?? [];
    const m = list[0];
    if (!m) throw new Error('expected message[0]');
    expect(m.streaming).toBe(false);
    expect(m.text).toBe('final answer');
  });
});

describe('sessionReducer — tool lifecycle', () => {
  it('tool.call.started → 新增 running tool', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: toolStarted('read_file', { path: 'package.json' }),
    });
    expect(s.toolsBySession[SID_A]?.length).toBe(1);
    const toolList = s.toolsBySession[SID_A] ?? [];
    const t = toolList[0];
    if (!t) throw new Error('expected tool[0]');
    expect(t.status).toBe('running');
    expect(t.isError).toBe(false);
    expect(t.argsSummary).toContain('package.json');
  });

  it('tool.call.completed 新增（无 started）', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: toolCompleted('read_file'),
    });
    expect(s.toolsBySession[SID_A]?.length).toBe(1);
    expect(s.toolsBySession[SID_A]?.[0]?.status).toBe('succeeded');
  });

  it('isError=true → status=failed', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: toolCompleted('shell', true),
    });
    expect(s.toolsBySession[SID_A]?.[0]?.status).toBe('failed');
  });

  it('started → completed → update（不重复 append）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: toolStarted('read_file', {}),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolCompleted('read_file', true, 'err'),
    });
    expect(s.toolsBySession[SID_A]?.length).toBe(1);
    expect(s.toolsBySession[SID_A]?.[0]?.status).toBe('failed');
  });

  it('tool.call.progress 写入 resultPreview', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: toolProgress('shell', 'first chunk'),
    });
    expect(s.toolsBySession[SID_A]?.[0]?.resultPreview).toBe('first chunk');
    expect(s.toolsBySession[SID_A]?.[0]?.status).toBe('running');
  });
});

describe('sessionReducer — budget.update 节流', () => {
  it('首次 budget.update → 更新 dashboard', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: budgetEv(0.5, 0.7),
    });
    expect(s.dashboard.contextUsageRatio).toBe(0.5);
    expect(s.dashboard.cachedRatio).toBe(0.7);
    expect(s.lastAction).toBe('event:budget.update');
  });

  it('1s 内多次 budget.update → 节流（第二次只标 lastAction）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: budgetEv(0.3, 0.4),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: budgetEv(0.4, 0.5),
    });
    expect(s.dashboard.contextUsageRatio).toBe(0.3);
    expect(s.lastAction).toBe('event:budget.update(throttled)');
  });
});

describe('sessionReducer — run lifecycle', () => {
  it('run.started → busy=true', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'run.started', runId: 'r' as never, at: '' as never },
    });
    expect(s.busy).toBe(true);
  });

  it('run.completed → busy=false', () => {
    const s1 = { ...initialSessionState, busy: true };
    const s2 = sessionReducer(s1, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'run.completed',
        runId: 'r' as never,
        status: 'completed' as never,
        usage: {} as never,
      },
    });
    expect(s2.busy).toBe(false);
  });

  it('cost.cap.exceeded → busy=false（费用熔断）', () => {
    const s1 = { ...initialSessionState, busy: true };
    const s2 = sessionReducer(s1, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'cost.cap.exceeded',
        runId: 'r' as never,
        scope: 'daily' as const,
        usedCostUsd: 10 as never,
        capCostUsd: 10 as never,
        sessionId: SID_A,
        reason: 'daily cap reached',
      },
    });
    expect(s2.busy).toBe(false);
    expect(s2.lastAction).toContain('cost.cap.exceeded');
  });

  it('error → busy=false（错误后停流）', () => {
    const s1 = { ...initialSessionState, busy: true };
    const s2 = sessionReducer(s1, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'error',
        runId: null,
        code: 'E_BOOM',
        message: 'boom',
        userMessage: 'unexpected error',
        retryable: false,
      },
    });
    expect(s2.busy).toBe(false);
    expect(s2.lastAction).toBe('event:error(E_BOOM)');
  });
});

describe('sessionReducer — 暂未扩展 kind（pass-through）', () => {
  it('permission.requested / resolved / question.asked / context.compacted 等 → lastAction 标记', () => {
    const cases: AgentEvent[] = [
      { kind: 'permission.requested', runId: 'r' as never, requestId: 'q1', detail: {} as never },
      { kind: 'permission.resolved', requestId: 'q1', decision: 'allow' as never },
      { kind: 'question.asked', runId: 'r' as never, requestId: 'q2', questions: [] },
      {
        kind: 'context.compacted',
        runId: 'r' as never,
        fromTokens: 1000 as never,
        toTokens: 500 as never,
        level: 'soft' as never,
      },
      { kind: 'budget.alert', runId: 'r' as never, action: 'warn' as never, message: 'hi' },
      { kind: 'checkpoint.created', runId: 'r' as never, checkpoint: {} as never },
      { kind: 'subagent.spawned', parentRunId: 'r' as never, childRunId: 'c' as never, task: 't' },
      { kind: 'subagent.started', parentRunId: 'r' as never, childRunId: 'c' as never, task: 't' },
      {
        kind: 'subagent.event',
        childRunId: 'c' as never,
        inner: { kind: 'run.started', runId: 'r' as never, at: '' as never },
      },
      { kind: 'subagent.completed', childRunId: 'c' as never, result: {} as never },
      { kind: 'memory.updated', entries: [] },
      {
        kind: 'index.progress',
        workspaceRoot: '/tmp',
        progress: { phase: 'idle', filesDone: 0, filesTotal: 0, chunksDone: 0, chunksTotal: 0 },
      },
    ];
    for (const ev of cases) {
      const s = sessionReducer(initialSessionState, { type: 'event', sessionId: SID_A, event: ev });
      expect(s.lastAction).toBe(`event:${ev.kind}`);
    }
  });
});
