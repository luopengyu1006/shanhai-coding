import type { ReactNode } from 'react';
import { useEffect } from 'react';
import { createElement } from 'react';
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
): CaptureRef {
  const ref: CaptureRef = { current: null };
  function Probe(): ReactNode {
    ref.current = useShanhaiActions(bridge);
    useEffect(() => {});
    return null;
  }
  const html = renderToStaticMarkup(
    createElement(SessionStoreContext.Provider, { value: store }, createElement(Probe)),
  );
  expect(typeof html).toBe('string');
  return ref;
}

describe('useShanhaiActions.onCreateSession（C+.6：左 sidebar 能看到新条目）', () => {
  it('dev 路径（api=null）：合成 dev sid 同时写入 sessions 列表', async () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    expect(ref.current).not.toBeNull();
    await ref.current?.onCreateSession();
    // 异步完成后：sessions 应有 1 条；activeSessionId 与 sessions[0].id 一致
    expect(store.getState().sessions).toHaveLength(1);
    expect(store.getState().sessions[0]?.title).toBe('新会话');
    expect(store.getState().activeSessionId).toBe(store.getState().sessions[0]?.id);
  });

  it('IPC 路径（api 存在）：session.create 返 sid 后写入 sessions 列表', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    bridge.setInvokeHandler(async (channel, _params, requestId) => {
      if (channel === 'shanhai.session.create') {
        return {
          channel,
          requestId: requestId as never,
          ok: true,
          result: { sessionId: 'sess_from_ipc' } as never,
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
    expect(ref.current).not.toBeNull();
    await ref.current?.onCreateSession();
    expect(store.getState().sessions).toHaveLength(1);
    expect(store.getState().sessions[0]?.id).toBe('sess_from_ipc');
    expect(store.getState().activeSessionId).toBe('sess_from_ipc');
  });

  it('连点两次「+ 新建」：sessions 列表累积两条', async () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    await ref.current?.onCreateSession();
    await ref.current?.onCreateSession();
    expect(store.getState().sessions).toHaveLength(2);
  });
});

describe('useShanhaiActions.ensureActiveSession（C+.6：onSend 隐式建 session 时也入列）', () => {
  it('onSend 在无 active 时创建 dev sid 并写入 sessions', async () => {
    const store = createSessionStore();
    const ref = captureActionsWithStore(store, null);
    await ref.current?.onSend('hi');
    // onSend 是同步发起 + 异步 ensure；等待 resolve
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getState().activeSessionId).not.toBeNull();
    expect(store.getState().sessions).toHaveLength(1);
    expect(store.getState().sessions[0]?.id).toBe(store.getState().activeSessionId);
  });
});
