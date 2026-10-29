// §human-input end-to-end path：模拟 kernel emit question.asked event
//   → 走 session-store reducer → AppPropsBootstrap 投影 → AskUserDialog 渲染。
//   用于排查「run 停了但弹窗没出来」的实际断点。

import { asRunId, asSessionId, EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { initialSessionState, sessionReducer } from './session-store.ts';

const SID = asSessionId('s-1');
const RID = asRunId('r-1');

function dispatchQuestionAsked(state = initialSessionState) {
  return sessionReducer(
    { ...state, activeSessionId: SID, busy: true },
    {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'question.asked',
        runId: RID,
        requestId: 'req-test',
        questions: [
          {
            question: 'pick one',
            header: 'Logger',
            options: [
              { label: 'pino', description: 'fast' },
              { label: 'winston', description: 'flexible' },
            ],
            multiSelect: false,
          },
        ],
      },
    },
  );
}

describe('e2e ask_user path', () => {
  it('question.asked → pendingQuestion 写入 + busy=false', () => {
    const s = dispatchQuestionAsked();
    expect(s.pendingQuestion).not.toBeNull();
    expect(s.pendingQuestion?.requestId).toBe('req-test');
    expect(s.busy).toBe(false);
  });

  it('pendingQuestion 投影给 AppProps 的逻辑（与 AppPropsBootstrap 一致）', () => {
    const s = dispatchQuestionAsked();
    // 模拟 [AppPropsBootstrap.tsx:672-682] 的投影代码
    const activeId = s.activeSessionId;
    const projectedPending =
      s.pendingQuestion !== null && activeId !== null
        ? {
            requestId: s.pendingQuestion.requestId,
            runId: s.pendingQuestion.runId,
            questions: s.pendingQuestion.questions,
          }
        : null;
    expect(projectedPending).not.toBeNull();
    expect(projectedPending?.requestId).toBe('req-test');
  });

  it('activeSessionId 为 null 时不投影（多 session 隔离）', () => {
    // §Bug2 §multi-session：active=null 时 reducer 不写 projected 字段，但**仍**
    //   写真值进 pendingQuestionsBySession 全量缓存 —— 切回到该 session 时立刻投影。
    const s = sessionReducer(
      initialSessionState, // activeSessionId: null
      {
        type: 'event',
        sessionId: SID,
        event: {
          kind: 'question.asked',
          runId: RID,
          requestId: 'req-test',
          questions: [],
        },
      },
    );
    // §Bug2 projected 字段保持 null —— UI 不弹卡（active 才能弹）
    expect(s.pendingQuestion).toBeNull();
    // §Bug2 全量缓存已写（切回时投影立刻出现）
    expect(s.pendingQuestionsBySession[SID]?.requestId).toBe('req-test');
  });

  it('user answers → pendingQuestion/clear 清空（重置成初值）', () => {
    const a = dispatchQuestionAsked();
    const b = sessionReducer(a, { type: 'pendingQuestion/clear' });
    expect(b.pendingQuestion).toBeNull();
    expect(b.busy).toBe(false);
  });

  // §Bug6 §stale-question：run 终态（非 awaiting_user）必须清掉本 run 的挂起项。
  //   修前 run.completed 不清 pendingQuestionsBySession —— 5min 超时后弹窗仍在，
  //   activeSessionBusy 由 pendingQuestion 驱动恒真，用户还能提交过期答案。
  it('run.completed(timeout) → 清掉本 run 的 pendingQuestion', () => {
    const a = dispatchQuestionAsked();
    const b = sessionReducer(a, {
      type: 'event',
      sessionId: SID,
      event: { kind: 'run.completed', runId: RID, status: 'timeout', usage: EMPTY_RUN_USAGE },
    });
    expect(b.pendingQuestionsBySession[SID]).toBeUndefined();
    expect(b.pendingQuestion).toBeNull();
  });

  it('run.completed(interrupted) → 清掉本 run 的 pendingQuestion（点中断可真正收尾）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID,
      event: { kind: 'run.started', runId: RID, at: '2026-10-28T00:00:00.000Z' as never },
    });
    s = dispatchQuestionAsked({ ...s, activeSessionId: SID });
    expect(s.pendingQuestion?.requestId).toBe('req-test');
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID,
      event: { kind: 'run.completed', runId: RID, status: 'interrupted', usage: EMPTY_RUN_USAGE },
    });
    expect(s.pendingQuestion).toBeNull();
    expect(s.pendingQuestionsBySession[SID]).toBeUndefined();
    expect(s.runsBySession[SID]?.[0]?.status).toBe('interrupted');
  });

  it('run.completed(awaiting_user) → 保留 pendingQuestion（弹窗要继续显示）', () => {
    const a = dispatchQuestionAsked();
    const b = sessionReducer(a, {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'run.completed',
        runId: RID,
        status: 'awaiting_user',
        usage: EMPTY_RUN_USAGE,
      },
    });
    expect(b.pendingQuestion?.requestId).toBe('req-test');
  });

  it('其它 run 的 run.completed 不清当前挂起（多 run / 子 agent 隔离）', () => {
    const a = dispatchQuestionAsked();
    const b = sessionReducer(a, {
      type: 'event',
      sessionId: SID,
      event: {
        kind: 'run.completed',
        runId: asRunId('r-other'),
        status: 'completed',
        usage: EMPTY_RUN_USAGE,
      },
    });
    expect(b.pendingQuestion?.requestId).toBe('req-test');
  });
});
