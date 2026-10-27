/**
 * §fix-catchup-dedupe 回归测试
 *
 *  场景：第二条消息发送后（默认流式未结束）点击左栏同一会话。
 *    - onSend 已乐观插入 id=user-<random> 的 user 消息；
 *    - onSelectSession 用 lastSeq 做增量 catch-up，会回放主进程落库的
 *      同一条消息（id=user-hist-<seq>-<sid>）；
 *    - 旧实现 `[...existing, ...incoming]` 裸追加 → 中栏出现两条相同 user 消息。
 *
 *  同时覆盖 P1：
 *    - 回放事件必须携带 EventStore.seq，交给 reducer 的 seq 守卫去重；
 *    - 已见过的边界事件（seq === lastSeq）不得再次应用。
 */
import { asSessionId } from '@shanhai/contracts';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import {
  createSessionStore,
  type SessionAction,
  type SessionStore,
  type StoreMessage,
} from '../store/session-store.ts';
import { SessionStoreContext } from '../store/use-session-store.tsx';
import { mergeHistoryUserMessages, useShanhaiActions } from './useShanhaiActions.ts';

const SID = asSessionId('sess_catchup_00000000000000000000');
const AT = '2026-10-21T10:00:00.000Z';

interface HistoryEventLite {
  seq: number;
  type: string;
  runId: string | null;
  at: string;
  payload: unknown;
}

function historyUserMessage(seq: number, text: string): HistoryEventLite {
  return {
    seq,
    type: 'message.appended',
    runId: null,
    at: AT,
    payload: {
      message: {
        id: `m-${seq}`,
        role: 'user',
        parts: [{ type: 'text', text }],
      },
    },
  };
}

function historyRunStarted(seq: number, runId: string): HistoryEventLite {
  return {
    seq,
    type: 'run.started',
    runId,
    at: AT,
    payload: { runId, at: AT },
  };
}

/** §human-input：user_choice 的 message.appended（appendUserChoice 落库形态） */
function historyUserChoice(
  seq: number,
  messageId: string,
  runId: string,
  text: string,
): HistoryEventLite {
  return {
    seq,
    type: 'message.appended',
    runId,
    at: AT,
    payload: {
      runId,
      message: {
        id: messageId,
        role: 'user_choice',
        parts: [{ type: 'text', text }],
        meta: {
          userChoice: {
            questions: [
              {
                question: 'Which logger?',
                header: 'Logger',
                multiSelect: false,
                options: [{ label: 'pino', description: 'fast' }],
              },
            ],
            answers: [
              {
                questionIndex: 0,
                header: 'Logger',
                question: 'Which logger?',
                selectedLabels: [text],
              },
            ],
            runId,
          },
        },
      },
    },
  };
}

function makeUserChoice(id: string, text: string, runId: string): StoreMessage {
  return {
    id,
    role: 'user_choice',
    text,
    timestamp: AT,
    meta: {
      userChoice: {
        questions: [],
        answers: [],
        runId,
      },
    },
  };
}

interface Harness {
  store: SessionStore;
  dispatched: SessionAction[];
  onSelectSession(id: string): void;
}

