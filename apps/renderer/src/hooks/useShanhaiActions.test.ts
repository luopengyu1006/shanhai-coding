import type { SessionId } from '@shanhai/contracts';
import { asRunId, asSessionId } from '@shanhai/contracts';
import type { ReactNode } from 'react';
import { createElement, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createStubBridge } from '../ipc/bridge.ts';
import { createSessionStore } from '../store/session-store.ts';
import { SessionStoreContext } from '../store/use-session-store.tsx';
import {
  buildHistoryForSend,
  cryptoRandomId,
  DEV_FAKE_REPLY,
  makeMessage,
  mergeSessionList,
  useShanhaiActions,
} from './useShanhaiActions.ts';

describe('useShanhaiActions helpers', () => {
  it('cryptoRandomId 返回 16 字符 hex', () => {
    const id = cryptoRandomId();
    expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('makeMessage 构造正确的 message 形状', () => {
    const m = makeMessage('user', '你好');
    expect(m.role).toBe('user');
    expect(m.text).toBe('你好');
    expect(m.id).toMatch(/^user-[0-9a-f]{16}$/);
    expect(typeof m.timestamp).toBe('string');
  });

  it('DEV_FAKE_REPLY 对「你好」返回包含「烛龙」+「dev mock」', () => {
    const r = DEV_FAKE_REPLY('你好');
    expect(r).toContain('烛龙');
    expect(r.toLowerCase()).toContain('dev mock');
  });

  it('DEV_FAKE_REPLY 对任意文本回一段说明', () => {
    const r = DEV_FAKE_REPLY('随便问个东西');
    expect(r.length).toBeGreaterThan(0);
    expect(r).toContain('烛龙');
  });

  it('DEV_FAKE_REPLY 对空文本返回空字符串', () => {
    expect(DEV_FAKE_REPLY('')).toBe('');
    expect(DEV_FAKE_REPLY('   ')).toBe('');
  });

  it('DEV_FAKE_REPLY 识别 hello/hi/hey', () => {
    expect(DEV_FAKE_REPLY('hello')).toContain('hello');
    expect(DEV_FAKE_REPLY('Hi!')).toMatch(/hi[!.]?/i);
  });
});

describe('buildHistoryForSend — §Bug-fix history 拼装', () => {
  it('空输入 → 空数组', () => {
    expect(buildHistoryForSend(undefined, undefined)).toEqual([]);
    expect(buildHistoryForSend([], [])).toEqual([]);
  });

  it('仅 user 消息 → 直接转 user turn', () => {
    const out = buildHistoryForSend(
      [{ id: 'u1', role: 'user', text: '你好', timestamp: '2026-10-14T01:00:00.000Z' }],
      [],
    );
    expect(out).toEqual([{ role: 'user', content: '你好' }]);
  });

  it('system 消息转成 system turn', () => {
    const out = buildHistoryForSend(
      [{ id: 's1', role: 'system', text: 'dev-mock', timestamp: '2026-10-14T01:00:00.000Z' }],
      [],
    );
    expect(out).toEqual([{ role: 'system', content: 'dev-mock' }]);
  });

  it('user 消息 + 已完成 assistant run 按时间交错合并', () => {
    const out = buildHistoryForSend(
      [
        { id: 'u1', role: 'user', text: '第一问', timestamp: '2026-10-14T01:00:00.000Z' },
        { id: 'u2', role: 'user', text: '第二问', timestamp: '2026-10-14T01:00:02.000Z' },
      ],
      [
        { text: '第一答', startedAt: '2026-10-14T01:00:01.000Z' },
        { text: '第二答', startedAt: '2026-10-14T01:00:03.000Z' },
      ],
    );
    expect(out).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: '第二问' },
      { role: 'assistant', content: '第二答' },
    ]);
  });

  it('空文本的 assistant run 被丢弃（streaming 残留）', () => {
    const out = buildHistoryForSend(
      [{ id: 'u1', role: 'user', text: 'hi', timestamp: '2026-10-14T01:00:00.000Z' }],
      [
        { text: '', startedAt: '2026-10-14T01:00:01.000Z' },
        { text: 'real answer', startedAt: '2026-10-14T01:00:02.000Z' },
      ],
    );
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'real answer' },
    ]);
  });

  it('同时间戳时 user 先于 assistant', () => {
    const out = buildHistoryForSend(
      [{ id: 'u1', role: 'user', text: 'u', timestamp: '2026-10-14T01:00:00.000Z' }],
      [{ text: 'a', startedAt: '2026-10-14T01:00:00.000Z' }],
    );
    expect(out).toEqual([
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' },
    ]);
  });
});

