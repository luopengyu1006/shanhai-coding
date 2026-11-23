/**
 * docs/PLAN-multi-session-parallel P2 — renderer 切换会话 / 新建 不再退订。
 *   旧行为：onSelectSession / onCreateSession 主动调 shanhai.session.unsubscribe。
 *     后果：切走期间 main 不再转发该会话事件，后台完成内容丢失。
 *   新行为：切换只改 activeSessionId；切回时 ensureSubscribed 重新订阅。
 */
import type { SessionId } from '@shanhai/contracts';
import { asSessionId } from '@shanhai/contracts';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import { createSessionStore } from '../store/session-store.ts';
import { SessionStoreContext } from '../store/use-session-store.tsx';
import { useShanhaiActions } from './useShanhaiActions.ts';

function makeStubApi(): ShanhaiApi & {
  invokes: Array<{ channel: string; params: unknown }>;
} {
  const invokes: Array<{ channel: string; params: unknown }> = [];
  return {
    invokes,
    invoke: (async (channel: string, params: unknown) => {
      invokes.push({ channel, params });
      if (channel === 'shanhai.session.create') {
        return { ok: true, result: { sessionId: 'sess_new_0000000000000000000000' } };
      }
      if (channel === 'shanhai.session.subscribe') {
        return { ok: true, result: { subscriptionId: invokes.length } };
      }
      if (channel === 'shanhai.session.unsubscribe') {
        return { ok: true, result: { released: true, releasedPool: false } };
      }
      if (channel === 'shanhai.session.send') {
        return { ok: true, result: { runId: 'r', messageId: 'm' } };
      }
      return { ok: true, result: {} };
    }) as never,
    onEvent: () => () => undefined,
  } as never;
}

interface CapturedActions {
  onSelectSession(id: string): void;
  onCreateSession(): Promise<void>;
}

function captureActions(api: ShanhaiApi): CapturedActions {
  const store = createSessionStore();
  let captured: CapturedActions | null = null;
  function Probe(): ReactNode {
    const a = useShanhaiActions(api);
    captured = a;
    return null;
  }
  renderToStaticMarkup(
    createElement(SessionStoreContext.Provider, { value: store }, createElement(Probe)),
  );
  if (!captured) throw new Error('hook not captured');
  return captured;
}

describe('useShanhaiActions — PLAN P2 多会话并行', () => {
  it('P2: 切会话（onSelectSession）不再调 shanhai.session.unsubscribe', async () => {
    const api = makeStubApi();
    const a = captureActions(api);
    // 先制造一个 active session
    await act(async () => {
      await a.onCreateSession();
    });
    api.invokes.length = 0;
    // 切到另一个 sid
    const target = asSessionId('sess_target_000000000000000000000');
    act(() => {
      a.onSelectSession(target);
    });
    const unsub = api.invokes.filter((x) => x.channel === 'shanhai.session.unsubscribe');
    expect(unsub).toEqual([]);
  });

  it('P2: 点「+ 新建」（onCreateSession）不再调 shanhai.session.unsubscribe', async () => {
    const api = makeStubApi();
    const a = captureActions(api);
    await act(async () => {
      await a.onCreateSession();
    });
    api.invokes.length = 0;
    // 再点一次「+ 新建」—— 旧实现会 unsubscribe 旧 sid
    await act(async () => {
      await a.onCreateSession();
    });
    const unsub = api.invokes.filter((x) => x.channel === 'shanhai.session.unsubscribe');
    expect(unsub).toEqual([]);
  });

  it('§remote-view-live: 点击会话补订阅 → 远程驱动的会话也能实时刷新', () => {
    const api = makeStubApi();
    const a = captureActions(api);
    const sid = asSessionId('sess_remote_0000000000000000000000');
    act(() => {
      a.onSelectSession(sid);
    });
    const subs = api.invokes.filter((x) => x.channel === 'shanhai.session.subscribe');
    expect(subs).toHaveLength(1);
    const params = subs[0]?.params as { sessionId?: string } | undefined;
    expect(params?.sessionId).toBe(sid);
  });

  it('§Self-heal-subscribe: 切到同一 sid 仍会重新 subscribe（幂等性由 main 端保证）', () => {
    const api = makeStubApi();
    const a = captureActions(api);
    const sid = asSessionId('sess_a_000000000000000000000000000000');
    act(() => {
      a.onSelectSession(sid);
    });
    const countAfterFirst = api.invokes.filter(
      (x) => x.channel === 'shanhai.session.subscribe',
    ).length;
    act(() => {
      a.onSelectSession(sid);
    });
    const countAfterSecond = api.invokes.filter(
      (x) => x.channel === 'shanhai.session.subscribe',
    ).length;
    // §Self-heal-subscribe：renderer 不再用 window 级集合跳过重订 ——
    //   main 端的路由可能在 did-start-loading 时被清掉，而 renderer 的集合还
    //   认为「已订阅」→ 实时事件永久收不到（只有点侧栏拉历史才有数据）。
    //   现在每次都重订，幂等性由 main 端（同一 sid 返回同一 subscriptionId）保证。
    expect(countAfterFirst).toBeGreaterThan(0);
    expect(countAfterSecond).toBe(countAfterFirst + 1);
  });

  it('P2: dev sid 切走不调 unsubscribe（dev sid 不在 IPC）', async () => {
    const api = makeStubApi();
    const a = captureActions(api);
    // 第一次 onCreateSession 走真 api，但 api 返回的 sessionId 是 dev 风格则不需要 unsubscribe
    // 关注的是：无论 active 是什么 sid，切走都不应触发 unsubscribe
    const target = asSessionId('sess_x_0000000000000000000000000000000');
    act(() => {
      a.onSelectSession(target);
    });
    const unsub = api.invokes.filter((x) => x.channel === 'shanhai.session.unsubscribe');
    expect(unsub).toEqual([]);
  });

  // 占位：dev mode 下 useShanhaiActions 的 api 是 null；保留 helper 类型引用避免 noUnused 告警
  void asSessionId;
  void (null as unknown as SessionId);
});
