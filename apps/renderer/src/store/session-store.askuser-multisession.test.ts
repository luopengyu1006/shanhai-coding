// §human-input §Bug2 §Bug3：session-store 在多 session 并发 ask_user 时的隔离 + 投影。
//
//   场景矩阵：
//     1) 单 session ask + 答 + 清（基线）
//     2) A ask 未答 → 切到 B → B ask → 切回 A → A 的卡还在
//     3) A ask 未答 → 切到 B → A 答（基于 active 不在 A 但项目仍按缓存里真 sid 反查）
//     4) 删 session 时连带清掉该 sid 的挂起
//     5) PendingQuestion.sessionId = 真值 sid（用于跨 session 切 tab 时 AskUserDialog 提交 IPC 用）

import { asRunId, asSessionId, type AgentEvent } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { initialSessionState, sessionReducer, type SessionState } from './session-store.ts';

const SID_A = asSessionId('sess_a_00000000000000000000000000000');
const SID_B = asSessionId('sess_b_00000000000000000000000000000');
const RID_A = asRunId('rA1');
const RID_B = asRunId('rB1');

function questionAskedEvent(rid: string, reqId: string): AgentEvent {
  return {
    kind: 'question.asked',
    runId: asRunId(rid),
    requestId: reqId,
    questions: [
      {
        question: 'pick',
        header: 'h',
        options: [{ label: 'opt-a', description: '' }],
        multiSelect: false,
      },
    ],
  };
}

function eventAction(state: SessionState, sid: typeof SID_A, ev: AgentEvent): SessionState {
  return sessionReducer(state, { type: 'event', sessionId: sid, event: ev });
}

describe('multi-session ask_user §Bug2 §Bug3', () => {
  it('PendingQuestion.sessionId 字段是挂起发生时的 sid（§Bug3 提交 IPC 用）', () => {
    const s1 = sessionReducer(
      { ...initialSessionState, activeSessionId: SID_A },
      { type: 'setActive', sessionId: SID_A },
    );
    const s2 = eventAction(s1, SID_A, questionAskedEvent('rA1', 'req-A'));
    expect(s2.pendingQuestion?.sessionId).toBe(SID_A);
    expect(s2.pendingQuestionsBySession[SID_A]?.requestId).toBe('req-A');
  });

  it('A ask 后切到 B 投影切空，A 的全量缓存保留', () => {
    let s = sessionReducer(
      { ...initialSessionState, activeSessionId: SID_A },
      { type: 'setActive', sessionId: SID_A },
    );
    s = eventAction(s, SID_A, questionAskedEvent('rA1', 'req-A'));
    expect(s.pendingQuestion?.requestId).toBe('req-A');

    // 切到 B：投影被 setActive 重置（缓存里 B 没条目）
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_B });
    expect(s.pendingQuestion).toBeNull();
    // 全量缓存里 A 的仍存在
    expect(s.pendingQuestionsBySession[SID_A]?.requestId).toBe('req-A');
    expect(s.pendingQuestionsBySession[SID_B]).toBeUndefined();
  });

  it('切回 A：投影重新出现 §Bug2 修前会丢卡片', () => {
    let s = sessionReducer(
      { ...initialSessionState, activeSessionId: SID_A },
      { type: 'setActive', sessionId: SID_A },
    );
    s = eventAction(s, SID_A, questionAskedEvent('rA1', 'req-A'));
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_B });
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_A });
    // 切回 A 后 projected 字段重新出现
    expect(s.pendingQuestion?.requestId).toBe('req-A');
    expect(s.pendingQuestion?.sessionId).toBe(SID_A);
  });

  it('A / B 同时挂：全量缓存各持一份，切换不互相覆盖', () => {
    let s = sessionReducer(
      { ...initialSessionState, activeSessionId: SID_A },
      { type: 'setActive', sessionId: SID_A },
    );
    s = eventAction(s, SID_A, questionAskedEvent('rA1', 'req-A'));
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_B });
    s = eventAction(s, SID_B, questionAskedEvent('rB1', 'req-B'));
    // 全量缓存两条都在
    expect(s.pendingQuestionsBySession[SID_A]?.requestId).toBe('req-A');
    expect(s.pendingQuestionsBySession[SID_B]?.requestId).toBe('req-B');
    // projected = B 的（active 是 B）
    expect(s.pendingQuestion?.requestId).toBe('req-B');
    // 切回 A
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_A });
    expect(s.pendingQuestion?.requestId).toBe('req-A');
    // 切回 B 仍可答
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_B });
    expect(s.pendingQuestion?.requestId).toBe('req-B');
  });

  it('pendingQuestion/clear 带 sid 精确清：§Bug2 修前会清错全量或投影错乱', () => {
    let s = sessionReducer(
      { ...initialSessionState, activeSessionId: SID_A },
      { type: 'setActive', sessionId: SID_A },
    );
    s = eventAction(s, SID_A, questionAskedEvent('rA1', 'req-A'));
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_B });
    s = eventAction(s, SID_B, questionAskedEvent('rB1', 'req-B'));
    // 从 B 提交答：清空的是 B 的挂起，A 不受影响
    s = sessionReducer(s, { type: 'pendingQuestion/clear', sessionId: SID_B });
    expect(s.pendingQuestionsBySession[SID_A]?.requestId).toBe('req-A');
    expect(s.pendingQuestionsBySession[SID_B]).toBeUndefined();
    // 切回 A 投影仍可出现
    s = sessionReducer(s, { type: 'setActive', sessionId: SID_A });
    expect(s.pendingQuestion?.requestId).toBe('req-A');
  });

  it('删除 session：连带清挂起缓存 + projected 字段', () => {
    let s = sessionReducer(
      { ...initialSessionState, activeSessionId: SID_A },
      { type: 'setActive', sessionId: SID_A },
    );
    s = sessionReducer(s, {
      type: 'setSessions',
      sessions: [
        { id: SID_A, title: 'A', updatedAt: '2026-01-01T00:00:00.000Z' as never },
        { id: SID_B, title: 'B', updatedAt: '2026-01-01T00:00:00.000Z' as never },
      ],
    });
    s = eventAction(s, SID_A, questionAskedEvent('rA1', 'req-A'));
    s = sessionReducer(s, {
      type: 'removeSession',
      sessionId: SID_A,
    });
    // A 的挂起缓存被清了
    expect(s.pendingQuestionsBySession[SID_A]).toBeUndefined();
    expect(s.pendingQuestion).toBeNull();
    expect(s.activeSessionId).toBeNull();
  });
});