// ─── §C+.6 — onCreateSession 必须把 sid 加进 store.sessions（左 sidebar 才能渲染新条目） ─────────────

type Actions = ReturnType<typeof useShanhaiActions>;
type CaptureRef = { current: Actions | null };

/**
 * 同步渲染一个调用 hook 的子树，把 hook 返回值快照到 ref。
 * 与 hooks/panels/panels.test.tsx 用同一范式（renderToStaticMarkup + useEffect）。
 */
function captureActionsWithStore(
  store: ReturnType<typeof createSessionStore>,
  bridge: Parameters<typeof useShanhaiActions>[0],
  deps?: Parameters<typeof useShanhaiActions>[1],
): CaptureRef {
  const ref: CaptureRef = { current: null };
  function Probe(): ReactNode {
    ref.current = useShanhaiActions(bridge, deps ?? {});
    useEffect(() => {});
    return null;
  }
  const html = renderToStaticMarkup(
    createElement(SessionStoreContext.Provider, { value: store }, createElement(Probe)),
  );
  expect(typeof html).toBe('string');
  return ref;
}

describe('useShanhaiActions.onCreateSession（§P2-A：仅清 UI，不创建会话）', () => {
  it('dev 路径（api=null）：只清 activeSessionId，不动 sessions 列表', async () => {
    const store = createSessionStore();
    // 预置一条 sid 模拟「先有 active 会话」的初始状态
    store.dispatch({ type: 'setActive', sessionId: 's_existing' as SessionId });
    const ref = captureActionsWithStore(store, null);
    expect(ref.current).not.toBeNull();
    await ref.current?.onCreateSession();
    // §P2-A：sessions 列表不动；activeSessionId 置空
    expect(store.getState().sessions).toHaveLength(0);
    expect(store.getState().activeSessionId).toBeNull();
  });

  it('IPC 路径（api 存在）：不发 shanhai.session.create，仅清 activeSessionId', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let createInvoked = 0;
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.create') {
        createInvoked += 1;
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessionId: 'should_not_be_used' } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    store.dispatch({ type: 'setActive', sessionId: 's_existing' as SessionId });
    const ref = captureActionsWithStore(store, bridge);
    expect(ref.current).not.toBeNull();
    await ref.current?.onCreateSession();
    // §P2-A：不能调 create，sessions 列表不动
    expect(createInvoked).toBe(0);
    expect(store.getState().sessions).toHaveLength(0);
    expect(store.getState().activeSessionId).toBeNull();
  });

  it('连点两次「+ 新建」：sessions 列表保持 0 条（不累积空会话）', async () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    await ref.current?.onCreateSession();
    await ref.current?.onCreateSession();
    expect(store.getState().sessions).toHaveLength(0);
    expect(store.getState().activeSessionId).toBeNull();
  });
});

describe('useShanhaiActions.ensureActiveSession（§P2-B：dev 模式不复入 sidebar）', () => {
  it('onSend 在无 active 时建 dev sid → activeSessionId 填上，但 sessions 列表保持 0 条（避免堆空会话）', async () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    await ref.current?.onSend('hi');
    // onSend 是同步发起 + 异步 ensure；等待 resolve
    await new Promise((r) => setTimeout(r, 0));
    const state = store.getState();
    expect(state.activeSessionId).not.toBeNull();
    // §P2-B：dev 模式下 sessions 列表不再被 addSessionToStore；避免空会话堆积
    expect(state.sessions).toHaveLength(0);
    // active 的是固定 sid（__dev_local__），不是随机 dev-xxx
    expect(state.activeSessionId).toBe('__dev_local__');
  });

  it('onSend 重复发消息：activeSessionId 一直复用 __dev_local__，不重复入栏', async () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    await ref.current?.onSend('hi');
    await new Promise((r) => setTimeout(r, 0));
    await ref.current?.onSend('hi again');
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getState().activeSessionId).toBe('__dev_local__');
    expect(store.getState().sessions).toHaveLength(0);
  });
});

// ─── §19 M5+ / v1.92+ Models-rescue：ensureActiveSession 把当前 modelId 透传给 session.create ──

