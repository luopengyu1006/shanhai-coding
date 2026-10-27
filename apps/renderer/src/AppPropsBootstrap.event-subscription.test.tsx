// §human-input §cross-restart-recovery §E bugfix：渲染端 IPC 事件订阅唯一性。
//   修复前 AppPropsBootstrap 与 StoreProvider 都订阅 api.onEvent，user.choice.recorded
//   / run.started 等事件会让 SessionStore 的 case 'user.choice.recorded' 跑 2 次，
//   导致同一事件 push 多份 StoreMessage（「我选了 pnpm」气泡重复 3 次）。
//   本测试断言契约：每个 IPC 事件只走一条路径进 SessionStore。
//
//   测试构造：手工模拟"AppPropsBootstrap 修复前 vs 修复后"的双订阅 vs 单订阅，
//   不挂真实 React 树（AppPropsBootstrap 的依赖链太杂，jsdom 装配链路长得不划算）。
//   重点：保证 SessionStore.dispatch 一条到位只被调 1 次（与历史 §Bug2 §Bug4
//   reducer 幂等性合并 —— reducer case 'user.choice.recorded' 不去重）。
//
//   历史背景：旧 §AskUserDialog 弹不出 / 用户看到 3 张择卡的根因就是双订阅。

import { type AgentEvent, asRunId, asSessionId, type IsoTimestamp } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createStubBridge } from './ipc/bridge.ts';
import type { StoreMessage } from './store/session-store.ts';
import { createSessionStore } from './store/session-store.ts';

const SID = asSessionId('s_event_sub_00000000000000000000000000');
const RUN = asRunId('r-event-sub');

function buildUserChoiceEvent(seq = 1): AgentEvent {
  return {
    kind: 'user.choice.recorded',
    sessionId: SID,
    runId: RUN,
    at: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
    message: {
      id: `m-uc-${seq}` as never,
      role: 'user_choice' as never,
      parts: [{ type: 'text' as const, text: 'pino' }],
      tokens: 0,
      createdAt: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
      compactionLevel: 0 as never,
      meta: {
        userChoice: {
          questions: [
            {
              question: 'Which logger?',
              header: 'Logger',
              multiSelect: false,
              options: [
                { label: 'pino', description: 'fast' },
                { label: 'winston', description: 'flexible' },
              ],
            },
          ],
          answers: [
            {
              questionIndex: 0,
              header: 'Logger',
              question: 'Which logger?',
              selectedLabels: ['pino'],
            },
          ],
          runId: RUN,
        },
      } as never,
    },
  };
}

describe('§E bugfix — IPC 事件订阅唯一性：SessionStore.dispatch 每事件只调 1 次', () => {
  it('修复前：双订阅（AppPropsBootstrap + StoreProvider 都在 dispatch）→ dispatch 仍 2 次，但 reducer 幂等兜底只出 1 张卡', () => {
    const bridge = createStubBridge();
    const store = createSessionStore();
    const dispatchSpy = vi.spyOn(store, 'dispatch');

    // 模拟历史 bug：两个 listener 都 dispatch 到 SessionStore。
    bridge.onEvent((env) => {
      // 模拟「修复前的 AppPropsBootstrap 订阅」：重复 dispatch
      store.dispatch({
        type: 'event',
        sessionId: env.sessionId,
        event: env.event as AgentEvent,
      });
    });
    bridge.onEvent((env) => {
      // 模拟「StoreProvider 的官方订阅」：dispatch
      store.dispatch({
        type: 'event',
        sessionId: env.sessionId,
        event: env.event as AgentEvent,
      });
    });

    bridge.emitEvent(SID, buildUserChoiceEvent());

    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    // §dedupe-fix：双订阅问题本身仍需避免（dispatch 2 次），但 reducer 现在按
    //   message id 幂等 —— 同一事件重复 dispatch 不会再 push 第二张 user_choice 卡。
    const msgs = store.getState().messagesBySession[SID] ?? [];
    const userChoice = msgs.filter((m: StoreMessage) => m.role === 'user_choice');
    expect(userChoice).toHaveLength(1);
  });

  it('修复后：单订阅（AppPropsBootstrap 不再 dispatch，仅 StoreProvider 推 SessionStore）→ 1 次 dispatch + 1 张卡', () => {
    const bridge = createStubBridge();
    const store = createSessionStore();
    const dispatchSpy = vi.spyOn(store, 'dispatch');

    // 模拟「修复后的 AppPropsBootstrap 订阅」：不 dispatch（只跑非 SessionStore 副作用）
    bridge.onEvent((_env) => {
      // 副作用如 scheduleDashboardV2Refresh / emitSyntheticBudgetUpdate / sessionDashboardDispatch
      // —— 这些走的是 DashboardV2 / SyntheticBudget / SessionDashboard store，不是 SessionStore
      //（测试只关注 SessionStore.dispatch 计数）
    });
    // 模拟「StoreProvider 的官方订阅」：唯一一条 dispatch 路径
    bridge.onEvent((env) => {
      store.dispatch({
        type: 'event',
        sessionId: env.sessionId,
        event: env.event as AgentEvent,
      });
    });

    bridge.emitEvent(SID, buildUserChoiceEvent());

    // 关键断言：每事件 SessionStore.dispatch 仅 1 次
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const msgs = store.getState().messagesBySession[SID] ?? [];
    const userChoice = msgs.filter((m: StoreMessage) => m.role === 'user_choice');
    expect(userChoice).toHaveLength(1);
    expect(userChoice[0]?.text).toBe('pino');
  });

  it('修复后：多事件（user.choice.recorded / run.started / message.completed）→ 每个事件 SessionStore 仅 1 次 dispatch', () => {
    const bridge = createStubBridge();
    const store = createSessionStore();
    const dispatchSpy = vi.spyOn(store, 'dispatch');

    // 模拟修复后的 AppPropsBootstrap（不 dispatch）
    bridge.onEvent((_env) => undefined);
    // 模拟 StoreProvider（dispatch）
    bridge.onEvent((env) => {
      store.dispatch({
        type: 'event',
        sessionId: env.sessionId,
        event: env.event as AgentEvent,
      });
    });

    bridge.emitEvent(SID, buildUserChoiceEvent());
    bridge.emitEvent(SID, {
      kind: 'run.started',
      runId: RUN,
      at: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
    });
    bridge.emitEvent(SID, {
      kind: 'message.completed',
      runId: RUN,
      message: {
        id: 'm1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'OK' }],
        tokens: 0 as never,
        createdAt: '2026-09-23T10:00:00.000Z' as IsoTimestamp,
        compactionLevel: 'none' as never,
        meta: {} as never,
      } as never,
    });

    // 3 个事件 × 1 个 dispatch 路径 = 3 次 dispatch
    expect(dispatchSpy).toHaveBeenCalledTimes(3);
  });

  it('sanity：单 listener 也保证 1 次 dispatch（基线对照）', () => {
    const bridge = createStubBridge();
    const store = createSessionStore();
    const dispatchSpy = vi.spyOn(store, 'dispatch');
    bridge.onEvent((env) => {
      store.dispatch({
        type: 'event',
        sessionId: env.sessionId,
        event: env.event as AgentEvent,
      });
    });
    bridge.emitEvent(SID, buildUserChoiceEvent());
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });
});
