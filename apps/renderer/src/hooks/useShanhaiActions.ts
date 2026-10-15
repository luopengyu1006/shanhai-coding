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
import type { IsoTimestamp, SessionId } from '@shanhai/contracts';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import type { SessionListItem, StoreMessage } from '../store/session-store.ts';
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

export function makeDevSessionId(): string {
  return `dev-${cryptoRandomId()}`;
}

/**
 * §C+.6：把新建的 sessionId 加入左 sidebar 的 sessions 列表。
 *   - store 缺失 / sid 缺失：no-op
 *   - 重复 sid：reducer 会自动按 id 去重并更新 updatedAt（见 sessionReducer.addSession）
 */
function addSessionToStore(
  store: ReturnType<typeof useSessionStoreHandle>,
  sid: SessionId,
  title = '新会话',
): void {
  if (!store || !sid) return;
  const item: SessionListItem = {
    id: sid,
    title,
    updatedAt: new Date().toISOString() as IsoTimestamp,
  };
  store.dispatch({ type: 'addSession', item });
}

/**
 * §C+.7：触发「标题生成」流程
 *   - IPC 通道 `shanhai.session.title.generate`，main 端按 config 选 title 模型或
 *     降级到 chat 模型；当前 main 端是 stub（直接截断首条 user 文本），真接 LLM
 *     在 §C+.8 后续 PR。
 *   - 成功 → 写回 store.sessions[name].title（不动 updatedAt）
 *   - 失败 / no api → renderer 自己用首条 user 文本走确定性 fallback；
 *     至少 sidebar 能马上看到「标题」。
 */
function requestTitle(
  api: ShanhaiApi | null,
  store: ReturnType<typeof useSessionStoreHandle>,
  sid: SessionId,
  firstUserText: string,
  maxOutputChars: number,
): void {
  if (!sid || !firstUserText) return;
  const fallbackTitle = firstUserText.trim().slice(0, Math.max(1, maxOutputChars - 1));
  const writeBack = (title: string): void => {
    const t = title.trim();
    if (!t) return;
    store?.dispatch({
      type: 'updateSessionTitle',
      patch: { sessionId: sid, title: t },
    });
  };
  if (!api) {
    writeBack(fallbackTitle);
    return;
  }
  void api
    .invoke(
      'shanhai.session.title.generate',
      {
        sessionId: sid,
        messages: [{ role: 'user', text: firstUserText }],
        maxOutputChars,
      },
      cryptoRandomId(),
    )
    .then((res) => {
      if (!res.ok) {
        // §C+.7 PR — main 端返回 E_NOT_READY 时降级到 renderer fallback
        // eslint-disable-next-line no-console
        console.warn('[shanhai:title] title.generate 返 ok=false；降级到 stub', res.error);
        writeBack(fallbackTitle);
        return;
      }
      const r = res.result as { title?: string } | undefined;
      const title = r?.title;
      if (!title) {
        writeBack(fallbackTitle);
        return;
      }
      writeBack(title);
    })
    .catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[shanhai:title] title.generate 调用失败', e);
      writeBack(fallbackTitle);
    });
}

export function makeMessage(role: StoreMessage['role'], text: string): StoreMessage {
  return {
    id: `${role}-${cryptoRandomId()}`,
    role,
    text,
    timestamp: new Date().toISOString(),
  };
}

/**
 * §Bug-fix：把当前 session 的 user/system 消息 + 已完成的 assistant run，
 *   按时间交错合并成 StartInput.history 形态。
 *   修复 v1.83 之前「每次 send 都是独立 turn」的回归 —— LLM 看不到上文。
 *   不带 tool_calls：工具调用历史留 main 侧 EventStore 在 orchestrator 内部处理。
 *   role 限 'user' | 'assistant' | 'system' | 'tool'，由 caller 负责白名单收敛。
 */
export interface HistoryTurn {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
}
export interface AssistantTurnLite {
  text: string;
  startedAt: string;
}
export function buildHistoryForSend(
  prior: readonly StoreMessage[] | undefined,
  runs: readonly AssistantTurnLite[] | undefined,
): HistoryTurn[] {
  type Item = { at: number; turn: HistoryTurn };
  const merged: Item[] = [];
  if (prior) {
    for (const m of prior) {
      if (m.role === 'user') merged.push({ at: Date.parse(m.timestamp), turn: { role: 'user', content: m.text } });
      else if (m.role === 'system') merged.push({ at: Date.parse(m.timestamp), turn: { role: 'system', content: m.text } });
    }
  }
  if (runs) {
    for (const r of runs) {
      // streaming 中的 run 不要带：内容不完整
      if (!r.text || r.text.length === 0) continue;
      merged.push({ at: Date.parse(r.startedAt), turn: { role: 'assistant', content: r.text } });
    }
  }
  // 时间正序；同时间戳时 user 先于 assistant（保持对话顺序稳定）
  merged.sort((a, b) => a.at - b.at || (a.turn.role === 'user' ? -1 : 1));
  return merged.map((x) => x.turn);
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
      // §C+.6：dev sid 也要进左 sidebar 会话列表，否则用户点不到这个会话
      addSessionToStore(store, sid);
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
            addSessionToStore(store, sid);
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
    addSessionToStore(store, devSid);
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
        // §C+.7：取首条 user 文本（这里实际上就是 `value`，但走 store 读以防后续扩展），
        //   触发一次「标题生成」—— IPC 成功用回返的标题；失败走 renderer stub fallback。
        const sidState = store?.getState();
        const priorCount = sidState?.messagesBySession[sid]?.length ?? 0;
        const isFirstUser = priorCount <= 1; // 算上刚 append 的那条 = 1
        if (isFirstUser) {
          requestTitle(api, store, sid, value, 32);
        }
        if (!api) {
          // dev：600ms 后回一个 mock 文本
          // eslint-disable-next-line no-console
          console.log('[shanhai:onSend] dev mock 回声路径');
          setTimeout(() => {
            appendMessage(sid, makeMessage('system', `[dev-only] ${DEV_FAKE_REPLY(value)}`));
          }, 600);
          return;
        }
        // 上下文携带：把当前 session 已有 user/system 消息 + 已完成 assistant run
        //   按时间交错合并成 history 传给 main。修复 v1.83 之前「每次 send 都是独立
        //   turn」的回归 —— LLM 现在能看到全量上文。
        const s = store?.getState();
        const priorHistory = buildHistoryForSend(
          s?.messagesBySession[sid],
          s?.runsBySession[sid],
        );
        // eslint-disable-next-line no-console
        console.log(`[shanhai:onSend] invoke shanhai.session.send sid=${sid} history=${priorHistory.length}`);
        void api
          .invoke(
            'shanhai.session.send',
            { sessionId: sid, text: value, history: priorHistory },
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
      const sid = makeDevSessionId() as SessionId;
      setActive(sid);
      // §C+.6：dev 路径也把新 sid 加进 sessions 列表
      addSessionToStore(store, sid);
      return;
    }
    const env = await api.invoke('shanhai.session.create', {}, cryptoRandomId());
    if (env.ok && env.result && typeof env.result === 'object') {
      const r = env.result as { sessionId?: string };
      if (r.sessionId) {
        const sid = r.sessionId as SessionId;
        setActive(sid);
        // §C+.6：把 IPC 创建出来的 sid 同步进 sessions 列表
        addSessionToStore(store, sid);
        ensureSubscribed(api, sid);
      }
    }
  }, [api, store, setActive]);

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