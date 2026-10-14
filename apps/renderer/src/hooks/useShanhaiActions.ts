/**
 * useShanhaiActions — 把 IPC 桥接到 AppProps 的 noop 回调上
 *
 * v1.83 之前的 entry.tsx 给所有回调 `() => undefined`，点按无反应。
 * 这个 hook 把"点按"接到真实的 IPC 通道上：
 *   onSend / onInterrupt   → shanhai.session.{send,interrupt}
 *   onCreateSession        → shanhai.session.create
 *   onSelectSession        → 本地切换 activeSessionId（runtime 通过 session.open 推送）
 *
 * 同时把用户消息、assistant 回声塞进 SessionState.messagesBySession，让中栏
 * 立即可见（乐观更新 + dev mock 回声）。
 *
 * dev 环境（api=null）：
 *   - 本地合成 sessionId
 *   - 本地合成 user/assistant 消息
 *   - 600ms 后模拟一个简短回声，让 dev 能看到完整流程
 */
import { useCallback, useMemo } from 'react';
import type { SessionId } from '@shanhai/contracts';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import type { StoreMessage } from '../store/session-store.ts';
import { useSessionStoreHandle } from '../store/use-session-store.tsx';

export interface ShanhaiActions {
  onSend(text: string): void;
  onInterrupt(): void;
  onCreateSession(): Promise<void>;
  onSelectSession(id: string): void;
  hasApi: boolean;
}

export const DEV_FAKE_REPLY = (text: string): string => {
  const t = text.trim();
  if (!t) return '';
  if (/^(你好|您好|hello|hi[！!.]?|hey)\b/i.test(t)) {
    return `烛龙（dev mock）：收到「${t}」。

这是**前端**的 dev fallback 回声，**没有真接 LLM**。要让窗口里出真回声，需要在 main 进程的 ipc-router.ts 把 session.create / session.send 接到 runtime.orchestrator 上（§M5-08 / §B 后续 PR）。

当前可在终端用 \`sh run "<msg>"\` 验证真实 LLM 通路。`;
  }
  return `烛龙（dev mock）：已收到「${t}」。

**前端 dev fallback**，未接主进程 runtime。终端 \`sh run "<msg>"\` 走的是真 LLM 通路。`;
};

export function cryptoRandomId(): string {
  const a = new Uint8Array(8);
  if (typeof globalThis.crypto !== 'undefined') {
    globalThis.crypto.getRandomValues(a);
  } else {
    for (let i = 0; i < 8; i += 1) a[i] = Math.floor(Math.random() * 256);
  }
  let s = '';
  for (let i = 0; i < 8; i += 1) s += (a[i] ?? 0).toString(16).padStart(2, '0');
  return s;
}

/** v1.83 §B：去重 subscribe（一个 sid 只 subscribe 一次；模块级 set） */
const SUBSCRIBED_SIDS = (() => {
  const w = (typeof window !== 'undefined' ? window : globalThis) as unknown as {
    __shanhaiSubscribedSids__?: Set<string>;
  };
  if (!w.__shanhaiSubscribedSids__) w.__shanhaiSubscribedSids__ = new Set<string>();
  return w.__shanhaiSubscribedSids__;
})();

function ensureSubscribed(api: ShanhaiApi | null, sid: SessionId): void {
  if (!api) return;
  if (SUBSCRIBED_SIDS.has(sid)) return;
  SUBSCRIBED_SIDS.add(sid);
  void api
    .invoke('shanhai.session.subscribe', { sessionId: sid }, cryptoRandomId())
    .then((sub) => {
      if (sub.ok) {
        // eslint-disable-next-line no-console
        console.log(`[shanhai:onSend] subscribed sessionId=${sid}`);
      } else {
        SUBSCRIBED_SIDS.delete(sid);
      }
    })
    .catch((e: unknown) => {
      SUBSCRIBED_SIDS.delete(sid);
      // eslint-disable-next-line no-console
      console.warn('[shanhai:onSend] session.subscribe 调用失败', e);
    });
}

function makeDevSessionId(): string {
  return `dev-${cryptoRandomId()}`;
}

export function makeMessage(role: StoreMessage['role'], text: string): StoreMessage {
  return {
    id: `${role}-${cryptoRandomId()}`,
    role,
    text,
    timestamp: new Date().toISOString(),
  };
}