describe('useShanhaiActions.ensureActiveSession — modelId 透传（§Models-rescue）', () => {
  // §回归 §Models-rescue：旧版 session.create 收 {} → session.active_model_id 写 NULL →
  //   chat adapter 落 echo provider，用户感知"配了模型但没回应"。新版必须把
  //   getCurrentModelId() 拿到的当前 modelId 透传出去。
  it('getCurrentModelId 返 m-xxx → session.create params 含 modelId=m-xxx', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    const capturedParams: Array<unknown> = [];
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel === 'shanhai.session.create') {
        capturedParams.push(params);
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessionId: 's-new' } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge, {
      getCurrentModelId: () => 'm-gpt4o',
    });
    expect(ref.current).not.toBeNull();
    await ref.current?.onSend('hi');
    await new Promise((r) => setTimeout(r, 0));
    expect(capturedParams.length).toBeGreaterThan(0);
    const first = capturedParams[0] as { modelId?: unknown };
    expect(first?.modelId).toBe('m-gpt4o');
  });

  it('getCurrentModelId 返 null → session.create params 是 {}（不带 modelId 字段）', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    const capturedParams: Array<unknown> = [];
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel === 'shanhai.session.create') {
        capturedParams.push(params);
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessionId: 's-new' } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge, {
      getCurrentModelId: () => null,
    });
    expect(ref.current).not.toBeNull();
    await ref.current?.onSend('hi');
    await new Promise((r) => setTimeout(r, 0));
    expect(capturedParams.length).toBeGreaterThan(0);
    const first = capturedParams[0] as { modelId?: unknown };
    expect(first).not.toHaveProperty('modelId');
  });

  it('getCurrentModelId 实时：第一次发 modelId=A，第二次发 modelId=B（getter 反映外部 state）', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    const capturedParams: Array<unknown> = [];
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel === 'shanhai.session.create') {
        capturedParams.push(params);
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessionId: `s-${capturedParams.length}` } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    // 模拟 AppPropsBootstrap 的 currentModelId state —— 第一次 onSend 时是 A，
    //   第二次（清 active + 再发）是 B
    const stateRef: { current: string | null } = { current: 'm-A' };
    const ref = captureActionsWithStore(store, bridge, {
      getCurrentModelId: () => stateRef.current,
    });
    expect(ref.current).not.toBeNull();
    await ref.current?.onSend('hi A');
    await new Promise((r) => setTimeout(r, 0));
    // 切到 B 后清 active，再发
    stateRef.current = 'm-B';
    store.dispatch({ type: 'setActive', sessionId: null });
    await ref.current?.onSend('hi B');
    await new Promise((r) => setTimeout(r, 0));
    expect(capturedParams.length).toBe(2);
    const first = capturedParams[0] as { modelId?: unknown };
    const second = capturedParams[1] as { modelId?: unknown };
    expect(first?.modelId).toBe('m-A');
    expect(second?.modelId).toBe('m-B');
  });
});

// ─── §P2-C2 — 启动装载 sessions 列表 + lastActive 恢复 ────────────────

describe('useShanhaiActions.bootstrapSessionList（§P2-C2：重启恢复）', () => {
  it('dev 路径（api=null）→ 直接返，不调 IPC', async () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    await ref.current?.bootstrapSessionList();
    expect(store.getState().sessions).toEqual([]);
  });

  it('IPC 路径：history.list 返 sessions → setSessions 写 store', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.history.list') {
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: {
            sessions: [
              { id: 's_old_1', title: '旧会话 1', updatedAt: '2026-01-02T00:00:00.000Z' },
              { id: 's_old_2', title: '旧会话 2', updatedAt: '2026-01-01T00:00:00.000Z' },
            ],
          } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.bootstrapSessionList();
    expect(store.getState().sessions).toHaveLength(2);
    expect(store.getState().sessions[0]?.id).toBe('s_old_1');
    expect(store.getState().sessions[0]?.title).toBe('旧会话 1');
  });

  it('history.list 返空数组 → store.sessions=[]，不抛', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.history.list') {
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessions: [] } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.bootstrapSessionList();
    expect(store.getState().sessions).toEqual([]);
  });

  it('history.list ok=false → 静默 no-op（§0.1 hard rule 10）', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.history.list') {
        return {
          channel,
          requestId: requestId as never,
          ok: false,
          error: { code: 'E_INTERNAL', userMessage: 'fail', retryable: false } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.bootstrapSessionList();
    expect(store.getState().sessions).toEqual([]);
  });
});

// ─── §remote-sync-list — 定时回查会话列表（飞书/CLI 新建会话） ──────────────

