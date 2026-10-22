import type { PendingInput, SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  initialSessionState,
  type SessionAction,
  type SessionState,
  selectActivePendingInputs,
  selectActiveSessionRunning,
  sessionReducer,
} from './session-store.ts';

const SID = 'sess-1' as SessionId;

function apply(state: SessionState, action: SessionAction): SessionState {
  return sessionReducer(state, action);
}

function pending(id: string, text: string): PendingInput {
  return { id, sessionId: SID, text, createdAt: '2026-10-22T00:00:00.000Z' };
}

function baseState(): SessionState {
  return {
    ...initialSessionState,
    activeSessionId: SID,
  };
}

describe('session-store — P1 pending_input.updated', () => {
  it('排队消息只进 pendingInputsBySession，不污染消息流', () => {
    const next = apply(baseState(), {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'pending_input.updated',
        sessionId: SID,
        pending: [pending('p1', '继续补充')],
        at: '2026-10-22T00:00:01.000Z',
      },
    });
    expect(next.pendingInputsBySession[SID]?.map((x) => x.text)).toEqual(['继续补充']);
    expect(next.messagesBySession[SID] ?? []).toEqual([]);
  });

  it('dispatched → 把排队消息落成正式 user 气泡，并清空队列', () => {
    const withPending = apply(baseState(), {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'pending_input.updated',
        sessionId: SID,
        pending: [pending('p1', '继续补充')],
        at: '2026-10-22T00:00:01.000Z',
      },
    });
    const next = apply(withPending, {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'pending_input.updated',
        sessionId: SID,
        pending: [],
        dispatched: { id: 'p1', text: '继续补充' },
        at: '2026-10-22T00:01:00.000Z',
      },
    });
    expect(next.pendingInputsBySession[SID]).toEqual([]);
    expect(next.messagesBySession[SID]).toHaveLength(1);
    expect(next.messagesBySession[SID]?.[0]?.text).toBe('继续补充');
    expect(next.messagesBySession[SID]?.[0]?.role).toBe('user');
  });

  it('dispatched 与最近 5s 内同文本 user 消息重复时不再插入（竞态兜底）', () => {
    const state: SessionState = {
      ...baseState(),
      messagesBySession: {
        [SID]: [
          {
            id: 'user-local',
            role: 'user',
            text: '继续补充',
            timestamp: '2026-10-22T00:01:00.000Z',
          },
        ],
      },
    };
    const next = apply(state, {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'pending_input.updated',
        sessionId: SID,
        pending: [],
        dispatched: { id: 'p1', text: '继续补充' },
        at: '2026-10-22T00:01:01.000Z',
      },
    });
    expect(next.messagesBySession[SID]).toHaveLength(1);
  });

  it('removeSession / history/reset 清掉该会话的排队消息', () => {
    const withPending = apply(baseState(), {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'pending_input.updated',
        sessionId: SID,
        pending: [pending('p1', 'x')],
        at: '2026-10-22T00:00:01.000Z',
      },
    });
    const removed = apply(withPending, { type: 'removeSession', sessionId: SID });
    expect(removed.pendingInputsBySession[SID]).toBeUndefined();

    const reset = apply(withPending, { type: 'history/reset', sessionId: SID });
    expect(reset.pendingInputsBySession[SID]).toBeUndefined();
  });
});

describe('session-store — P2 steer.applied', () => {
  it('插话生效 → 作为 user 气泡落进消息流，不影响排队列表', () => {
    const withPending = apply(baseState(), {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'pending_input.updated',
        sessionId: SID,
        pending: [pending('p1', '还没发')],
        at: '2026-10-23T00:00:00.000Z',
      },
    });
    const next = apply(withPending, {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'steer.applied',
        runId: 'r1' as never,
        text: '改用 JWT',
        at: '2026-10-23T00:00:05.000Z',
      },
    });
    expect(next.messagesBySession[SID]?.map((m) => m.text)).toEqual(['改用 JWT']);
    expect(next.messagesBySession[SID]?.[0]?.role).toBe('user');
    // P2：带上所属 runId，渲染时据此排到该 run 气泡之前
    expect(next.messagesBySession[SID]?.[0]?.steerRunId).toBe('r1');
    // 插话不是排队消息，队列保持原样
    expect(next.pendingInputsBySession[SID]?.map((x) => x.text)).toEqual(['还没发']);
  });

  it('与最近 5s 内同文本 user 消息重复时不再插入', () => {
    const state: SessionState = {
      ...baseState(),
      messagesBySession: {
        [SID]: [
          {
            id: 'user-local',
            role: 'user',
            text: '改用 JWT',
            timestamp: '2026-10-23T00:00:05.000Z',
          },
        ],
      },
    };
    const next = apply(state, {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'steer.applied',
        runId: 'r1' as never,
        text: '改用 JWT',
        at: '2026-10-23T00:00:06.000Z',
      },
    });
    expect(next.messagesBySession[SID]).toHaveLength(1);
  });
});

describe('session-store — P0 per-session running 选择器', () => {
  it('selectActiveSessionRunning 只看当前会话的 run.status', () => {
    const state: SessionState = {
      ...baseState(),
      runsBySession: {
        [SID]: [
          {
            runId: 'r1' as never,
            sessionId: SID,
            text: '',
            reasoning: '',
            turns: [],
            streaming: false,
            status: 'running',
            toolCalls: [],
            startedAt: '2026-10-22T00:00:00.000Z',
          },
        ],
      },
    };
    expect(selectActiveSessionRunning(state)).toBe(true);
    // 切到另一个会话 → 不受影响
    const other = { ...state, activeSessionId: 'other' as SessionId };
    expect(selectActiveSessionRunning(other)).toBe(false);
  });

  it('selectActivePendingInputs 按 activeSessionId 投影', () => {
    const state: SessionState = {
      ...baseState(),
      pendingInputsBySession: { [SID]: [pending('p1', 'x')] },
    };
    expect(selectActivePendingInputs(state)).toHaveLength(1);
    expect(
      selectActivePendingInputs({ ...state, activeSessionId: 'other' as SessionId }),
    ).toHaveLength(0);
    expect(selectActivePendingInputs({ ...state, activeSessionId: null })).toHaveLength(0);
  });
});