export function useShanhaiActions(api: ShanhaiApi | null): ShanhaiActions {
  const store = useSessionStoreHandle();

  const appendMessage = useCallback(
    (sessionId: SessionId, msg: StoreMessage): void => {
      if (!store) return;
      const state = store.getState();
      const list = state.messagesBySession[sessionId] ?? [];
      store.dispatch({
        type: 'seed',
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: [...list, msg],
        },
      });
    },
    [store],
  );

  const setActive = useCallback(
    (sessionId: SessionId | null): void => {
      store?.dispatch({ type: 'setActive', sessionId });
    },
    [store],
  );

  const ensureActiveSession = useCallback(async (): Promise<SessionId | null> => {
    const current = store?.getState().activeSessionId ?? null;
    if (current) return current;
    // dev fallback 优先：没有 api（pure dev）→ 本地合成 sid
    if (!api) {
      const sid = makeDevSessionId() as SessionId;
      setActive(sid);
      return sid;
    }
    try {
      const env = await api.invoke('shanhai.session.create', {}, cryptoRandomId());
      if (env.ok && env.result && typeof env.result === 'object') {
        const r = env.result as { sessionId?: string };
        if (r.sessionId) {
            const sid = r.sessionId as SessionId;
            setActive(sid);
            ensureSubscribed(api, sid);
            return sid;
          }
      }
      // eslint-disable-next-line no-console
      console.warn('[shanhai:onSend] session.create 返 ok=false；降级到 dev sid 回声', env);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[shanhai:onSend] session.create 调用失败', err);
    }
    // 兜底：api 存在但 session.create 不可用 → 仍给个 dev sid，让用户至少看到 mock 回声
    const devSid = makeDevSessionId() as SessionId;
    setActive(devSid);
    return devSid;
  }, [api, store, setActive]);

  const onSend = useCallback(
    (text: string): void => {
      const value = text.trim();
      if (!value) return;
      // eslint-disable-next-line no-console
      console.log(`[shanhai:onSend] hasApi=${api !== null} text="${value.slice(0, 30)}"`);
      void ensureActiveSession().then((sid) => {
        if (!sid) {
          // eslint-disable-next-line no-console
          console.warn('[shanhai:onSend] ensureActiveSession returned null');
          return;
        }
        // 真 sid 但还没订阅 → 这次送之前补一次 subscribe（幂等：模块级 SUBSCRIBED_SIDS 去重）
        ensureSubscribed(api, sid);
        appendMessage(sid, makeMessage('user', value));
        if (!api) {
          // dev：600ms 后回一个 mock 文本
          // eslint-disable-next-line no-console
          console.log('[shanhai:onSend] dev mock 回声路径');
          setTimeout(() => {
            appendMessage(sid, makeMessage('system', `[dev-only] ${DEV_FAKE_REPLY(value)}`));
          }, 600);
          return;
        }
        // eslint-disable-next-line no-console
        console.log(`[shanhai:onSend] invoke shanhai.session.send sid=${sid}`);
        void api
          .invoke(
            'shanhai.session.send',
            { sessionId: sid, text: value },
            cryptoRandomId(),
          )
          .then((res) => {
            if (!res.ok) {
              // 打印真实 error code，方便定位断在哪
              // eslint-disable-next-line no-console
              const errCode =
                (res as { error?: { code?: string; userMessage?: string } }).error?.code ?? '?';
              const errMsg =
                (res as { error?: { code?: string; userMessage?: string } }).error?.userMessage ??
                '?';
              console.warn(
                `[shanhai:onSend] session.send 返 ok=false (code=${errCode}, msg=${errMsg})；降级到 dev mock`,
                res,
              );
              setTimeout(() => {
                appendMessage(
                  sid,
                  makeMessage('system', `[dev-only] ${DEV_FAKE_REPLY(value)}`),
                );
              }, 600);
            }
          })
          .catch((err: unknown) => {
            appendMessage(
              sid,
              makeMessage(
                'system',
                `（IPC 失败）${(err as Error).message ?? String(err)}`,
              ),
            );
          });
      });
    },
    [api, appendMessage, ensureActiveSession],
  );

  const onInterrupt = useCallback((): void => {
    const sid = store?.getState().activeSessionId ?? null;
    if (!sid || !api) return;
    void api.invoke('shanhai.session.interrupt', { sessionId: sid }, cryptoRandomId());
  }, [api, store]);

  const onCreateSession = useCallback(async (): Promise<void> => {
    if (!api) {
      setActive(makeDevSessionId() as SessionId);
      return;
    }
    const env = await api.invoke('shanhai.session.create', {}, cryptoRandomId());
    if (env.ok && env.result && typeof env.result === 'object') {
      const r = env.result as { sessionId?: string };
      if (r.sessionId) setActive(r.sessionId as SessionId);
    }
  }, [api, setActive]);

  const onSelectSession = useCallback(
    (id: string): void => {
      setActive(id as SessionId);
    },
    [setActive],
  );

  return useMemo(
    () => ({
      onSend,
      onInterrupt,
      onCreateSession,
      onSelectSession,
      hasApi: api !== null,
    }),
    [api, onSend, onInterrupt, onCreateSession, onSelectSession],
  );
}