describe('useShanhaiActions.refreshSessionList（§remote-sync-list）', () => {
  it('无变化不写 store；新增会话才 setSessions 且不动激活会话', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let sessions = [{ id: 's1', title: '会话 1', updatedAt: '2026-01-01T00:00:00.000Z' }];
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.history.list') {
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessions } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    expect(await ref.current?.refreshSessionList()).toBe(true);
    expect(store.getState().sessions).toHaveLength(1);
    store.dispatch({ type: 'setActive', sessionId: 's1' as never });
    // 第二次：内容没变 → 返回 false（不重复 dispatch）
    expect(await ref.current?.refreshSessionList()).toBe(false);
    // 飞书侧新建了一个会话 → 下一次回查就能看到
    sessions = [
      { id: 's2', title: '飞书 · 新任务', updatedAt: '2026-01-02T00:00:00.000Z' },
      ...sessions,
    ];
    expect(await ref.current?.refreshSessionList()).toBe(true);
    expect(store.getState().sessions).toHaveLength(2);
    expect(store.getState().sessions[0]?.id).toBe('s2');
    expect(store.getState().activeSessionId).toBe('s1');
  });

  // §Sidebar-order-v2（真实 bug 回归）：
  //   运行中会话的 updated_at 每 3s 被刷新 → 旧逻辑每次轮询都判定「列表变了」
  //   → setSessions 整数组替换 → 侧栏重渲染 + 排序抖动 → 整个侧栏看起来在跳，
  //   且主区跟着重渲染（用户观感：当前会话「重新加载了一下」）。
  //   修复：轮询**不写回 updatedAt**，也不因它而 dispatch。
  it('运行中会话 updatedAt 抖动 → 不重排、不 dispatch（侧栏不跳、主区不重载）', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    // 后端按 updated_at DESC 返回 → 初始顺序 s2 在前、s1 在后
    let sessions = [
      { id: 's1', title: '会话 1', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 's2', title: '会话 2', updatedAt: '2026-01-02T00:00:00.000Z' },
    ];
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.history.list') {
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessions } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    expect(await ref.current?.refreshSessionList()).toBe(true);
    expect(store.getState().sessions.map((s) => s.id)).toEqual(['s2', 's1']);

    // s1 开始跑 → 后端 updated_at 变成最新 → incoming 顺序变成 [s1, s2]
    sessions = [
      { id: 's1', title: '会话 1', updatedAt: '2026-01-03T00:00:00.000Z' },
      { id: 's2', title: '会话 2', updatedAt: '2026-01-02T00:00:00.000Z' },
    ];
    // 关键：只有 updatedAt 变了 → **不 dispatch**（changed=false）
    expect(await ref.current?.refreshSessionList()).toBe(false);
    // 顺序不变（s1 仍在原位，**没有被顶到最上**），且本地 updatedAt 未被后端抖动污染
    expect(store.getState().sessions.map((s) => s.id)).toEqual(['s2', 's1']);
    expect(store.getState().sessions[1]?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('新增会话 → 采用新顺序（id 集合变了才重排）', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let sessions = [{ id: 's1', title: '会话 1', updatedAt: '2026-01-01T00:00:00.000Z' }];
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.history.list') {
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessions } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.refreshSessionList();
    sessions = [
      { id: 's2', title: '新会话', updatedAt: '2026-01-05T00:00:00.000Z' },
      { id: 's1', title: '会话 1', updatedAt: '2026-01-01T00:00:00.000Z' },
    ];
    expect(await ref.current?.refreshSessionList()).toBe(true);
    expect(store.getState().sessions.map((s) => s.id)).toEqual(['s2', 's1']);
  });
});

