// §human-input 完整链路 e2e：bridge.emitEvent → sessionStore reducer →
//   store.state.pendingQuestion 写好。
//   仅验证「事件到 store」这一步；不渲染 React（reducer 是纯函数）。

import { asRunId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { createHarness } from '../../test-utils/electron-harness.tsx';

describe('e2e ask_user: bridge → store', () => {
  it('bridge.emitEvent(question.asked) → sessionStore.pendingQuestion 写入', () => {
    const h = createHarness();
    // 显式激活 session（reducer 的 question.asked 分支不读 activeSessionId，但 AppProps
    // 投影会读 —— 模拟真实路径两处都用上）
    h.stores.sessionStore.dispatch({ type: 'setActive', sessionId: h.sessionId });

    h.dispatch({
      kind: 'question.asked',
      runId: asRunId('r-1'),
      requestId: 'req-1',
      questions: [
        {
          question: 'pick',
          header: 'Logger',
          options: [{ label: 'pino', description: 'fast' }],
          multiSelect: false,
        },
      ],
    });

    const state = h.stores.sessionStore.getState();
    expect(state.pendingQuestion).not.toBeNull();
    expect(state.pendingQuestion?.requestId).toBe('req-1');
    expect(state.busy).toBe(false);
  });

  it('busy=true → question.asked 把它降为 false', () => {
    const h = createHarness();
    // 直接走 reducer 路径（不走 harness 桥，因为 run.started 不在白名单内）
    h.stores.sessionStore.dispatch({ type: 'setActive', sessionId: h.sessionId });
    h.stores.sessionStore.dispatch({
      type: 'event',
      sessionId: h.sessionId,
      event: {
        kind: 'run.started',
        runId: asRunId('r-1'),
        at: new Date().toISOString() as never,
      },
    });
    expect(h.stores.sessionStore.getState().busy).toBe(true);

    // question.asked 走 bridge → harness 桥（已扩白名单）→ store
    h.dispatch({
      kind: 'question.asked',
      runId: asRunId('r-1'),
      requestId: 'req-1',
      questions: [],
    });
    expect(h.stores.sessionStore.getState().busy).toBe(false);
    expect(h.stores.sessionStore.getState().pendingQuestion).not.toBeNull();
  });
});