/** 构造 store + hook，并把 history.load 固定返回给定事件页 */
function setup(
  store: SessionStore,
  events: HistoryEventLite[],
  lastSeq: number,
  todos?: unknown,
): Harness {
  const dispatched: SessionAction[] = [];
  const rawDispatch = store.dispatch.bind(store);
  store.dispatch = (action: SessionAction): void => {
    dispatched.push(action);
    rawDispatch(action);
  };

  const api = {
    invoke: (async (channel: string) => {
      if (channel === 'shanhai.session.history.load') {
        return {
          ok: true,
          result: {
            sessionId: SID,
            events,
            lastSeq,
            meta: null,
          },
        };
      }
      if (channel === 'shanhai.session.todos') {
        return { ok: true, result: todos ?? {} };
      }
      return { ok: true, result: {} };
    }) as never,
    onEvent: () => () => undefined,
  } as unknown as ShanhaiApi;

  let captured: ReturnType<typeof useShanhaiActions> | null = null;
  function Probe(): ReactNode {
    captured = useShanhaiActions(api);
    return null;
  }
  renderToStaticMarkup(
    createElement(SessionStoreContext.Provider, { value: store }, createElement(Probe)),
  );
  if (!captured) throw new Error('hook not captured');
  const hook = captured as ReturnType<typeof useShanhaiActions>;
  return {
    store,
    dispatched,
    onSelectSession: (id: string) => hook.onSelectSession(id),
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function makeOptimisticUser(id: string, text: string): StoreMessage {
  return { id, role: 'user', text, timestamp: AT };
}

describe('mergeHistoryUserMessages — 幂等合并', () => {
  it('用持久化消息原位替换同文本的乐观消息，不产生第二条', () => {
    const existing = [makeOptimisticUser('user-abc', '第二条消息')];
    const incoming: StoreMessage[] = [
      { id: `user-hist-6-${SID}`, role: 'user', text: '第二条消息', timestamp: AT },
    ];
    const merged = mergeHistoryUserMessages(existing, incoming);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe(`user-hist-6-${SID}`);
  });

  it('同一条事件重复回放（id 相同）不会追加', () => {
    const persisted: StoreMessage = {
      id: `user-hist-6-${SID}`,
      role: 'user',
      text: '第二条消息',
      timestamp: AT,
    };
    const merged = mergeHistoryUserMessages([persisted], [persisted]);
    expect(merged).toHaveLength(1);
  });

  it('用户真的连发两条相同文本时保留两条', () => {
    const existing = [makeOptimisticUser('user-a', '继续'), makeOptimisticUser('user-b', '继续')];
    const incoming: StoreMessage[] = [
      { id: 'user-hist-6-x', role: 'user', text: '继续', timestamp: AT },
      { id: 'user-hist-9-x', role: 'user', text: '继续', timestamp: AT },
    ];
    const merged = mergeHistoryUserMessages(existing, incoming);
    expect(merged).toHaveLength(2);
    expect(merged.map((m) => m.id)).toEqual(['user-hist-6-x', 'user-hist-9-x']);
  });

  it('system 消息不做文本对账，只按 id 去重', () => {
    const existing: StoreMessage[] = [
      { id: 'system-1', role: 'system', text: '错误提示', timestamp: AT },
    ];
    const incoming: StoreMessage[] = [
      { id: 'system-hist-7-x', role: 'system', text: '错误提示', timestamp: AT },
    ];
    const merged = mergeHistoryUserMessages(existing, incoming);
    expect(merged).toHaveLength(2);
  });

  // §dedupe-fix：老数据 / 旧版本下 live 卡与落库 message 的 id 派生规则不同，
  //   此时按 meta.userChoice.runId 原位替换，避免「我选了 X」出现两张。
  it('user_choice：id 不同但 runId 相同 → 原位替换，不产生第二张', () => {
    const existing = [makeUserChoice('user_choice-live-m-uc-1', 'pino', 'r-ask')];
    const incoming = [makeUserChoice(`user_choice-hist-43-${SID}`, 'pino', 'r-ask')];
    const merged = mergeHistoryUserMessages(existing, incoming);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe(`user_choice-hist-43-${SID}`);
  });

  it('user_choice：不同 runId（两轮问答）即使答案文本相同也保留两张', () => {
    const existing = [makeUserChoice('user_choice-m-1', 'pino', 'r-ask-1')];
    const incoming = [makeUserChoice('user_choice-m-2', 'pino', 'r-ask-2')];
    const merged = mergeHistoryUserMessages(existing, incoming);
    expect(merged).toHaveLength(2);
  });
});

describe('onSelectSession 增量 catch-up — 回归', () => {
  it('第二条消息不回显两次（乐观消息被持久化消息替换）', async () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'seed',
      messagesBySession: {
        [SID]: [
          { id: 'user-first', role: 'user', text: '第一条消息', timestamp: AT },
          makeOptimisticUser('user-second', '第二条消息'),
        ],
      },
    });
    store.dispatch({ type: 'setLastSeq', sessionId: SID, lastSeq: 5 });

    const harness = setup(
      store,
      [historyUserMessage(6, '第二条消息'), historyRunStarted(7, 'r2')],
      7,
    );

    await act(async () => {
      harness.onSelectSession(SID);
      await flushMicrotasks();
    });

    const messages = store.getState().messagesBySession[SID] ?? [];
    const hits = messages.filter((m) => m.role === 'user' && m.text === '第二条消息');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe(`user-hist-6-${SID}`);
    // 第一条消息不受影响
    expect(messages.filter((m) => m.text === '第一条消息')).toHaveLength(1);
    // lastSeq 推进到本页末尾
    expect(store.getState().lastSeqBySession[SID]).toBe(7);
  });

  // §dedupe-fix：答完 ask_user 后立刻切回会话（resume run 的首个带 seq 事件还没到）
  //   时，catch-up 会回放刚刚落库的 user_choice message —— 与实时卡同 id，只保留一张。
  it('user_choice：实时卡 + catch-up 回放同 message.id → 只保留 1 张', async () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'seed',
      messagesBySession: {
        [SID]: [makeUserChoice('user_choice-m-uc-1', 'pino', 'r-ask')],
      },
    });
    store.dispatch({ type: 'setLastSeq', sessionId: SID, lastSeq: 42 });

    const harness = setup(
      store,
      [historyUserChoice(43, 'm-uc-1', 'r-ask', 'pino'), historyRunStarted(44, 'r-resume')],
      44,
    );

    await act(async () => {
      harness.onSelectSession(SID);
      await flushMicrotasks();
    });

    const cards = (store.getState().messagesBySession[SID] ?? []).filter(
      (m) => m.role === 'user_choice',
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.id).toBe('user_choice-m-uc-1');
    // lastSeq 推过 user_choice 的 seq → 下次 catch-up 不会再回放它
    expect(store.getState().lastSeqBySession[SID]).toBe(44);
  });

  it('回放事件携带 seq，已见过的边界事件被 reducer seq 守卫拒绝', async () => {
    const store = createSessionStore();
    store.dispatch({ type: 'setLastSeq', sessionId: SID, lastSeq: 7 });

    // 模拟旧 readEventsForSession(seq >= fromSeq) 的边界事件：seq === lastSeq
    const harness = setup(
      store,
      [historyRunStarted(7, 'r-stale'), historyUserMessage(8, '新消息')],
      8,
    );

    await act(async () => {
      harness.onSelectSession(SID);
      await flushMicrotasks();
    });

    const replayed = harness.dispatched.filter(
      (a): a is Extract<SessionAction, { type: 'event' }> =>
        a.type === 'event' && a.event.kind !== 'todo.updated',
    );
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.seq).toBe(7);
    // seq 守卫应拒绝该事件 → 不会创建 run 记录
    expect(store.getState().runsBySession[SID]).toBeUndefined();
    // 新的 user 消息只出现一次
    const hits = (store.getState().messagesBySession[SID] ?? []).filter(
      (m) => m.role === 'user' && m.text === '新消息',
    );
    expect(hits).toHaveLength(1);
  });

  // P2-9：todo_write 已落库 —— 历史回放也能恢复任务条（不依赖额外 IPC 读取）
  it('历史回放 todo.updated 恢复任务条', async () => {
    const store = createSessionStore();
    const items = [{ id: 't1', content: 'A', status: 'pending', priority: 'medium' }];
    const harness = setup(
      store,
      [
        {
          seq: 4,
          type: 'todo.updated',
          runId: null,
          at: AT,
          payload: {
            items,
            progress: { pending: 1, in_progress: 0, completed: 0, cancelled: 0 },
          },
        },
      ],
      4,
    );

    await act(async () => {
      harness.onSelectSession(SID);
      await flushMicrotasks();
    });

    expect(store.getState().todosBySession[SID]).toEqual(items);
  });

  // P2-9：todo.updated 只在写入时下发 —— 切会话要显式拉一次快照
  it('切会话时用 session.todos 回填任务条', async () => {
    const store = createSessionStore();
    const items = [{ id: 't1', content: 'A', status: 'in_progress', priority: 'high' }];
    const harness = setup(store, [], 0, {
      items,
      progress: { pending: 0, in_progress: 1, completed: 0, cancelled: 0 },
    });

    await act(async () => {
      harness.onSelectSession(SID);
      await flushMicrotasks();
    });

    expect(store.getState().todosBySession[SID]).toEqual(items);
  });
});