describe('mergeSessionList（§Sidebar-order-v2 纯函数）', () => {
  const mk = (id: string, updatedAt: string, title = `T-${id}`) =>
    ({ id, title, updatedAt }) as never;

  it('id 集合相同 → 保持当前顺序，且**不因 updatedAt 变化而改写**', () => {
    // 后端 updated_at 每个 delta 都变 → 写回它会让排序键高频抖动。
    //   本地排序键只由 touchSession（用户可见里程碑）驱动。
    const current = [mk('a', '2026-01-01T00:00:00.000Z'), mk('b', '2026-01-02T00:00:00.000Z')];
    const incoming = [mk('b', '2026-01-09T00:00:00.000Z'), mk('a', '2026-01-08T00:00:00.000Z')];
    const r = mergeSessionList(current, incoming);
    expect(r.sessions.map((s) => s.id)).toEqual(['a', 'b']);
    expect(r.changed).toBe(false);
    expect(r.sessions[0]?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('title 变化 → changed=true 且只改 title（顺序不动）', () => {
    const current = [mk('a', '2026-01-01T00:00:00.000Z'), mk('b', '2026-01-02T00:00:00.000Z')];
    const incoming = [
      mk('b', '2026-01-02T00:00:00.000Z', '新标题'),
      mk('a', '2026-01-01T00:00:00.000Z'),
    ];
    const r = mergeSessionList(current, incoming);
    expect(r.changed).toBe(true);
    expect(r.sessions.map((s) => s.id)).toEqual(['a', 'b']);
    expect(r.sessions[1]?.title).toBe('新标题');
  });

  it('id 集合相同且字段无变化 → changed=false（不触发重渲染）', () => {
    const current = [mk('a', '2026-01-01T00:00:00.000Z')];
    const incoming = [mk('a', '2026-01-01T00:00:00.000Z')];
    const r = mergeSessionList(current, incoming);
    expect(r.changed).toBe(false);
  });

  it('id 集合不同（新增）→ 采用 incoming 顺序', () => {
    const current = [mk('a', '2026-01-01T00:00:00.000Z')];
    const incoming = [mk('b', '2026-01-02T00:00:00.000Z'), mk('a', '2026-01-01T00:00:00.000Z')];
    const r = mergeSessionList(current, incoming);
    expect(r.sessions.map((s) => s.id)).toEqual(['b', 'a']);
    expect(r.changed).toBe(true);
  });

  it('id 集合不同（删除）→ 采用 incoming 顺序', () => {
    const current = [mk('a', '2026-01-01T00:00:00.000Z'), mk('b', '2026-01-02T00:00:00.000Z')];
    const incoming = [mk('b', '2026-01-02T00:00:00.000Z')];
    const r = mergeSessionList(current, incoming);
    expect(r.sessions.map((s) => s.id)).toEqual(['b']);
    expect(r.changed).toBe(true);
  });

  it('current 为空 → 直接采用 incoming', () => {
    const incoming = [mk('a', '2026-01-01T00:00:00.000Z')];
    const r = mergeSessionList([], incoming);
    expect(r.sessions.map((s) => s.id)).toEqual(['a']);
    expect(r.changed).toBe(true);
  });
});

describe('useShanhaiActions.onSelectSession（§P2-D：按需加载历史 events）', () => {
  it('IPC 路径：切换到历史 session → 调 history.load → seed messagesBySession', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let historyLoadCalled = 0;
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.history.load') {
        historyLoadCalled += 1;
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: {
            sessionId: 's_old',
            events: [
              {
                seq: 1,
                type: 'message.appended',
                runId: null,
                at: '2026-01-01T00:00:00.000Z',
                payload: {
                  message: {
                    role: 'user',
                    parts: [{ text: '第一句' }],
                  },
                },
              },
              {
                seq: 2,
                type: 'message.appended',
                runId: null,
                at: '2026-01-01T00:00:01.000Z',
                payload: {
                  message: {
                    role: 'assistant',
                    parts: [{ type: 'text', text: '回声（run 流不重放，丢弃）' }],
                  },
                },
              },
              {
                seq: 3,
                type: 'message.appended',
                runId: null,
                at: '2026-01-01T00:00:02.000Z',
                payload: {
                  message: {
                    role: 'system',
                    parts: [{ text: '系统提示' }],
                  },
                },
              },
            ],
            lastSeq: 3,
            meta: null,
          } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    ref.current?.onSelectSession('s_old');
    // 等异步 resolve
    await new Promise((r) => setTimeout(r, 10));
    expect(historyLoadCalled).toBe(1);
    // §P2-D-fix：user / system 消息进 messagesBySession；assistant 走 reduceEvent → runsBySession
    const messages = store.getState().messagesBySession['s_old' as SessionId];
    expect(messages).toBeDefined();
    expect(messages?.map((m) => m.role)).toEqual(['user', 'system']);
    expect(messages?.[0]?.text).toBe('第一句');
    expect(messages?.[1]?.text).toBe('系统提示');
    // assistant 走 runsBySession：message.completed 投影后应该有 1 条 RunRecord
    const runs = store.getState().runsBySession['s_old' as SessionId];
    expect(runs).toBeDefined();
    expect(runs).toHaveLength(1);
    expect(runs?.[0]?.text).toBe('回声（run 流不重放，丢弃）');
  });

  it('已有 messages 仍触发 catch-up（PLAN P3：按 lastSeq 增量同步）', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let historyLoadCalled = 0;
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel === 'shanhai.session.history.load') {
        historyLoadCalled += 1;
        // docs/PLAN-multi-session-parallel P3：fromSeq 来自 store.lastSeqBySession
        const p = params as { fromSeq?: number };
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { events: [], lastSeq: 7, meta: null, fromSeqEcho: p.fromSeq } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    store.dispatch({
      type: 'seed',
      messagesBySession: {
        [asSessionId('s_existing')]: [
          {
            id: 'user-pre',
            role: 'user',
            text: '已经载入',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    });
    const ref = captureActionsWithStore(store, bridge);
    ref.current?.onSelectSession('s_existing');
    await new Promise((r) => setTimeout(r, 10));
    // P3 修订：始终调 catch-up；初次 lastSeq=0 → 全量；后续 lastSeq=N → 增量。
    expect(historyLoadCalled).toBe(1);
    // reducer 收到 lastSeq=7 后写 store
    expect(store.getState().lastSeqBySession[asSessionId('s_existing')]).toBe(7);
  });

  // §human-input §cross-session-recovery：切会话时调 listPending 恢复挂起的 ask_user
  it('IPC 路径：切到 session → 调 humanInput.listPending → 恢复 pendingQuestion', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let listPendingParams: unknown = null;
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel === 'shanhai.humanInput.listPending') {
        listPendingParams = params;
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: {
            pending: [
              {
                requestId: 'req-ask-1',
                sessionId: 's_ask' as never,
                runId: asRunId('r-ask-1'),
                toolCallId: 'tc-1' as never,
                questions: [
                  {
                    question: '选哪个方案？',
                    header: '方案',
                    options: [
                      { label: 'A', description: '方案A' },
                      { label: 'B', description: '方案B' },
                    ],
                    multiSelect: false,
                  },
                ],
                createdAt: '2026-01-01T00:00:00.000Z' as never,
              },
            ],
          } as never,
          at: new Date().toISOString() as never,
        };
      }
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { stub: true, channel } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    ref.current?.onSelectSession('s_ask');
    await new Promise((r) => setTimeout(r, 20));
    // listPending 带了 sessionId 参数（仅拉该会话的挂起提问）
    expect(listPendingParams).toEqual({ sessionId: 's_ask' });
    // pendingQuestionsBySession[s_ask] 被填充
    const pending = store.getState().pendingQuestionsBySession[asSessionId('s_ask')];
    expect(pending).toBeDefined();
    expect(pending?.requestId).toBe('req-ask-1');
    expect(pending?.questions[0]?.question).toBe('选哪个方案？');
    // activeSessionId === s_ask → pendingQuestion 投影为该挂起项
    expect(store.getState().pendingQuestion?.requestId).toBe('req-ask-1');
  });

  it('dev 路径（api=null）：只切 activeSessionId，不发 IPC', () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    ref.current?.onSelectSession('s_dev');
    expect(store.getState().activeSessionId).toBe('s_dev');
  });

  // docs/PLAN-multi-session-parallel P11：分页 catch-up
  it('P11: 大事件量分批拉，每次 lastSeq 推进', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let callCount = 0;
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel !== 'shanhai.session.history.load') {
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: {} as never,
          at: new Date().toISOString() as never,
        };
      }
      callCount += 1;
      const p = params as { fromSeq?: number; limit?: number };
      const fromSeq = p.fromSeq ?? 0;
      const limit = p.limit ?? 200;
      // 第一页返 200 条（满页 → 继续拉），第二页返 50 条（未满 → 终止）。
      const count = callCount === 1 ? limit : 50;
      const events = Array.from({ length: count }, (_, i) => ({
        seq: fromSeq + i + 1,
        type: 'message.appended',
        runId: null,
        at: '2026-01-01T00:00:00.000Z',
        payload: {
          message: {
            role: 'user' as const,
            parts: [{ type: 'text', text: `e${fromSeq + i + 1}` }],
          },
        },
      }));
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: {
          sessionId: 's_big',
          events,
          lastSeq: fromSeq + count,
          meta: null,
        } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    ref.current?.onSelectSession('s_big');
    await new Promise((r) => setTimeout(r, 30));
    expect(callCount).toBe(2);
    expect(store.getState().lastSeqBySession[asSessionId('s_big')]).toBe(250);
  });

  it('P11: 单页 < limit → 仅 1 次 IPC', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let callCount = 0;
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      if (channel !== 'shanhai.session.history.load') return { ok: true } as never;
      callCount += 1;
      const p = params as { fromSeq?: number };
      const fromSeq = p.fromSeq ?? 0;
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: {
          sessionId: 's_small',
          events: [
            {
              seq: fromSeq + 1,
              type: 'message.appended',
              runId: null,
              at: '2026-01-01T00:00:00.000Z',
              payload: {
                message: {
                  role: 'user' as const,
                  parts: [{ type: 'text', text: 'only' }],
                },
              },
            },
          ],
          lastSeq: fromSeq + 1,
          meta: null,
        } as never,
        at: new Date().toISOString() as never,
      };
    });
    const ref = captureActionsWithStore(store, bridge);
    ref.current?.onSelectSession('s_small');
    await new Promise((r) => setTimeout(r, 30));
    expect(callCount).toBe(1);
  });
});

// ─── §P2-D — deleteSessions（单条 / 全清 / IPC / dev 三态） ─────────────────

describe('useShanhaiActions.deleteSessions（§P2-D：删 / 全清）', () => {
  it('IPC 路径：传 ids → 调 shanhai.session.delete + 本地 dispatch removeSession', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    let invokedWith: unknown = null;
    let invokedChannel: string | null = null;
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      invokedChannel = channel;
      invokedWith = params;
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: { deletedCount: 2 } as never,
        at: new Date().toISOString() as never,
      };
    });
    // 预置两条
    store.dispatch({
      type: 'setSessions',
      sessions: [
        { id: asSessionId('s1'), title: 't1', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: asSessionId('s2'), title: 't2', updatedAt: '2026-01-02T00:00:00.000Z' },
        { id: asSessionId('s3'), title: 't3', updatedAt: '2026-01-03T00:00:00.000Z' },
      ],
    });
    const ref = captureActionsWithStore(store, bridge);
    const n = await ref.current?.deleteSessions({ ids: ['s1', 's2'] });
    expect(n).toBe(2);
    expect(invokedChannel).toBe('shanhai.session.delete');
    expect((invokedWith as { sessionIds: string[] }).sessionIds).toEqual(['s1', 's2']);
    // 本地：剩 1 条
    expect(store.getState().sessions.map((s) => s.id)).toEqual(['s3']);
  });

  it('IPC 路径：deleteAll=true → 调 IPC + 本地全清', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => ({
      channel,
      requestId: requestId as never,
      ok: true,
      result: { deletedCount: 5 } as never,
      at: new Date().toISOString() as never,
    }));
    store.dispatch({
      type: 'setSessions',
      sessions: [
        { id: asSessionId('a'), title: 'A', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: asSessionId('b'), title: 'B', updatedAt: '2026-01-02T00:00:00.000Z' },
        { id: asSessionId('c'), title: 'C', updatedAt: '2026-01-03T00:00:00.000Z' },
      ],
    });
    const ref = captureActionsWithStore(store, bridge);
    const n = await ref.current?.deleteSessions({ deleteAll: true });
    expect(n).toBe(5);
    expect(store.getState().sessions).toEqual([]);
  });

  it('dev 路径（api=null）：deleteAll=true → 不调 IPC，本地清空', async () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'setSessions',
      sessions: [
        { id: asSessionId('a'), title: 'A', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: asSessionId('b'), title: 'B', updatedAt: '2026-01-02T00:00:00.000Z' },
      ],
    });
    const ref = captureActionsWithStore(store, null);
    await ref.current?.deleteSessions({ deleteAll: true });
    expect(store.getState().sessions).toEqual([]);
  });

  it('IPC 路径：删的那条正好是 active session → activeSessionId 置 null', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => ({
      channel,
      requestId: requestId as never,
      ok: true,
      result: { deletedCount: 1 } as never,
      at: new Date().toISOString() as never,
    }));
    store.dispatch({
      type: 'setActive',
      sessionId: asSessionId('target'),
    });
    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.deleteSessions({ ids: ['target'] });
    expect(store.getState().activeSessionId).toBeNull();
  });

  it('IPC 路径：删的 ids 不含 active session → activeSessionId 保持', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => ({
      channel,
      requestId: requestId as never,
      ok: true,
      result: { deletedCount: 1 } as never,
      at: new Date().toISOString() as never,
    }));
    store.dispatch({
      type: 'setActive',
      sessionId: asSessionId('keep_me'),
    });
    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.deleteSessions({ ids: ['other'] });
    expect(store.getState().activeSessionId).toBe('keep_me');
  });
});

// §Bug6 §suspended-run：run 挂起等 ask_user 时后端没有 status==='running' 的 run
//   （runLoop 已退出、run.completed 已发 awaiting_user），busy 由 pendingQuestion
//   驱动。此时点「停止」必须能中断 —— 修前 onInterrupt 只找 running run → 直接 return，
//   用户表现为「任务一直执行中，点中断没反应」。
describe('useShanhaiActions.onInterrupt（挂起 run 也能中断）', () => {
  it('没有 running run 但有 pendingQuestion → 用挂起项的 runId 调 interrupt', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    const calls: Array<{ channel: string; params: unknown }> = [];
    bridge.setInvokeHandler(async (channel, params, requestId) => {
      calls.push({ channel, params });
      return {
        channel,
        requestId: requestId as never,
        ok: true,
        result: {} as never,
        at: new Date().toISOString() as never,
      };
    });
    const sid = asSessionId('s-suspended');
    store.dispatch({ type: 'setActive', sessionId: sid });
    store.dispatch({
      type: 'event',
      sessionId: sid,
      event: {
        kind: 'question.asked',
        runId: asRunId('r-suspended'),
        requestId: 'req-suspended',
        questions: [],
      } as never,
    });
    expect(store.getState().runsBySession[sid] ?? []).toHaveLength(0);

    const ref = captureActionsWithStore(store, bridge);
    ref.current?.onInterrupt();
    await new Promise((r) => setTimeout(r, 0));

    const call = calls.find((c) => c.channel === 'shanhai.session.interrupt');
    expect(call).toBeDefined();
    expect((call?.params as { runId: string } | undefined)?.runId).toBe('r-suspended');
  });
});

// §Bug6 §stale-question：ask_user 挂起超过 5min 被 bridge 超时清掉后再提交，
//   后端 resumeHuman 已无 payload（E_NOT_FOUND）。renderer 必须清掉弹窗并给
//   可见反馈 —— 修前只 console.warn：弹窗消失、聊天记录无选择、todo 不执行，
//   用户看到的就是「会话突然停止」。
describe('useShanhaiActions.onAnswerQuestion（过期提问要有可见反馈）', () => {
  it('E_NOT_FOUND → 清挂起 + 追加 system 提示', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => ({
      channel,
      requestId: requestId as never,
      ok: false,
      error: { code: 'E_NOT_FOUND', userMessage: '挂起记录已失效' } as never,
      at: new Date().toISOString() as never,
    }));
    const sid = asSessionId('s-stale');
    store.dispatch({ type: 'setActive', sessionId: sid });
    store.dispatch({
      type: 'event',
      sessionId: sid,
      event: {
        kind: 'question.asked',
        runId: asRunId('r-stale'),
        requestId: 'req-stale',
        questions: [],
      } as never,
    });
    expect(store.getState().pendingQuestion?.requestId).toBe('req-stale');

    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.onAnswerQuestion({
      sessionId: 's-stale',
      requestId: 'req-stale',
      answers: { q0: 'A' },
    });

    expect(store.getState().pendingQuestion).toBeNull();
    const msgs = store.getState().messagesBySession[sid] ?? [];
    expect(msgs.some((m) => m.role === 'system' && m.text.includes('已失效'))).toBe(true);
  });

  it('E_INTERNAL → 保留挂起（可重试）+ 追加可见错误提示', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => ({
      channel,
      requestId: requestId as never,
      ok: false,
      error: { code: 'E_INTERNAL', userMessage: 'boom' } as never,
      at: new Date().toISOString() as never,
    }));
    const sid = asSessionId('s-retry');
    store.dispatch({ type: 'setActive', sessionId: sid });
    store.dispatch({
      type: 'event',
      sessionId: sid,
      event: {
        kind: 'question.asked',
        runId: asRunId('r-retry'),
        requestId: 'req-retry',
        questions: [],
      } as never,
    });

    const ref = captureActionsWithStore(store, bridge);
    await ref.current?.onAnswerQuestion({
      sessionId: 's-retry',
      requestId: 'req-retry',
      answers: { q0: 'A' },
    });

    expect(store.getState().pendingQuestion?.requestId).toBe('req-retry');
    const msgs = store.getState().messagesBySession[sid] ?? [];
    expect(msgs.some((m) => m.role === 'system' && m.text.includes('提交失败'))).toBe(true);
  });
});
