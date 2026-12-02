/**
 * useShanhaiActions — 把 IPC 桥接到 AppProps 的 noop 回调上
 *
 * v1.83 之前的 entry.tsx 给所有回调 `() => undefined`，点按没反应。
 * 这个 hook 把"点按"接到真实的 IPC 通道上：
 *   onSend / onInterrupt   → shanhai.session.{send,interrupt}
 *     · onSend 内部若无 active session 会先 ensureActiveSession
 *       （自动调 shanhai.session.create），然后 addSessionToStore
 *   onCreateSession        → §P2-A：仅清 UI（setActive(null)），不创建 IPC
 *   onSelectSession        → 本地切换 activeSessionId；§P2-C/D 阶段还会
 *                            触发按需加载该 session 的历史 messages
 *
 * 同时把用户消息、assistant 回声塞进 SessionState.messagesBySession，让中栏
 * 立即可见（乐观更新 + dev mock 回声）。
 *
 * dev 环境（api=null）：
 *   - 本地合成 sessionId
 *   - 本地合成 user/assistant 消息
 *   - 600ms 后模拟一个简短回声，让 dev 能看到完整流程
 */
import type {
  AgentEvent,
  CheckpointPlanView,
  CheckpointRollbackView,
  HumanInputPending,
  IsoTimestamp,
  RunId,
  RunStatus,
  SendMode,
  SessionId,
  TodoListItem,
  TodoProgress,
  TurnCheckpointView,
  ViewEnvelope,
} from '@shanhai/contracts';
import { type asMessageId, asRunId, asToolCallId, EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { useCallback, useMemo, useRef } from 'react';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import {
  type InputAttachment,
  isImageAttachment,
  toSendDocumentPayload,
  toSendImagePayload,
} from '../lib/attachments.ts';
import { getLastActiveSessionId, saveDraft, setLastActiveSessionId } from '../lib/draft.ts';
import type {
  SessionListItem,
  StoreMessage,
  StoreMessageAttachment,
} from '../store/session-store.ts';
import { assembleRunProcessDetail } from '../store/session-store.ts';
import { useSessionStoreHandle } from '../store/use-session-store.tsx';

export interface ShanhaiActions {
  /**
   * 发送一条用户消息。
   *   mode='auto'（默认）：空闲直接发；运行中主进程自动入队
   *   mode='queue'：强制排队
   *   mode='steer'：运行中插话（注入当前 run 的下一次 LLM 调用）；空闲时退化为普通发送
   */
  /**
   * attachments：输入框附件（图片 / 文本）。
   *   - 文本附件在这里内联进实际发送的 text（气泡仍只显示用户输入的文字）；
   *   - 图片转成 IPC attachments（base64 image part）。
   */
  onSend(text: string, mode?: SendMode, attachments?: readonly InputAttachment[]): void;
  onInterrupt(): void;
  /** P1：取消一条排队中的消息（当前会话） */
  onCancelPendingInput(pendingId: string): void;
  onCreateSession(): Promise<void>;
  onSelectSession(id: string): void;
  /**
   * §branch — 会话分支：把「截至 runId 这个 run 结论」的上下文完整复刻到新会话。
   *
   *   成功后：新会话入 sidebar，并**自动切换过去**（用户可以直接在结论之上追问）。
   *   返回新会话 id；失败返回 null（不抛，调用方按 null 处理）。
   */
  onBranch(input: { sourceSessionId: string; runId: string }): Promise<string | null>;
  /**
   * §P2-C2 — 启动时拉历史会话列表 → store.sessions；同时按 localStorage
   *   恢复 lastActiveSessionId。C2 阶段 caller 调一次即可；幂等。
   */
  bootstrapSessionList(): Promise<void>;
  /**
   * §remote-sync-list — 轻量回查会话列表（飞书 / CLI / 定时任务在别处新建的会话不会推事件）。
   *   只在列表有变化时写 store；不改变当前激活会话、不回填标题。返回是否发生了更新。
   */
  refreshSessionList(): Promise<boolean>;
  /**
   * §stale-run-heal — 从磁盘增量回放某会话漏掉的事件（自愈「UI 永远执行中」）。
   *   返回补齐的新事件条数；真在跑 / 无变化时为 0。
   */
  catchUpSession(sessionId: string): Promise<number>;
  /**
   * §Run-process — 懒加载某个 run 的「运行过程」明细（思考全文 + 工具结果）。
   *
   *   历史会话以 summary 模式加载 → 折叠块里只有「N 轮 / N 次工具 / 思考 N 字」；
   *   用户点开折叠块时才调本方法拉明细，写回 store 后折叠块渲染完整时间线。
   *
   *   幂等：已加载过（processLoaded=true）直接返回，不重复拉。
   */
  loadRunProcess(input: { sessionId: string; runId: string }): Promise<void>;
  /**
   * §P2-D — 删除会话（单条 / 批量 / 全清）。
   *   - ids 不为空 → 删指定 sid 列表
   *   - deleteAll=true → 全清（侧栏垃圾桶按钮触发）
   *   - 成功后会立即 dispatch removeSession 清 store；调用方负责刷新 sidebar
   */
  deleteSessions(opts: {
    ids?: readonly string[];
    deleteAll?: boolean;
    includeArchived?: boolean;
  }): Promise<number>;
  // §human-input：ask_user 卡片回调。caller (AppPropsBootstrap) 把这俩注入
  //   AppProps.onAnswerQuestion / onCancelQuestion → main.tsx 传给 AskUserDialog。
  onAnswerQuestion(input: {
    sessionId: string;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<void>;
  onCancelQuestion(input: { sessionId: string; runId: string }): Promise<void>;
  /**
   * 「一键回退」三件套：
   *   - refreshCheckpoints：拉本会话回退点时间线
   *   - planCheckpointRollback：dry-run 预检（受影响文件 / 冲突 / 将丢弃消息数）
   *   - rollbackCheckpoint：执行回退（成功后重置本地历史并重新 seed / 回填输入框）
   */
  refreshCheckpoints(sessionId?: string): Promise<TurnCheckpointView[]>;
  planCheckpointRollback(input: {
    sessionId?: string;
    checkpointId: string;
  }): Promise<
    { ok: true; plan: CheckpointPlanView } | { ok: false; error: string; conflicts?: string[] }
  >;
  rollbackCheckpoint(input: {
    sessionId?: string;
    checkpointId: string;
    force?: boolean;
  }): Promise<
    | { ok: true; result: CheckpointRollbackView; promptText: string | null }
    | { ok: false; error: string; conflicts?: string[] }
  >;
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

/**
 * §19 M5+ / v1.92+ Models-rescue：sid → subscriptionId 映射（module-level）。
 *   用于 releaseSubscribed 反查 IPC subscriptionId 调 unsubscribe。
 *   main 端的 IPC router 现在按 refcount 释放 pool slot（unsubscribe 最后一个
 *   subscriber → pool.release），renderer 必须主动 unsubscribe，否则 slot 累积。
 */
const SID_TO_SUBSCRIPTION = (() => {
  const w = (typeof window !== 'undefined' ? window : globalThis) as unknown as {
    __shanhaiSidSubMap__?: Map<string, number>;
  };
  if (!w.__shanhaiSidSubMap__) w.__shanhaiSidSubMap__ = new Map<string, number>();
  return w.__shanhaiSidSubMap__;
})();

function ensureSubscribed(api: ShanhaiApi | null, sid: SessionId): void {
  if (!api) return;
  // §Self-heal-subscribe：**不再用 window 级 SUBSCRIBED_SIDS 跳过重订**。
  //   修前：SUBSCRIBED_SIDS 挂在 window 上，跨 renderer 重载 / dev HMR 存活；
  //   而 main 端在 `did-start-loading` 时会 `resetRendererSubscriptions()` 清掉
  //   所有事件路由（防同一事件被 forward 多次）。两边状态因此会**不一致**：
  //   renderer 认为「已订阅」而 main 端路由已不存在 → 实时事件永久收不到，
  //   只有点侧栏走 history 拉取才有数据（用户看到的正是这个现象）。
  //   重启服务 / 重开窗口能好，是因为 window 级集合被重置了。
  //
  //   现在：每次都调 main 的 subscribe —— main 端已改为**按 sessionId 幂等**
  //   （同一 sid 重复 subscribe 返回同一个 subscriptionId，不新建路由），
  //   所以重复调用无副作用，同时能在 main 端路由被清掉后自愈重建。
  //
  //   SUBSCRIBED_SIDS 仍然保留，但语义从「是否需要订阅」变成「是否已尝试订阅」——
  //   同步写入（不等 IPC 返回），让 releaseSubscribed 能正确判断要不要退订。
  SUBSCRIBED_SIDS.add(sid);
  void api
    .invoke('shanhai.session.subscribe', { sessionId: sid }, cryptoRandomId())
    .then((sub) => {
      if (sub.ok) {
        const r = sub.result as { subscriptionId?: number } | undefined;
        if (typeof r?.subscriptionId === 'number') {
          SID_TO_SUBSCRIPTION.set(sid, r.subscriptionId);
        }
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

/**
 * §19 M5+ / v1.92+ Models-rescue：主动释放某个 sid 的 IPC subscription + 通知 main 端
 *   释放 pool slot。切会话 / 点「+ 新建」前调一次，避免 pool slot 累积触发
 *   E_POOL_CAPACITY（poolMax=4 的硬上限）。
 *
 *   副作用：
 *   - SUBSCRIBED_SIDS.delete(sid) —— 模块级去重 set 清掉
 *   - SID_TO_SUBSCRIPTION.delete(sid) —— 反查表清掉
 *   - 调 IPC `shanhai.session.unsubscribe` 拿回 pool slot（main 端 refcount）
 *
 *   §P2-B：dev sid（`__dev_local__` / `dev-xxx`）不在后端，本地清掉模块级 set 就够，
 *   不要发 IPC（必然 E_NOT_FOUND）。[onSelectSession](#L440) 已有相同判定，复用之。
 */
function releaseSubscribed(api: ShanhaiApi | null, sid: SessionId): void {
  if (!api) return;
  if (!SUBSCRIBED_SIDS.has(sid)) return;
  SUBSCRIBED_SIDS.delete(sid);
  if (sid === DEV_LOCAL_SID || sid.startsWith('dev-')) return;
  const subId = SID_TO_SUBSCRIPTION.get(sid);
  SID_TO_SUBSCRIPTION.delete(sid);
  if (subId === undefined) {
    // §防御：subscriptionId 缺失时仍尝试不带 id 的 unsubscribe（main 端会走 fallback）
    void api
      .invoke('shanhai.session.unsubscribe', { sessionId: sid }, cryptoRandomId())
      .catch(() => undefined);
    return;
  }
  void api
    .invoke(
      'shanhai.session.unsubscribe',
      { sessionId: sid, subscriptionId: subId },
      cryptoRandomId(),
    )
    .catch((e: unknown) => {
      // §0.1 硬规则 10：失败不阻塞上层（切会话 / 新建）；仅记日志
      // eslint-disable-next-line no-console
      console.warn('[shanhai:releaseSubscribed] session.unsubscribe 失败', e);
    });
}

/**
 * §human-input §cross-session-recovery：拉取 bridge 里仍挂起的 ask_user 请求，
 *   dispatch 为 question.asked 事件 → store.pendingQuestionsBySession 填充。
 *   - sessionId 可选（不传 = 跨 session 全部；传 = 仅该 session）
 *   - 失败静默（§0.1 hard rule 10）
 *   - 用途：① bootstrapSessionList 启动恢复 ② onSelectSession 切换会话时恢复
 *     （question.asked 是实时事件不落库，若订阅断/事件丢失则 pendingQuestionsBySession
 *     为空 → 切过去看不到弹窗、activeSessionBusy=false → 会话看起来"中断"）
 */
async function recoverPendingQuestions(
  api: ShanhaiApi | null,
  store: ReturnType<typeof useSessionStoreHandle> | null,
  sessionId?: SessionId,
): Promise<void> {
  if (!api || !store) return;
  try {
    const env = (await api.invoke(
      'shanhai.humanInput.listPending',
      sessionId ? { sessionId } : {},
      cryptoRandomId(),
    )) as {
      ok: boolean;
      result?: { pending?: HumanInputPending[] };
      error?: { code: string };
    };
    if (env.ok && env.result?.pending) {
      for (const p of env.result.pending) {
        if (sessionId && p.sessionId !== sessionId) continue;
        store.dispatch({
          type: 'event',
          sessionId: p.sessionId,
          event: {
            kind: 'question.asked',
            runId: p.runId as never,
            requestId: p.requestId,
            questions: p.questions as never,
          },
        });
      }
    }
  } catch {
    // §0.1 hard rule 10：dev fallback / 老 backend 不带 listPending 时静默
  }
}

export function makeDevSessionId(): string {
  return `dev-${cryptoRandomId()}`;
}

/**
 * §P2-B：dev 模式下的固定 sid。所有 dev 消息/草稿都进这个槽位，
 *   - 避免 `cryptoRandomId` 每次发消息都新合成一条空记录塞进 sidebar
 *   - 同一 sid 让中栏渲染 + 草稿恢复可预期
 *   - dev sid 不入 sessions 列表（重启归零；user 知道这是 dev mode）
 */
export const DEV_LOCAL_SID = '__dev_local__' as SessionId;

/**
 * §C+.6：把新建的 sessionId 加入左 sidebar 的 sessions 列表。
 *   - store 缺失 / sid 缺失：no-op
 *   - 重复 sid：reducer 会自动按 id 去重并更新 updatedAt（见 sessionReducer.addSession）
 */
function addSessionToStore(
  store: ReturnType<typeof useSessionStoreHandle>,
  sid: SessionId,
  title = '新会话',
  workspaceRoot?: string,
): void {
  if (!store || !sid) return;
  const item: SessionListItem = {
    id: sid,
    title,
    updatedAt: new Date().toISOString() as IsoTimestamp,
    ...(workspaceRoot ? { workspaceRoot } : {}),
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

export function makeMessage(
  role: StoreMessage['role'],
  text: string,
  attachments?: readonly InputAttachment[],
): StoreMessage {
  const msg: StoreMessage = {
    id: `${role}-${cryptoRandomId()}`,
    role,
    text,
    timestamp: new Date().toISOString(),
  };
  if (attachments && attachments.length > 0) {
    msg.attachments = attachments.map(toStoreAttachment);
  }
  return msg;
}

/** 输入框附件 → 气泡回显用的轻量视图（图片保留 dataURL，文本不带全文）。 */
function toStoreAttachment(a: InputAttachment): StoreMessageAttachment {
  if (isImageAttachment(a)) {
    return {
      kind: 'image',
      name: a.name,
      mimeType: a.mimeType,
      dataUrl: a.dataUrl,
      size: a.size,
    };
  }
  if (a.kind === 'file') {
    return {
      kind: 'file',
      name: a.name,
      mimeType: a.mimeType,
      size: a.size,
      status: a.status,
      ...(a.reason ? { reason: a.reason } : {}),
    };
  }
  return { kind: 'text', name: a.name, mimeType: a.mimeType, size: a.size };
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
      if (m.role === 'user')
        merged.push({ at: Date.parse(m.timestamp), turn: { role: 'user', content: m.text } });
      else if (m.role === 'system')
        merged.push({ at: Date.parse(m.timestamp), turn: { role: 'system', content: m.text } });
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

/**
 * §19 M5+ / v1.92+ Models-rescue：useShanhaiActions 第二参数 —— 由 caller
 *   （AppPropsBootstrap）持有当前 chat 头部 ModelSwitcher 选中的 modelId。
 *   ensureActiveSession 在 session.create 时把 modelId 透传给 main → 写入
 *   sessions.active_model_id → 下一条 send 时 chat adapter 按 sid 解析到该
 *   provider。否则 session.active_model_id 永远 NULL，chat adapter 永远落
 *   echo provider（用户感知"配了模型但没回应"）。
 *
 *   设计：getter（而非 value）—— ModelSwitcher 在切模型时改 AppPropsBootstrap
 *   state；同一份 actions.handle（闭包持久）每次现取最新 modelId，无需重渲染。
 */
export interface UseShanhaiActionsDeps {
  /** 当前 chat 头部 ModelSwitcher 选中的 modelId；null = 无选择（落 echo） */
  getCurrentModelId?: () => string | null;
  /**
   * 新建会话时要绑定的项目目录（多项目并行：每条会话一个目录）。
   *   null = 不显式指定，由主进程回退到「最近使用的项目」/ dataDir。
   *   同样是 getter：目录在顶栏切换后，下一次新建要用新值。
   */
  getWorkspaceRoot?: () => string | null;
}

export function useShanhaiActions(
  api: ShanhaiApi | null,
  deps: UseShanhaiActionsDeps = {},
): ShanhaiActions {
  const store = useSessionStoreHandle();
  // §Models-rescue：deps getter 保持引用稳定（useState 锁定，AppPropsBootstrap 每次
  //   render 传同一函数）—— 让下游 useCallback 的依赖数组不每次变，避免 onSend
  //   被重建导致 InputBox 失焦 / 草稿误清。
  const getCurrentModelId = deps.getCurrentModelId ?? ((): string | null => null);
  const getWorkspaceRoot = deps.getWorkspaceRoot ?? ((): string | null => null);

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
    // dev fallback 优先：没有 api（pure dev）→ 复用固定 sid，避免每次都新合成
    //   并塞一条空条目到 sidebar（之前就是这步让 sidebar 出现一堆「新会话」）。
    //   固定 sid 后，dev 模式下 input 草稿和 messages 都进同一个槽位，行为可预期。
    if (!api) {
      const sid = DEV_LOCAL_SID;
      setActive(sid);
      // §P2-B：dev 模式下不再 addSessionToStore（重启归零、不可入栏）。
      return sid;
    }
    try {
      // §Models-rescue：把当前 ModelSwitcher 选中的 modelId 透传给 main 端
      //   session.create handler，写入 SQLite sessions.active_model_id。
      //   下次 session.send 时 chat adapter 按 sid 解析到该 provider。
      //   - 缺省或 null 时 main 端会忽略字段（走 catalog.activeModelId 兜底
      //     → 进一步 null 时落 echo provider —— 旧行为兼容）。
      //   - 实时 getter 调用：onSend 时 ModelSwitcher 选了什么就用什么，
      //     不需要在 useCallback 依赖数组里挂 modelId（避免 InputBox 失焦）。
      const currentModelId = getCurrentModelId();
      const workspaceRoot = getWorkspaceRoot();
      const env = await api.invoke(
        'shanhai.session.create',
        {
          ...(currentModelId ? { modelId: currentModelId } : {}),
          ...(workspaceRoot ? { workspaceRoot } : {}),
        },
        cryptoRandomId(),
      );
      if (env.ok && env.result && typeof env.result === 'object') {
        const r = env.result as { sessionId?: string; session?: { workspaceRoot?: string } };
        if (r.sessionId) {
          const sid = r.sessionId as SessionId;
          setActive(sid);
          ensureSubscribed(api, sid);
          addSessionToStore(
            store,
            sid,
            '新会话',
            r.session?.workspaceRoot ?? workspaceRoot ?? undefined,
          );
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
  }, [api, store, setActive, getCurrentModelId, getWorkspaceRoot]);

  const onSend = useCallback(
    (text: string, mode: SendMode = 'auto', attachments?: readonly InputAttachment[]): void => {
      const displayText = text.trim();
      const attachmentList = attachments ?? [];
      const imagePayload = toSendImagePayload(attachmentList);
      // 附件正文不再进 user 文本：文本/文件统一交给主进程 ingest，
      //   消息落库只保留 displayText + attachment_ref（历史回放显示胶囊）。
      const documentPayload = toSendDocumentPayload(attachmentList);
      const sendPayload = [...imagePayload, ...documentPayload];
      const value = displayText;
      if (!value && sendPayload.length === 0) return;
      const unsendable = attachmentList.filter((a) => a.kind === 'file' && a.status !== 'ready');
      const unsendableNotice =
        unsendable.length > 0
          ? `**部分附件未发送**：\n${unsendable
              .map((a) => `· ${a.name}：${a.kind === 'file' ? a.reason : '当前环境无法读取'}`)
              .join('\n')}`
          : '';
      void ensureActiveSession().then((sid) => {
        if (!sid) {
          // eslint-disable-next-line no-console
          console.warn('[shanhai:onSend] ensureActiveSession returned null');
          return;
        }
        if (unsendableNotice) {
          appendMessage(sid, makeMessage('system', unsendableNotice));
        }
        // 真 sid 但还没订阅 → 这次送之前补一次 subscribe（幂等：模块级 SUBSCRIBED_SIDS 去重）
        ensureSubscribed(api, sid);
        // P1/P2：当前会话已有 run 在跑 → 不乐观插入 user 气泡。
        //   排队 / 插话都由主进程维护，生效时通过 pending_input.updated(dispatched)
        //   或 steer.applied 落进消息流；否则它会混进 buildHistoryForSend，
        //   被当成已发生的对话。空闲时（含 steer 退化为普通发送）仍走乐观插入。
        const before = store?.getState();
        const running = (before?.runsBySession[sid] ?? []).some((r) => r.status === 'running');
        //   2026-11-18：steer 带附件也能生效（图片走多模态 parts 注入）→ 同样 defer，
        //   steer.applied 事件落气泡并回显缩略图。
        //   auto + 运行中 + 附件：主进程会拒绝（图片不排队），这里乐观插入气泡，
        //   让用户能看到「自己发了什么 + 为什么失败」。
        const deferBubble =
          running && (mode === 'steer' || (mode === 'auto' && sendPayload.length === 0));
        if (!deferBubble) appendMessage(sid, makeMessage('user', displayText, attachmentList));
        // §Sidebar-order-v2：用户发消息 → 刷新该会话的「用户可见活跃时间」
        //   → 它在侧栏排到最前（最近活跃的会话在顶部）。
        //   配合 run.completed 的刷新，跑完后它仍在顶部附近，**不会掉回下面**。
        store?.dispatch({ type: 'touchSession', sessionId: sid });
        // §C+.7：取首条 user 文本（这里实际上就是 `value`，但走 store 读以防后续扩展），
        //   触发一次「标题生成」—— IPC 成功用回返的标题；失败走 renderer stub fallback。
        const sidState = store?.getState();
        const priorCount = sidState?.messagesBySession[sid]?.length ?? 0;
        const isFirstUser = running ? priorCount === 0 : priorCount <= 1; // 算上刚 append 的那条 = 1
        if (isFirstUser) {
          // 纯附件输入：用 <100 字时优先取附件头（【附件 1：xxx.txt】），纯图片用「图片」。
          requestTitle(api, store, sid, displayText || attachmentList[0]?.name || '附件', 32);
        }
        if (!api) {
          setTimeout(() => {
            appendMessage(
              sid,
              makeMessage('system', `[dev-only] ${DEV_FAKE_REPLY(value || '[附件]')}`),
            );
          }, 600);
          return;
        }
        // 上下文携带：把当前 session 已有 user/system 消息 + 已完成 assistant run
        //   按时间交错合并成 history 传给 main。修复 v1.83 之前「每次 send 都是独立
        //   turn」的回归 —— LLM 现在能看到全量上文。
        const s = store?.getState();
        const priorHistory = buildHistoryForSend(s?.messagesBySession[sid], s?.runsBySession[sid]);
        void api
          .invoke(
            'shanhai.session.send',
            {
              sessionId: sid,
              text: value,
              history: priorHistory,
              mode,
              ...(sendPayload.length > 0 ? { attachments: sendPayload } : {}),
            },
            cryptoRandomId(),
          )
          .then((res) => {
            if (res.ok) {
              // 竞态兜底：renderer 认为在跑 → 没插入气泡，但主进程此刻已空闲、直接派发了。
              //   steered=true 时由 steer.applied 事件负责落气泡，这里不重复插入。
              const result = (res as { result?: { queued?: boolean; steered?: boolean } }).result;
              if (deferBubble && result?.queued !== true && result?.steered !== true) {
                appendMessage(sid, makeMessage('user', displayText, attachmentList));
              }
              return;
            }
            // 打印真实 error code，方便定位断在哪
            // eslint-disable-next-line no-console
            const errCode =
              (res as { error?: { code?: string; userMessage?: string } }).error?.code ?? '?';
            const errMsg =
              (res as { error?: { code?: string; userMessage?: string } }).error?.userMessage ??
              '?';
            console.warn(
              `[shanhai:onSend] session.send 返 ok=false (code=${errCode}, msg=${errMsg})`,
              res,
            );
            // 竞态兜底：renderer 判定空闲但主进程已有 run（E_CONFLICT）→ 强制入队重试。
            //   2026-11-18：steer 带附件已被主进程放行；这里只剩 auto/queue 撞上运行中的
            //   场景 —— 图片仍不排队（PendingInput 纯文本），显式提示改用 Ctrl+Enter 插话。
            if (errCode === 'E_CONFLICT' && sendPayload.length > 0) {
              appendMessage(
                sid,
                makeMessage(
                  'system',
                  '**附件未能发送**：当前会话仍在运行中。\n\n' +
                    '请用 **Ctrl+Enter 插话**发送（支持图片，会并入当前任务），或等本轮结束后重新发送。',
                ),
              );
              return;
            }
            if (errCode === 'E_CONFLICT') {
              void api
                .invoke(
                  'shanhai.session.send',
                  { sessionId: sid, text: value, mode: 'queue' },
                  cryptoRandomId(),
                )
                .catch((e: unknown) => {
                  // eslint-disable-next-line no-console
                  console.warn('[shanhai:onSend] 排队重试失败', e);
                });
              return;
            }
            // §M4-18-a：附件类请求被主进程拒绝（例如运行中发送图片）→ 直接展示原因。
            if (errCode === 'E_BAD_REQUEST') {
              appendMessage(sid, makeMessage('system', `**消息未发出**：${errMsg}`));
              return;
            }
            // 业务性错误：给出准确原因，而不是笼统的「未接通 LLM」
            if (errCode === 'E_POOL_LOCK_HELD') {
              appendMessage(
                sid,
                makeMessage(
                  'system',
                  `**会话被占用，消息未发出**：${errMsg}\n\n` +
                    `通常是另一个实例（或还没完全退出的旧进程）仍持有该会话。\n` +
                    `· 稍等几秒后重新发送\n` +
                    `· 确认没有其它实例在运行后，重启应用即可清理残留的会话锁`,
                ),
              );
              return;
            }
            if (errCode === 'E_POOL_CAPACITY') {
              appendMessage(
                sid,
                makeMessage(
                  'system',
                  `**同时运行的会话已达上限，消息未发出**：${errMsg}\n\n` +
                    `请先等待其它会话完成或中断它们，再重新发送。`,
                ),
              );
              return;
            }
            // 显式暴露主进程错误（code + userMessage），不静默降级到 dev mock；
            // 之前静默降级会让"重启后接不上 LLM"这类问题难定位（用户只看到 dev
            // 提示文案，看不到主进程真实原因）。
            setTimeout(() => {
              appendMessage(
                sid,
                makeMessage(
                  'system',
                  `**主进程未接通 LLM**（code=${errCode}）：${errMsg}\n\n` +
                    `可能原因：\n` +
                    `1) orchestrator.start 抛错（看主进程 stdout：上一行 "[shanhai:onSend] session.send 返 ok=false" 后面有 console.warn(res) 的完整堆栈）\n` +
                    `2) session 在 DB 存在但 orchestrator 不知道（重启后 session.subscribe 未触发、in-memory state 未 warm-up）\n` +
                    `3) vite HMR 让 api 引用变成 null（DevTools Console 查 window.shanhai 是否为 undefined）\n\n` +
                    `终端 \`sh run "<msg>"\` 走的是真 LLM 通路。`,
                ),
              );
            }, 0);
          })
          .catch((err: unknown) => {
            console.warn('[shanhai:onSend] session.send IPC 抛错', err);
            appendMessage(
              sid,
              makeMessage(
                'system',
                `**IPC 调用失败**：${(err as Error).message ?? String(err)}\n\n` +
                  `可能原因：preload 没注入 window.shanhai（看主进程 \`[shanhai-preload]\` 日志）。\n` +
                  `终端 \`sh run "<msg>"\` 走的是真 LLM 通路。`,
              ),
            );
          });
      });
    },
    [api, appendMessage, ensureActiveSession, store],
  );

  // P0：中断必须带 runId（主进程校验 sessionId + runId）；失败要给用户可见反馈，
  //   不能再 void 吞掉 —— 旧实现漏传 runId，按钮实际永远 E_BAD_REQUEST。
  const onInterrupt = useCallback((): void => {
    const state = store?.getState();
    const sid = state?.activeSessionId ?? null;
    if (!sid || !api) return;
    const runs = state?.runsBySession[sid] ?? [];
    const active = [...runs].reverse().find((r) => r.status === 'running');
    // §Bug6 §suspended-run：run 挂起等 ask_user 时后端没有 status==='running' 的 run
    //   （runLoop 已退出、run.completed 已发 awaiting_user）—— 此时 busy 由
    //   pendingQuestion 驱动，输入框显示「执行中」。用户点停止必须能收尾，
    //   否则永远停不下来。回退用挂起项的 runId 调 interrupt。
    const targetRunId = active?.runId ?? state?.pendingQuestionsBySession?.[sid]?.runId;
    if (!targetRunId) return;
    void api
      .invoke('shanhai.session.interrupt', { sessionId: sid, runId: targetRunId }, cryptoRandomId())
      .then((res) => {
        if (res.ok) {
          // §P2.6 §orphan-run：run 由外部进程（AgentHub 托管 worker）拉起且进程已退出时，
          //   主进程会补一条 run.completed(interrupted) 并回 recovered=true。
          //   不给反馈的话用户会以为「点了停止什么都没发生」。
          const recovered =
            (res as { result?: { recovered?: boolean } }).result?.recovered === true;
          if (recovered) {
            appendMessage(
              sid,
              makeMessage('system', '该运行已结束（执行进程已退出，未留下最终结果）。'),
            );
          }
          return;
        }
        const code = (res as { error?: { code?: string } }).error?.code;
        // run 已经自然结束（读完状态到 abort 之间的窗口）→ 不打扰用户
        if (code === 'E_NOT_FOUND') return;
        const msg =
          (res as { error?: { userMessage?: string; code?: string } }).error?.userMessage ??
          code ??
          '未知错误';
        appendMessage(sid, makeMessage('system', `**中断失败**：${msg}`));
      })
      .catch((err: unknown) => {
        appendMessage(
          sid,
          makeMessage('system', `**中断失败**：${(err as Error).message ?? String(err)}`),
        );
      });
  }, [api, appendMessage, store]);

  // P1：取消一条排队中的消息（队列真相源在主进程；renderer 只发指令）。
  const onCancelPendingInput = useCallback(
    (pendingId: string): void => {
      const sid = store?.getState().activeSessionId ?? null;
      if (!sid || !api || !pendingId) return;
      void api
        .invoke('shanhai.session.pending.cancel', { sessionId: sid, pendingId }, cryptoRandomId())
        .then((res) => {
          if (res.ok) return;
          // eslint-disable-next-line no-console
          console.warn('[shanhai:onCancelPendingInput] 取消失败', res);
        })
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn('[shanhai:onCancelPendingInput] IPC 抛错', err);
        });
    },
    [api, store],
  );

  // §human-input：ask_user 卡片提交后调 IPC 'shanhai.question.answer'；
  //   成功（或后端返 E_NOT_FOUND / cancel 已 settle）后清空本地 pendingQuestion。
  //   失败 → 不清，等 runtime 重试或用户再次点提交（避免出现「已提交但 UI 仍弹卡」不一致）。
  //   §Bug2：dispatch 清空时按 sid 精确定位（来自 input.sessionId = 真值 sid），
  //   不依赖 activeSessionId —— 跨 session 切 tab 后清的是原 session 的挂起。
  const onAnswerQuestion = useCallback(
    async (input: {
      sessionId: string;
      requestId: string;
      answers: Record<string, string>;
      custom?: Record<string, string>;
    }): Promise<void> => {
      if (!api) return;
      try {
        const env = (await api.invoke(
          'shanhai.question.answer',
          input as never,
          cryptoRandomId(),
        )) as {
          ok: boolean;
          result?: { accepted: boolean };
          error?: { code: string; userMessage: string };
        };
        if (env.ok) {
          store?.dispatch({
            type: 'pendingQuestion/clear',
            sessionId: input.sessionId as never,
          });
          return;
        }
        const code = env.error?.code ?? 'unknown';
        // §Bug6 §stale-question：后端已没有这条挂起记录（5min 超时 / 已取消 / 重启
        //   丢了 row）→ 提交必然续跑失败。必须清掉本地弹窗并告诉用户；修前只
        //   console.warn：弹窗消失、聊天记录无选择、todo 不执行、busy 恒真，
        //   用户看到的就是「会话突然停止」。
        if (code === 'E_NOT_FOUND') {
          store?.dispatch({
            type: 'pendingQuestion/clear',
            sessionId: input.sessionId as never,
          });
          appendMessage(
            input.sessionId as SessionId,
            makeMessage(
              'system',
              '这次提问已失效（等待超时或已取消），任务没有继续。可以重新发送消息让我接着做。',
            ),
          );
          return;
        }
        // 其他错误：保留挂起让用户可重试，同时给可见反馈
        appendMessage(
          input.sessionId as SessionId,
          makeMessage(
            'system',
            `**提交失败**：${env.error?.userMessage ?? env.error?.code ?? 'unknown'}`,
          ),
        );
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[shanhai] question.answer failed:', e);
      }
    },
    [api, store, appendMessage],
  );

  // §human-input §Bug4：ask_user 卡片点「取消」时改调 IPC 'shanhai.question.cancel'
  //   —— 替代 'shanhai.session.interrupt'。原因：
  //   - session.interrupt 副作用太大 —— abort 整个 session 的 run 而非仅 ask_user
  //   - 不会真正清理 ask_user 的 bridge entry + resume payload，留下 5min 内 zombie bridge
  //     + 永久 resume payload（多 session 并发时还会污染其它 session 的同 key 清理路径）
  //   - 新通道 shanhai.question.cancel 走 Orchestrator.cancelHuman 原子清理三个资源。
  const onCancelQuestion = useCallback(
    // §Bug4：取消参数带 requestId —— 不再用 runId 推断（防止 stale 状态）。§Bug3：
    //   sessionId 也来自 store 真值（挂起发生时的 sid），不依赖 caller 传。
    async (input: { sessionId: string; requestId: string; runId: string }): Promise<void> => {
      if (!api) return;
      // §human-input：取消必须有 requestId；store 全量缓存里查 ——
      //   即使用户已切到别的 session，仍能 cancel 那个 session 的 ask。
      const sidFromCache = (Object.values(store?.getState().pendingQuestionsBySession ?? {}).find(
        (q) => q.requestId === input.requestId,
      )?.sessionId ?? null) as string | null;
      // requestId 必须能 match 到一条挂起；否则 safe noop（避免误清）
      const pendingAll = store?.getState().pendingQuestionsBySession ?? {};
      if (Object.values(pendingAll).every((q) => q.requestId !== input.requestId)) {
        // eslint-disable-next-line no-console
        console.warn(
          `[shanhai] onCancelQuestion: requestId=${input.requestId} not in pendingQuestionsBySession (skip cancel)`,
        );
        return;
      }
      try {
        const env = (await api.invoke(
          'shanhai.question.cancel',
          {
            requestId: input.requestId,
            reason: 'user_cancelled',
            ...(sidFromCache ? { sessionId: sidFromCache } : {}),
          },
          cryptoRandomId(),
        )) as { ok: boolean; error?: { userMessage?: string; code?: string } };
        if (env.ok) {
          // §Bug2：清时显式带 sid——按 sid 精确定位（不依赖 activeSessionId）。
          //   sid 来自全量缓存反查 = 当时的真值。
          store?.dispatch({
            type: 'pendingQuestion/clear',
            sessionId: sidFromCache as never,
          });
        } else {
          // eslint-disable-next-line no-console
          console.warn(
            `[shanhai] question.cancel rejected: ${env.error?.userMessage ?? env.error?.code ?? 'unknown'}`,
          );
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[shanhai] question.cancel failed:', e);
      }
      void input.runId;
    },
    [api, store],
  );

  const onCreateSession = useCallback(async (): Promise<void> => {
    // docs/PLAN-multi-session-parallel P2：「+ 新建」只清 UI，不退订、不释放 pool。
    //   真正的 shanhai.session.create 由 ensureActiveSession（onSend 路径）首次触发；
    //   这样 sid 只在用户真正发消息时才落进 sidebar，避免一堆空会话堆积。
    //   旧实现：先调 releaseSubscribed（清 route + 释放 pool slot）。P1+ 已将 pool
    //   slot 与订阅解耦，P2 进一步移除退订 —— 后台 run 可继续推进。
    setActive(null);
  }, [setActive]);

  const onSelectSession = useCallback(
    (id: string): void => {
      // docs/PLAN-multi-session-parallel P2：切会话不再退订。
      //   旧实现调 releaseSubscribed(api, currentSid) —— 撤销事件路由 + 释放 pool slot。
      //   后果：切走期间旧会话的事件不再推给 renderer，后台完成的回复丢失。
      //   新行为：只改 activeSessionId；事件持续流入 store（因为订阅未断）；
      //   切回时直接看到完整结果。pool slot 由 send/done 自行管理（P1 已解耦）。
      setActive(id as SessionId);
      // §P2-C2 — 写入 last active，下次启动恢复
      setLastActiveSessionId(id);
      // §C-rightpane-session-agg：右栏切换立刻显式触发 session 真值加载，
      //   不必等 store.subscribe 兜底（history.load 异步期间右栏不能空着）。
      //   - 钩子由 AppPropsBootstrap 在 SessionDashboardStoreProvider 内部挂出
      //   - dev mock 下钩子可能未挂，try/catch 静默吞错
      try {
        if (typeof window !== 'undefined') {
          type WindowWithLoadHook = typeof window & {
            __shanhai_load_session_dashboard__?: (sid: string) => void;
          };
          const w = window as WindowWithLoadHook;
          w.__shanhai_load_session_dashboard__?.(id);
        }
      } catch {
        /* swallow — dev fallback 静默 */
      }
      // docs/PLAN-multi-session-parallel P3：切回会话 → 增量 catch-up。
      //   旧实现按 messages 长度判断（length > 0 即跳过），导致后台完成的 assistant 回复永远丢。
      //   新行为：按 store.lastSeqBySession[sid] 与当前活跃 sid 切换无差异；
      //   切回时调 history.load({fromSeq: lastSeq ?? 0}) 拿增量事件补齐 store。
      //   实时事件由订阅持续推入（不会丢）；catch-up 与实时并发由 reducer 自然去重
      //   （message.completed 单条聚合、run.started 已存在的 run 合并）。
      if (!api) return;
      if (id.startsWith('dev-') || id === DEV_LOCAL_SID) return;
      const sid = id as SessionId;
      // §remote-view-live：飞书远程桥建/驱动的会话，桌面从未 send 过 → 没有 IPC 订阅，
      //   切过来只能看到点击那一刻的历史快照，后续事件（思考/工具/回复）全部收不到。
      //   这里补一次订阅（幂等；P2 之后订阅不再占 pool slot，多订几个也没有代价）。
      ensureSubscribed(api, sid);
      // §human-input §cross-session-recovery：question.asked 是实时事件不落库，
      //   若订阅断/事件丢失则 pendingQuestionsBySession[sid] 为空 → 切过去看不到
      //   弹窗、activeSessionBusy=false → 会话看起来"中断"。切会话时补一次 listPending
      //   恢复挂起的 ask_user（与 bootstrapSessionList 启动恢复同模式）。
      void recoverPendingQuestions(api, store, sid);
      const cur = store?.getState();
      const lastSeq = cur?.lastSeqBySession[sid] ?? 0;
      void loadAndSeedSession(store, api, sid, lastSeq).catch(() => undefined);
      // P2-9：`todo.updated` 只在写入时下发 —— 切回历史会话 / 重启后要显式拉一次快照，
      //   否则输入框上方的任务条会一直空着（历史回放里没有 todo 事件）。
      void loadSessionTodos(store, api, sid).catch(() => undefined);
    },
    [api, setActive, store],
  );

  /**
   * §branch — 会话分支：把「截至 runId 这个 run 结论」的上下文完整复刻到新会话，
   *   并**自动切换过去**（用户可以直接在结论之上继续追问）。
   *
   *   流程：
   *     1. IPC 'shanhai.session.branch' → 主进程复制事件前缀 + 重建 LLM 上下文
   *     2. 新会话入 sidebar（标题来自主进程）
   *     3. 切到新会话（onSelectSession 会做 history.load 回放 → 气泡可见）
   *     4. 订阅新会话事件（后续发消息的实时流）
   *
   *   失败一律返 null（不抛）：UI 层只需要知道「没成」。
   */
  const onBranch = useCallback(
    async (input: { sourceSessionId: string; runId: string }): Promise<string | null> => {
      if (!api) return null;
      if (!input.sourceSessionId || !input.runId) return null;
      try {
        const env = await api.invoke(
          'shanhai.session.branch',
          { sourceSessionId: input.sourceSessionId, runId: input.runId },
          cryptoRandomId(),
        );
        if (!env.ok) {
          // eslint-disable-next-line no-console
          console.warn('[shanhai:onBranch] session.branch failed:', env);
          return null;
        }
        const result = (env.result ?? {}) as {
          sessionId?: string;
          title?: string;
        };
        const newSid = result.sessionId;
        if (!newSid) return null;
        // 入 sidebar：继承源会话的项目目录（分支必然在同一目录内）
        const cur = store?.getState();
        const source = cur?.sessions.find((s) => s.id === input.sourceSessionId);
        addSessionToStore(
          store,
          newSid as SessionId,
          result.title ?? '分支会话',
          source?.workspaceRoot,
        );
        // 切到新会话（触发 history.load → 回放已复制的气泡）
        onSelectSession(newSid);
        // 订阅新会话事件（后续发消息的实时流）
        ensureSubscribed(api, newSid as SessionId);
        return newSid;
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[shanhai:onBranch] session.branch failed:', e);
        return null;
      }
    },
    [api, store, onSelectSession],
  );

  /**
   * §P2-D — 调 IPC 删会话；成功后立即本地 dispatch removeSession。
   *   - dev 模式：直接清 store（后端没东西可删）
   *   - 成功数 = backend 返的 deletedCount；本地同步清掉的条数未必一致
   *     （比如 backend 把已 archived 的也清掉，本地 store 之前就不含）
   */
  const deleteSessions = useCallback(
    async (opts: {
      ids?: readonly string[];
      deleteAll?: boolean;
      includeArchived?: boolean;
    }): Promise<number> => {
      // 防御：dev 模式不调 IPC
      if (!api) {
        if (store) {
          const cur = store.getState();
          if (opts.deleteAll === true) {
            // 全清：清空所有「真实 sid」；dev sid 视为无意义也清
            for (const s of cur.sessions) {
              store.dispatch({ type: 'removeSession', sessionId: s.id });
            }
          } else if (opts.ids && opts.ids.length > 0) {
            for (const id of opts.ids) {
              store.dispatch({ type: 'removeSession', sessionId: id as SessionId });
            }
          }
          if (cur.activeSessionId && (opts.deleteAll || opts.ids?.includes(cur.activeSessionId))) {
            store.dispatch({ type: 'setActive', sessionId: null });
          }
        }
        return 0;
      }
      // IPC 路径
      try {
        const res = await api.invoke(
          'shanhai.session.delete',
          {
            ...(opts.ids && opts.ids.length > 0 ? { sessionIds: opts.ids } : {}),
            deleteAll: opts.deleteAll === true,
            includeArchived: opts.includeArchived === true,
          },
          cryptoRandomId(),
        );
        if (!res.ok || !res.result) {
          // eslint-disable-next-line no-console
          console.warn(
            '[shanhai:deleteSessions] IPC 失败：',
            (res as { error?: { userMessage?: string } }).error?.userMessage ?? 'unknown',
          );
          // §P2-D：IPC 失败时降级到本地清（preload forbidden / 通道未注册时也能清掉 sidebar）
          //   SQLite 由用户自己清；这里至少让 UI 状态恢复
          if (store) {
            if (opts.deleteAll === true) {
              for (const s of store.getState().sessions) {
                store.dispatch({ type: 'removeSession', sessionId: s.id });
              }
            } else if (opts.ids && opts.ids.length > 0) {
              for (const id of opts.ids) {
                store.dispatch({ type: 'removeSession', sessionId: id as SessionId });
              }
            }
          }
          return 0;
        }
        const r = res.result as { deletedCount: number };
        // 本地同步：清掉 store.sessions 里被删的
        if (store) {
          if (opts.deleteAll === true) {
            // 全清：本地一律清空（不论 archived）；简单可靠
            for (const s of store.getState().sessions) {
              // §19 M5+ / v1.92+ Models-rescue：删 session 时释放它的 pool slot
              //   （main 端 session.delete 内部会 release，但本端 refcount 仍占
              //    一个 SUBSCRIBED_SIDS 条目 —— 主动清掉避免下次重启累计脏数据）
              releaseSubscribed(api, s.id as SessionId);
              store.dispatch({ type: 'removeSession', sessionId: s.id });
            }
          } else if (opts.ids && opts.ids.length > 0) {
            for (const id of opts.ids) {
              // §Models-rescue：同上 —— 删一个清一个
              releaseSubscribed(api, id as SessionId);
              store.dispatch({ type: 'removeSession', sessionId: id as SessionId });
            }
          }
        }
        return r.deletedCount;
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[shanhai:deleteSessions] 调用失败：', e);
        return 0;
      }
    },
    [api, store],
  );

  // ─── 「一键回退」三件套 ─────────────────────────────────────────────
  //  - 所有回退点按 sessionId 隔离；未显式传时用 activeSessionId
  //  - 回退成功后：清本地可视历史 → 从 seq=0 重新 seed → 回填输入框草稿
  //  - 失败（冲突 / 有会话在跑 / 校验失败）返回可读错误，不静默

  const resolveCheckpointSession = useCallback(
    (explicit?: string): SessionId | null =>
      (explicit as SessionId | undefined) ?? store?.getState().activeSessionId ?? null,
    [store],
  );

  const refreshCheckpoints = useCallback(
    async (sessionId?: string): Promise<TurnCheckpointView[]> => {
      if (!api) return [];
      const sid = resolveCheckpointSession(sessionId);
      if (!sid) return [];
      try {
        const env = await api.invoke(
          'shanhai.checkpoint.list',
          { sessionId: sid },
          cryptoRandomId(),
        );
        if (!env.ok || !env.result) return [];
        const r = env.result as { checkpoints?: TurnCheckpointView[] };
        return r.checkpoints ?? [];
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[shanhai:checkpoint] list failed:', e);
        return [];
      }
    },
    [api, resolveCheckpointSession],
  );

  const planCheckpointRollback = useCallback(
    async (input: {
      sessionId?: string;
      checkpointId: string;
    }): Promise<
      { ok: true; plan: CheckpointPlanView } | { ok: false; error: string; conflicts?: string[] }
    > => {
      if (!api) return { ok: false, error: '当前为离线预览模式，无法回退' };
      const sid = resolveCheckpointSession(input.sessionId);
      if (!sid) return { ok: false, error: '当前没有活动会话' };
      try {
        const env = await api.invoke(
          'shanhai.checkpoint.plan',
          { sessionId: sid, checkpointId: input.checkpointId },
          cryptoRandomId(),
        );
        if (!env.ok || !env.result) {
          const err = env.error as
            | { userMessage?: string; message?: string; details?: { conflicts?: string[] } }
            | undefined;
          return {
            ok: false,
            error: err?.userMessage ?? err?.message ?? '预检失败',
            ...(err?.details?.conflicts ? { conflicts: err.details.conflicts } : {}),
          };
        }
        return { ok: true, plan: env.result as CheckpointPlanView };
      } catch (e) {
        return { ok: false, error: (e as Error).message ?? String(e) };
      }
    },
    [api, resolveCheckpointSession],
  );

  const rollbackCheckpoint = useCallback(
    async (input: {
      sessionId?: string;
      checkpointId: string;
      force?: boolean;
    }): Promise<
      | { ok: true; result: CheckpointRollbackView; promptText: string | null }
      | { ok: false; error: string; conflicts?: string[] }
    > => {
      if (!api) return { ok: false, error: '当前为离线预览模式，无法回退' };
      const sid = resolveCheckpointSession(input.sessionId);
      if (!sid) return { ok: false, error: '当前没有活动会话' };
      try {
        const env = await api.invoke(
          'shanhai.checkpoint.rollback',
          {
            sessionId: sid,
            checkpointId: input.checkpointId,
            confirm: true,
            ...(input.force === true ? { force: true } : {}),
          },
          cryptoRandomId(),
        );
        if (!env.ok || !env.result) {
          const err = env.error as
            | { userMessage?: string; message?: string; details?: { conflicts?: string[] } }
            | undefined;
          return {
            ok: false,
            error: err?.userMessage ?? err?.message ?? '回退失败',
            ...(err?.details?.conflicts ? { conflicts: err.details.conflicts } : {}),
          };
        }
        const result = env.result as CheckpointRollbackView;
        // 本地历史重置 + 从 0 重新 seed（main 侧事件流已被截断）
        try {
          store?.dispatch({ type: 'history/reset', sessionId: sid });
          await loadAndSeedSession(store, api, sid, 0);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn('[shanhai:checkpoint] reload history failed:', e);
        }
        // 方案 B：回退到提问点 → 后端已重新挂起提问，这里把问题卡片重新投影到 store。
        //   必须在 history/reset 之后 dispatch —— reset 会清掉 pendingQuestion。
        if (result.kind === 'ask' && result.question) {
          try {
            store?.dispatch({
              type: 'event',
              sessionId: sid,
              event: {
                kind: 'question.asked',
                runId: result.question.runId,
                requestId: result.question.requestId,
                questions: result.question.questions,
              },
            });
          } catch (e) {
            // eslint-disable-next-line no-console
            console.warn('[shanhai:checkpoint] reopen question card failed:', e);
          }
        }
        // 回填被撤销的提示词（不自动发送）
        const promptText = result.promptText ?? null;
        if (promptText && promptText.length > 0) {
          saveDraft(sid, promptText);
        }
        return { ok: true, result, promptText };
      } catch (e) {
        return { ok: false, error: (e as Error).message ?? String(e) };
      }
    },
    [api, resolveCheckpointSession, store],
  );

  /**
   * §P2-C2 — 启动时拉历史会话列表 → store.sessions；同时按 localStorage 恢复 lastActive。
   *   - 没 api（pure dev）→ 直接返 ok（不报错，dev fallback 即可）
   *   - history.list 失败 → 静默 no-op（C2 渲染层会按 empty 列表正常显示「暂无历史会话」）
   *   - 幂等：caller 多次调用安全（按 §0.4 静默吞掉）
   */
  // 用 ref 暴露 onSelectSession 给 bootstrap 内部回调（避免依赖循环）
  const onSelectSessionRef = useMemoRef<typeof onSelectSession>(onSelectSession);

  const bootstrapSessionList = useCallback(async (): Promise<void> => {
    if (!api) {
      // dev 路径：无需拉历史，store 已有/没有都行；不报错
      // §P2-B：清掉 v1.83 之前 + P2-A 修复前可能塞进的 dev 残留条目
      //   （之前 dev fallback 用 makeDevSessionId 每次都 addStore，会堆一堆空会话）
      if (store) {
        const cur = store.getState();
        const cleaned = cur.sessions.filter((s) => !s.id.startsWith('dev-'));
        if (cleaned.length !== cur.sessions.length) {
          store.dispatch({ type: 'setSessions', sessions: cleaned });
        }
        if (cur.activeSessionId?.startsWith('dev-')) {
          setActive(null);
          setLastActiveSessionId(null);
        }
      }
      return;
    }
    try {
      const items = await fetchSessionItems(api);
      // §P2-D：历史会话如果 title 是空（之前 P2-A 写回没接上导致的）→ 拉一次 history.load
      //   拿 meta.title 补全。补完再 dispatch，否则用户看到的还是「新会话」。
      if (items.length > 0) await backfillMissingTitles(api, items);
      if (store) store.dispatch({ type: 'setSessions', sessions: items });
      restoreActiveOrAutoselect(store, items, onSelectSessionRef.current);
    } catch (e) {
      // §0.1 hard rule 10：静默
      // eslint-disable-next-line no-console
      console.warn('[shanhai:bootstrap] history.list 失败', e);
    }
    // §human-input §cross-restart-recovery：list 完 session 后立刻拉一次
    //   listPending —— 把 SQLite-backed bridge 里仍挂起的 ask_user 推到 UI。
    //   失败静默（§0.1 hard rule 10）。
    await recoverPendingQuestions(api, store);
    // onSelectSessionRef 由 useMemoRef 在每次 onSelectSession 变时同步 .current；
    //   放 deps 列表里既无意义又会让 lint 持续报（ref 不该进 hook deps）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, store, onSelectSessionRef, setActive]);

  /**
   * §remote-sync-list — 定时回查会话列表。
   *   飞书远程桥 / CLI / 定时任务建的会话发生在主进程或别的进程里，没有事件推到 renderer，
   *   之前只能重启窗口才看得到。这里做一次廉价 diff：只有变化才 setSessions。
   */
  const refreshSessionList = useCallback(async (): Promise<boolean> => {
    if (!api || !store) return false;
    try {
      const items = await fetchSessionItems(api);
      // §sidebar-order-stability：id 集合不变时保持当前顺序（只刷新字段），
      //   避免运行中会话因 updatedAt 抖动被顶到列表最上 → 侧栏看起来在跳。
      const merged = mergeSessionList(store.getState().sessions, items);
      if (!merged.changed) return false;
      store.dispatch({ type: 'setSessions', sessions: merged.sessions });
      return true;
    } catch {
      // §0.1 hard rule 10：静默
      return false;
    }
  }, [api, store]);

  /**
   * §stale-run-heal — 增量回放磁盘事件，自愈「UI 永远执行中」。
   *
   *   场景：run 在主进程其实已失败/中断（EventStore 已落 run.completed），但
   *   renderer 因为订阅建立晚于事件、IPC 事件丢失、或上一次 handler 抛错而没收到
   *   → runsBySession 里那条 run 永远 'running'，输入框一直「排队发送」，
   *   消息进主进程队列后也没有 run 收尾来 drain —— 用户只能点「回退」
   *   （history/reset 会清掉 runsBySession）才恢复。
   *
   *   这里按 lastSeq 做一次增量 catch-up：把磁盘上漏掉的事件补进 reducer。
   *   - 真在跑的 run：没有新事件，no-op（代价仅一次 IPC）
   *   - 已收尾但丢事件：补到 run.completed → busy 复位
   *   返回补齐的新事件条数。
   */
  const catchUpSession = useCallback(
    async (sessionId: SessionId): Promise<number> => {
      if (!api || !store) return 0;
      if (sessionId.startsWith('dev-') || sessionId === DEV_LOCAL_SID) return 0;
      const lastSeq = store.getState().lastSeqBySession[sessionId] ?? 0;
      const nextSeq = await loadAndSeedSession(store, api, sessionId, lastSeq);
      return Math.max(0, nextSeq - lastSeq);
    },
    [api, store],
  );

  /**
   * §Run-process — 懒加载某个 run 的「运行过程」明细。
   *
   *   历史会话以 summary 模式加载 → 思维链正文与工具输出已被主进程裁掉，
   *   折叠块里只有「N 轮对话 / N 次工具 / 思考 N 字」。
   *   用户点开折叠块时调本方法 → 按 runId 拉明细 → 写回 store。
   *
   *   幂等：已加载过（processLoaded=true）直接返回，不重复拉。
   *   失败：dispatch runProcess/failed → 折叠块显示「加载失败，点击重试」。
   */
  const loadRunProcess = useCallback(
    async (input: { sessionId: string; runId: string }): Promise<void> => {
      if (!api || !store) return;
      const sid = input.sessionId as SessionId;
      const rid = input.runId as RunId;
      // 已加载 → 不重复拉（幂等）
      const runs = store.getState().runsBySession[sid] ?? [];
      const existing = runs.find((r) => r.runId === rid);
      if (existing?.processLoaded === true) return;
      // 在途中 → 不重复发 IPC。
      //   折叠块的懒加载 effect 会在每次渲染后重新触发（回调引用变化 → deps 变化），
      //   若不加这层守卫，会在首个 IPC 返回前就重复发一串相同请求。
      //   processLoading 由下面的 dispatch 同步置位，所以能覆盖「并发重入」。
      if (existing?.processLoading === true) return;
      // 标记加载中（折叠块显示提示；避免重复点触发多次 IPC）
      store.dispatch({ type: 'runProcess/loading', sessionId: sid, runId: rid });

      const res = await api.invoke(
        'shanhai.session.run.process',
        { sessionId: input.sessionId, runId: input.runId },
        cryptoRandomId(),
      );
      if (!res.ok || !res.result) {
        store.dispatch({ type: 'runProcess/failed', sessionId: sid, runId: rid });
        return;
      }
      const detail = res.result as {
        sessionId: string;
        runId: string;
        events: HistoryEventLite[];
      };
      // §Run-process-simplify：主进程只回**原始事件**，装配统一走 reducer。
      //   把该 run 的事件投影成 AgentEvent → 用与实时对话 / 历史回放
      //   **完全同一条** reduceEvent 路径装配出 turns / toolCalls。
      //   （不再由主进程另写一份装配逻辑 —— 两份实现迟早漂移。）
      const agentEvents: AgentEvent[] = [];
      for (const ev of detail.events) {
        const proj = projectRunProcessEvent(ev, rid);
        if (proj) agentEvents.push(proj);
      }
      const assembled = assembleRunProcessDetail(sid, rid, agentEvents);
      store.dispatch({
        type: 'runProcess/loaded',
        sessionId: sid,
        runId: rid,
        turns: assembled.turns,
        toolCalls: assembled.toolCalls,
      });
    },
    [api, store],
  );

  return useMemo(
    () => ({
      onSend,
      onInterrupt,
      onCancelPendingInput,
      onCreateSession,
      onSelectSession,
      // §branch — 会话分支（复刻上下文到新会话并切过去）
      onBranch,
      bootstrapSessionList,
      refreshSessionList,
      catchUpSession,
      // §Run-process — 懒加载运行过程明细
      loadRunProcess,
      deleteSessions,
      // §human-input：ask_user 卡片回调；AppPropsBootstrap 注入到 AppProps。
      onAnswerQuestion,
      onCancelQuestion,
      refreshCheckpoints,
      planCheckpointRollback,
      rollbackCheckpoint,
      hasApi: api !== null,
    }),
    [
      api,
      onSend,
      onInterrupt,
      onCancelPendingInput,
      onCreateSession,
      onSelectSession,
      // §branch
      onBranch,
      bootstrapSessionList,
      refreshSessionList,
      catchUpSession,
      loadRunProcess,
      deleteSessions,
      onAnswerQuestion,
      onCancelQuestion,
      refreshCheckpoints,
      planCheckpointRollback,
      rollbackCheckpoint,
    ],
  );
}

/**
 * 把最新值塞进 ref —— 用来在 useCallback 内部拿到「不进入依赖」的函数引用，
 * 避免循环依赖（bootstrapSessionList 内调 onSelectSession 但 onSelectSession
 *   又依赖 store / api，那些已经在它自己的依赖里）。
 */
function useMemoRef<T>(value: T): { current: T } {
  const ref = useRef<T>(value);
  // 用 useMemo 让 ref 跟着 value 变；避免 render 间 ref 失同步
  useMemo(() => {
    ref.current = value;
  }, [value]);
  return ref;
}

// ─── §P2-C2 / §P2-D — 启动装载 + 懒加载相关 helpers ─────────────────────────

type SessionStoreLike = ReturnType<typeof useSessionStoreHandle>;

/**
 * §Sidebar-order-v2：会话列表单页上限（后端 history.list 的 limit）。
 *   作用：mergeSessionList 判断「后端这一页是否被截断」——
 *   拉满 limit 时，不能把「没出现在这一页」的会话当成已删除。
 */
const SESSION_LIST_LIMIT = 200;

/**
 * §sidebar-order — 侧栏排序的稳定比较器：updatedAt DESC，id ASC 兜底。
 *
 *   仅用于**新发现**的会话之间的相对次序（它们要插到列表头部）。
 *   注意：不用它给整个列表排序 —— 列表的排序键是本地维护的
 *   「用户可见活跃时间」（见 SessionListItem.updatedAt），
 *   后端 updated_at 每个 delta 都变，不能直接当排序键。
 *
 *   后端 `ORDER BY updated_at DESC` 没有第二排序键：同一毫秒创建（远程同步 /
 *   批量恢复）的会话在多次查询间相对顺序不保证稳定 → 用 id 做确定性兜底。
 */
function compareSessionItems(a: SessionListItem, b: SessionListItem): number {
  const ta = Date.parse(a.updatedAt);
  const tb = Date.parse(b.updatedAt);
  const aValid = Number.isFinite(ta);
  const bValid = Number.isFinite(tb);
  if (aValid && bValid && ta !== tb) return tb - ta;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * §Sidebar-order-v2 — 轮询刷新时的列表合并（**字段补丁，绝不重排**）。
 *
 *   背景（两个真实问题）：
 *     1. 运行中的会话，其 updated_at 会被每个 delta 刷新 → 每 3s 轮询都判定
 *        「列表变了」→ setSessions 整数组替换 → 侧栏重渲染 + 日期闪烁 +
 *        **主区跟着重渲染**（用户观感：当前会话「重新加载了一下」）。
 *     2. 旧规则在 id 集合变化时直接采用后端顺序（updated_at DESC），
 *        与本地「活跃时间」是两套排序规则 → 侧栏顺序与显示日期互相打架。
 *
 *   现在的规则：
 *     - 新增会话 → 插到**头部**（不采用后端整体顺序）
 *     - 删除会话 → 移除（列表被 limit 截断时除外 —— 那不是删除）
 *     - 其余会话 → **保持当前相对顺序**，只刷新 title / workspaceRoot
 *     - **不写 updatedAt** → 排序键只由 touchSession 驱动（用户可见里程碑），
 *       轮询不再制造排序抖动，也不再触发无意义 dispatch。
 *
 *   @returns changed = 是否需要 dispatch（字段无变化则不触发重渲染）
 */
export function mergeSessionList(
  current: readonly SessionListItem[],
  incoming: readonly SessionListItem[],
): { changed: boolean; sessions: SessionListItem[] } {
  if (current.length === 0) {
    return { changed: incoming.length > 0, sessions: [...incoming] };
  }
  const incomingById = new Map(incoming.map((s) => [s.id, s] as const));
  const currentIds = new Set(current.map((s) => s.id));

  // §Sidebar-order-v2：轮询是「字段补丁」，不是「重排」。
  //   增：新会话插到头部（彼此按后端 updatedAt 倒序）
  //   删：后端不再返回的会话移除（但列表可能被 limit 截断 → 那不是删除，见下）
  //   改：只刷新 title / workspaceRoot
  //   **不动 updatedAt** —— 后端 updated_at 每个 delta 都变（流式输出时每 3s 变一次），
  //   把它写回本地会让排序键高频抖动 → 侧栏看起来在跳、且整数组替换导致主区重渲染。
  //   本地 updatedAt 的唯一写入方是 touchSession（用户可见的里程碑）。
  const added = incoming.filter((s) => !currentIds.has(s.id));
  // 后端 list 有 limit → 拉满时不能把「没出现在这一页」的会话当成已删除。
  const listTruncated = incoming.length >= SESSION_LIST_LIMIT;

  let changed = added.length > 0;
  const next: SessionListItem[] = [];

  // 新会话插到头部（彼此按后端 updatedAt 倒序）
  for (const s of [...added].sort(compareSessionItems)) next.push(s);

  // 已有会话：保持当前相对顺序，只刷新字段
  for (const c of current) {
    const fresh = incomingById.get(c.id);
    if (!fresh) {
      // 后端这一页没返回它 —— 可能是真被删了，也可能是被 limit 截断。
      // 截断时**保留**（宁可列表里多一条旧的，也不能让用户的会话凭空消失）。
      if (!listTruncated) {
        changed = true;
        continue;
      }
      next.push(c);
      continue;
    }
    const sameTitle = fresh.title === c.title;
    const sameRoot = (fresh.workspaceRoot ?? '') === (c.workspaceRoot ?? '');
    if (sameTitle && sameRoot) {
      next.push(c);
      continue;
    }
    changed = true;
    next.push({
      ...c,
      title: fresh.title,
      ...(fresh.workspaceRoot !== undefined
        ? { workspaceRoot: fresh.workspaceRoot }
        : c.workspaceRoot !== undefined
          ? { workspaceRoot: c.workspaceRoot }
          : {}),
    });
  }
  return { changed, sessions: changed ? next : [...current] };
}

/** §P2-C2 — 拉后端 history.list → SessionListItem[] */
async function fetchSessionItems(api: ShanhaiApi): Promise<SessionListItem[]> {
  const res = await api.invoke(
    'shanhai.session.history.list',
    { includeArchived: false, limit: SESSION_LIST_LIMIT },
    cryptoRandomId(),
  );
  if (!res.ok || !res.result) return [];
  const r = res.result as {
    sessions: Array<{ id: string; title: string; updatedAt: string; workspaceRoot?: string }>;
  };
  return r.sessions
    .map((s) => ({
      id: s.id as SessionId,
      title: s.title,
      updatedAt: s.updatedAt as IsoTimestamp,
      ...(typeof s.workspaceRoot === 'string' && s.workspaceRoot.length > 0
        ? { workspaceRoot: s.workspaceRoot }
        : {}),
    }))
    .sort(compareSessionItems);
}

/**
 * §P2-D — 懒补 title 缺失的 session。
 *   之前 P2-A 之前发的会话 title 字段是空（handleSessionTitleGenerate 写回没接上）；
 *   用户点开会话调 history.load 拿 meta.title → 这里把 sidebar 那条更新一下。
 *   不阻塞主路径：单条静默。
 */
async function backfillMissingTitles(api: ShanhaiApi, items: SessionListItem[]): Promise<void> {
  const missing = items.filter((s) => !s.title || s.title === '新会话');
  if (missing.length === 0) return;
  // 并发拉（最多 8 个并发，N 通常很小）
  const queue = missing.slice(0, 8);
  await Promise.all(
    queue.map(async (s) => {
      try {
        const r = await api.invoke(
          'shanhai.session.history.load',
          { sessionId: s.id },
          cryptoRandomId(),
        );
        if (!r.ok || !r.result) return;
        const meta = (r.result as { meta: { title?: string } | null }).meta;
        if (meta?.title) s.title = meta.title;
      } catch {
        // 静默
      }
    }),
  );
}

/** §P2-C2 — 恢复 lastActive 或首次启动 autoselect 最新一条 */
function restoreActiveOrAutoselect(
  store: SessionStoreLike,
  items: SessionListItem[],
  selectSessionFn: ((id: string) => void) | undefined,
): void {
  // §P2-B：清掉 dev- 前缀的 lastActive（重启后 lastActive 是 '__dev_local__' 之类 dev sid，
  //   后端没这行；autoselect 一条真实 session 比卡在 dev 上强）
  const lastRaw = getLastActiveSessionId();
  const last = lastRaw && !lastRaw.startsWith('dev-') && lastRaw !== DEV_LOCAL_SID ? lastRaw : null;
  if (last && items.some((i) => i.id === last)) {
    store?.dispatch({ type: 'setActive', sessionId: last as SessionId });
    selectSessionFn?.(last);
    return;
  }
  if (!last && items.length > 0) {
    const sorted = [...items].sort((a, b) =>
      String(b.updatedAt).localeCompare(String(a.updatedAt)),
    );
    const top = sorted[0];
    if (top) {
      store?.dispatch({ type: 'setActive', sessionId: top.id });
      setLastActiveSessionId(top.id);
      selectSessionFn?.(top.id);
    }
  }
}

/** docs/PLAN-multi-session-parallel P11：分页 catch-up。
 *   循环拉历史事件直到 lastSeq == fromSeq（无新事件）或事件数 < limit。
 *   每页 limit=PAGE_LIMIT（IPC 上限 5000，留余量用 200）。同 session 并发安全：
 *   每次拉到的 lastSeq 立刻 store.setLastSeq，下次循环用新的 fromSeq。
 *   §0.1 hard rule 10：单次 IPC 失败不抛错，循环退出（让用户看到现有渲染）；
 *   下次 onSelectSession 触发会从最新 lastSeq 重试。
 */
const PAGE_LIMIT = 200;
const MAX_PAGES = 50; // 50 页 × 200 = 10000 条硬上限，避免无限循环（守护真实 bug）

/**
 * §fix-catchup-dedupe — catch-up 增量合并 user/system 消息（幂等）。
 *
 *  问题：发送时 renderer 已乐观插入一条 user 消息（id=`user-<random>`），主进程
 *  把同一条消息落库后，点击会话触发的增量 catch-up 会再回放一份持久化版本
 *  （id=`user-hist-<seq>-<sid>`）。若直接 `[...existing, ...incoming]` 就会显示两遍。
 *
 *  规则：
 *   - 先按 id 去重（同一条事件被重复拉取 / 重放）；
 *   - user 消息：若存在「同文本 + 非历史 id」的乐观消息，则用持久化消息**原位替换**
 *     （保证位置不变、不会产生第二条）；
 *   - user_choice 消息：若存在「同 runId 的非历史 id」实时卡片，同样原位替换 ——
 *     兜底新旧版本 id 不一致 / 老数据里 id 派生规则不同的情况，避免「我选了 X」出现两张；
 *   - 其余消息（system / 真正的重复发送）照常追加 —— 用户真的连续发了两条相同
 *     文本时，两条乐观消息会分别被两条持久化消息替换，不会被误合并。
 */
export function mergeHistoryUserMessages(
  existing: readonly StoreMessage[],
  incoming: readonly StoreMessage[],
): StoreMessage[] {
  const out = [...existing];
  const seenIds = new Set(out.map((m) => m.id));
  // 同一次合并里，一条乐观消息只允许被一条历史消息替换（防止文本相同的多条被吸成一条）
  const claimedOptimisticIds = new Set<string>();
  const isHistId = (m: StoreMessage): boolean => m.id.includes('-hist-');
  for (const msg of incoming) {
    if (seenIds.has(msg.id)) continue;
    let replaced = false;
    if (msg.role === 'user') {
      const idx = out.findIndex(
        (m) =>
          m.role === 'user' &&
          !isHistId(m) &&
          m.text === msg.text &&
          !claimedOptimisticIds.has(m.id),
      );
      if (idx >= 0) {
        const optimistic = out[idx] as StoreMessage;
        claimedOptimisticIds.add(optimistic.id);
        out[idx] = msg;
        replaced = true;
      }
    } else if (msg.role === 'user_choice') {
      const incomingRunId = msg.meta?.userChoice?.runId;
      const idx = out.findIndex(
        (m) =>
          m.role === 'user_choice' &&
          !isHistId(m) &&
          !claimedOptimisticIds.has(m.id) &&
          (incomingRunId !== undefined && incomingRunId.length > 0
            ? m.meta?.userChoice?.runId === incomingRunId
            : m.text === msg.text),
      );
      if (idx >= 0) {
        const optimistic = out[idx] as StoreMessage;
        claimedOptimisticIds.add(optimistic.id);
        out[idx] = msg;
        replaced = true;
      }
    }
    if (!replaced) out.push(msg);
    seenIds.add(msg.id);
  }
  return out;
}

async function loadAndSeedSession(
  store: SessionStoreLike,
  api: ShanhaiApi,
  sessionId: SessionId,
  fromSeq: number,
): Promise<number> {
  let cursor = fromSeq;
  let lastSeenSeq = fromSeq;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const r = await loadOnePage(store, api, sessionId, cursor);
    if (r === null) break; // IPC 失败（§0.1 hard rule 10：吞错退出）
    if (r.newLastSeq <= cursor) break; // 无新事件
    cursor = r.newLastSeq;
    lastSeenSeq = r.newLastSeq;
    if (r.eventsFetched < PAGE_LIMIT) break; // 已拉完
  }
  return lastSeenSeq;
}

/**
 * P2-9 — 拉取会话的 todo 快照并投影进 store。
 *   复用 `todo.updated` 的 reducer 分支（与实时事件同一条投影路径，避免两套状态）。
 */
async function loadSessionTodos(
  store: SessionStoreLike | null | undefined,
  api: ShanhaiApi,
  sessionId: SessionId,
): Promise<void> {
  if (!store) return;
  const res = await api.invoke('shanhai.session.todos', { sessionId }, cryptoRandomId());
  if (!res.ok || !res.result) return;
  const r = res.result as { items?: TodoListItem[]; progress?: TodoProgress };
  const items = r.items ?? [];
  // 空结果不覆盖已有快照：历史回放（todo.updated 已落库）与实时事件都可能是更新的真值，
  //   只有「本地还没有任何快照」时才用空数组占位（避免 Undefined 分支）。
  if (items.length === 0 && (store.getState().todosBySession[sessionId]?.length ?? 0) > 0) return;
  store.dispatch({
    type: 'event',
    sessionId,
    event: {
      kind: 'todo.updated',
      sessionId,
      items,
      progress: r.progress ?? { pending: 0, in_progress: 0, completed: 0, cancelled: 0 },
      at: new Date().toISOString() as IsoTimestamp,
    },
  });
}

/** docs/PLAN-multi-session-parallel P3 — 增量 catch-up 拉取（单页）。
 *   fromSeq=0 时全量；>0 时只拉 seq> fromSeq 的事件。
 *   返回 lastSeq 用于 store.setLastSeq。
 */
async function loadOnePage(
  store: SessionStoreLike,
  api: ShanhaiApi,
  sessionId: SessionId,
  fromSeq: number,
): Promise<{ newLastSeq: number; eventsFetched: number } | null> {
  const res = await api.invoke(
    'shanhai.session.history.load',
    // §Run-process：默认 summary 模式 —— 主进程裁掉思维链 / 工具输出明细，
    //   只回正文 + 「思考 N 字」等摘要；明细等用户点开折叠块时按 runId 懒加载。
    { sessionId, fromSeq, limit: PAGE_LIMIT, mode: 'summary' },
    cryptoRandomId(),
  );
  if (!res.ok || !res.result) return null;
  const r = res.result as {
    sessionId: string;
    events: Array<{
      seq: number;
      type: string;
      payload: unknown;
      runId: string | null;
      at: string;
    }>;
    lastSeq: number;
    meta: { title: string; createdAt: string; updatedAt: string } | null;
    /** §Run-process：每个 run 的思考字数（跨页由调用方求和） */
    runSummaries?: Array<{ runId: string; reasoningChars: number }>;
  };
  const sid = sessionId;
  // §P2-D-fix：历史回放分两路写 store：
  //   - user / system 消息 → messagesBySession（UserMessageBubble 渲染）
  //   - assistant run 链路（run.started / message.appended{role:assistant} /
  //     tool.call.* / run.completed）→ 投影成 AgentEvent 后 dispatch
  //     `{type:'event'}`，让 reduceEvent 重建 runsBySession（RunBubble 渲染，
  //     自动套 splitThinkTags / Markdown / 折叠工具链）。
  //   之前把 assistant 文本直接塞 messagesBySession 会丢格式（裸 <think>
  //   文本），现在统一走实时对话同一套 reducer，渲染与对话一致。
  const userMessages: StoreMessage[] = [];
  // §fix-catchup-dedupe：回放事件同时携带 EventStore.seq —— 交给 reducer 的 seq 守卫
  //   去重（边界事件 / 已实时接收过的事件不会被二次应用）。
  const agentEvents: Array<{ event: AgentEvent; seq: number }> = [];
  let fallbackRunId: RunId | null = null;
  for (const ev of r.events) {
    if (ev.type === 'message.appended') {
      const role = extractMessageRole(ev);
      if (role === 'user' || role === 'system') {
        const text = extractMessageText(ev);
        // §M4-18-a：图片附件可能让 text 为空（只发图）；只要 parts 里有图片就要回显。
        const attachments = extractMessageAttachments(ev);
        if (text.length > 0 || attachments !== undefined) {
          // P2 steer：message.appended 的 runId 非空 = 运行中插话；
          //   渲染时据此排到该 run 气泡之前（紧跟触发该 run 的输入）。
          const p = ev.payload as { runId?: string | null } | null;
          const steerRunId =
            typeof p?.runId === 'string' && p.runId.length > 0 ? (p.runId as RunId) : undefined;
          const msg: StoreMessage = {
            id: `${role}-hist-${ev.seq}-${sid}`,
            role,
            text,
            timestamp: ev.at,
          };
          if (steerRunId !== undefined) msg.steerRunId = steerRunId;
          if (attachments !== undefined) msg.attachments = attachments;
          userMessages.push(msg);
        }
      } else if (role === 'user_choice') {
        // §human-input §cross-restart-recovery：user_choice message 不进 runsBySession
        //   （不是 LLM 看到的 role），而是塞进 messagesBySession 走 StoreMessage 路径，
        //   meta.userChoice 装结构化问答数据 —— ChatMessage 渲染时识别 role === 'user_choice'
        //   并用 UserChoiceBubble 渲染。
        //
        // §dedupe-fix：id 用 payload 里的 message.id（与 live 事件 user.choice.recorded
        //   共享同一个 id）—— 实时卡片 + catch-up 回放落到同一条 StoreMessage 上，
        //   不再出现「我选了 X」两张。缺 message.id 时才退回 seq 派生 id。
        const text = extractMessageText(ev);
        const ucMeta = extractUserChoiceMeta(ev);
        const ucMessageId = extractMessageId(ev);
        if (ucMeta) {
          userMessages.push({
            id:
              ucMessageId !== null
                ? `user_choice-${ucMessageId}`
                : `user_choice-hist-${ev.seq}-${sid}`,
            role: 'user_choice',
            text,
            timestamp: ev.at,
            meta: { userChoice: ucMeta },
          });
        }
      } else if (role === 'assistant') {
        // 旧会话没有 run 流（assistant message.appended 落在 ealier §P2-D 之前的代码），
        //   没有对应 runId 的，给一个稳定合成 runId 让 reducer 接受它。
        //   runId 用「r-hist-{ev.seq}」保持唯一、可重放稳定。
        const proj = projectAssistantMessageEvent(ev, fallbackRunId);
        if (proj) {
          agentEvents.push({ event: proj.event, seq: ev.seq });
          if (proj.runId && fallbackRunId === null) {
            fallbackRunId = proj.runId;
          }
        }
      }
      continue;
    }
    // 非 message 事件：尝试投影成等价 AgentEvent
    const proj = projectSessionEventToAgentEvent(ev, sid);
    if (proj) agentEvents.push({ event: proj, seq: ev.seq });
  }
  // 顺便把 meta.title 写回 store.sessions 里对应 sid（如果 title 是空）
  if (r.meta && store) {
    const cur = store.getState();
    const target = cur.sessions.find((s) => s.id === sid);
    if (
      target &&
      (!target.title || target.title === '' || target.title === '新会话') &&
      r.meta.title
    ) {
      store.dispatch({
        type: 'setSessions',
        sessions: cur.sessions.map((s) =>
          s.id === sid ? { ...s, title: r.meta?.title ?? s.title } : s,
        ),
      });
    }
  }
  if (!store) return null;
  // ① 投影 runs（assistant + run/tool/...) — 一条 dispatch 把所有 event 串进 reduceEvent
  if (agentEvents.length > 0) {
    // 确保 history 模式下不显 busy（避免 UI 转圈）
    const cur0 = store.getState();
    if (cur0.busy) {
      store.dispatch({ type: 'setActive', sessionId: sid });
    }
    for (const e of agentEvents) {
      store.dispatch({ type: 'event', sessionId: sid, event: e.event, seq: e.seq });
    }
    // §Run-process：历史以 summary 模式加载 → 思维链正文被主进程裁掉。
    //   把「思维链正文缺失」的 run 标记为明细未加载，
    //   否则折叠块会以为明细已在内存里 → 点开时不触发懒加载（一片空白）。
    //   必须在事件投影**之后**（run record 先建好，标记才落得到）。
    store.dispatch({ type: 'runProcess/markUnloaded', sessionId: sid });
    // 历史回放完成：清掉 busy（reduceEvent.run.completed 会清，但保险起见显式兜底）
    const cur1 = store.getState();
    if (cur1.busy) {
      // 触发一次 run.completed 让 busy 落 false（reducer 在 runId 不匹配时 no-op，safe）
      store.dispatch({
        type: 'event',
        sessionId: sid,
        event: {
          kind: 'run.completed',
          runId: '__zh_history_seal__' as RunId,
          status: 'completed' as never,
          usage: EMPTY_RUN_USAGE,
        },
      });
    }
  }
  // ② 投影 messages（user / system）
  if (userMessages.length > 0) {
    const cur = store.getState();
    const existing = cur.messagesBySession[sid] ?? [];
    // docs/PLAN-multi-session-parallel P3：fromSeq=0 → 全量重放（无 existing 时安全覆盖）；
    //   fromSeq>0 → 增量追加到现有 messagesBySession 尾部。
    // §fix-catchup-dedupe：增量不能裸追加 —— 发送时已乐观插入一条 user 消息（id=user-xxx），
    //   回放拿到的是同一条消息的持久化版本（id=user-hist-xxx）；裸追加会让第二条消息显示两遍。
    const next = fromSeq === 0 ? userMessages : mergeHistoryUserMessages(existing, userMessages);
    store.dispatch({
      type: 'seed',
      messagesBySession: {
        ...cur.messagesBySession,
        [sid]: next,
      },
    });
  }
  // docs/PLAN-multi-session-parallel P3 + P11：catch-up 完成后把 lastSeq 写进 store，
  //   下次切回该 sid 时 fromSeq=lastSeq 拿增量。reducer 的 setLastSeq 已做 max 守卫。
  if (r.lastSeq > 0) {
    store.dispatch({ type: 'setLastSeq', sessionId: sid, lastSeq: r.lastSeq });
  }
  // ③ §Run-process：回填「思考 N 字」摘要。
  //   必须在事件投影**之后**（run record 先建好，摘要才能挂上去）；
  //   全量重放（fromSeq=0）前先清零累加器，避免字数重复累加。
  if (fromSeq === 0) {
    store.dispatch({ type: 'runProcess/resetSummary', sessionId: sid });
  }
  for (const s of r.runSummaries ?? []) {
    if (s.reasoningChars <= 0) continue;
    store.dispatch({
      type: 'runProcess/summary',
      sessionId: sid,
      runId: s.runId as RunId,
      reasoningChars: s.reasoningChars,
    });
  }
  return { newLastSeq: r.lastSeq, eventsFetched: r.events.length };
}

interface HistoryEventLite {
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  at: string;
}

function extractMessageText(ev: HistoryEventLite): string {
  if (ev.type !== 'message.appended') return '';
  const p = ev.payload as {
    message?: { parts?: Array<{ text?: string }> };
  } | null;
  return (p?.message?.parts ?? [])
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('');
}

/** §dedupe-fix：从历史 message.appended 抽取 message.id —— user_choice 的稳定去重键
 *   （与 live 事件 user.choice.recorded 的 message.id 是同一个值）。 */
function extractMessageId(ev: HistoryEventLite): string | null {
  if (ev.type !== 'message.appended') return null;
  const p = ev.payload as { message?: { id?: unknown } } | null;
  const id = p?.message?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** §M4-18-a：从历史 message.parts 还原图片 + 附件胶囊（正文不进消息文本）。 */
function extractMessageAttachments(ev: HistoryEventLite): StoreMessageAttachment[] | undefined {
  if (ev.type !== 'message.appended') return undefined;
  const p = ev.payload as {
    message?: {
      parts?: Array<{
        type?: string;
        mimeType?: string;
        data?: string;
        name?: string;
        kind?: string;
        bytes?: number;
        status?: string;
      }>;
    };
  } | null;
  const parts = p?.message?.parts ?? [];
  const out: StoreMessageAttachment[] = [];
  for (const part of parts) {
    if (part.type === 'image') {
      if (typeof part.mimeType !== 'string' || typeof part.data !== 'string') continue;
      out.push({
        kind: 'image',
        name:
          typeof part.name === 'string' && part.name.length > 0
            ? part.name
            : `图片 ${out.length + 1}`,
        mimeType: part.mimeType,
        dataUrl: `data:${part.mimeType};base64,${part.data}`,
        size: Math.floor((part.data.length * 3) / 4),
      });
      continue;
    }
    if (part.type !== 'attachment_ref') continue;
    if (typeof part.name !== 'string') continue;
    const kind = part.kind === 'text' ? 'text' : 'file';
    const status =
      part.status === 'needs_decision' || part.status === 'unsupported' || part.status === 'failed'
        ? part.status
        : 'ready';
    out.push({
      kind,
      name: part.name,
      mimeType: typeof part.mimeType === 'string' ? part.mimeType : 'application/octet-stream',
      size: typeof part.bytes === 'number' ? part.bytes : 0,
      status,
    });
  }
  return out.length > 0 ? out : undefined;
}

function extractMessageRole(
  ev: HistoryEventLite,
): 'user' | 'system' | 'assistant' | 'user_choice' | null {
  if (ev.type !== 'message.appended') return null;
  const p = ev.payload as {
    message?: { role?: string };
  } | null;
  const role = p?.message?.role;
  if (
    role === 'user' ||
    role === 'system' ||
    role === 'assistant' ||
    // §human-input §cross-restart-recovery：识别 appendUserChoice 写的 meta 标记
    role === 'user_choice'
  ) {
    return role;
  }
  return null;
}

// §human-input §cross-restart-recovery：从 message.appended 事件抽 user_choice
//   结构化问答数据。返回 null 时按非 user_choice 处理（user/system 走原逻辑）。
function extractUserChoiceMeta(ev: HistoryEventLite): {
  questions: Array<{
    question: string;
    header: string;
    multiSelect: boolean;
    options: Array<{ label: string; description: string }>;
  }>;
  answers: Array<{
    questionIndex: number;
    header: string;
    question: string;
    selectedLabels: string[];
  }>;
  runId: string;
} | null {
  if (ev.type !== 'message.appended') return null;
  const p = ev.payload as {
    message?: {
      role?: string;
      meta?: { userChoice?: unknown };
    };
  } | null;
  const uc = p?.message?.meta?.userChoice;
  if (!uc || typeof uc !== 'object') return null;
  const obj = uc as Record<string, unknown>;
  const questions = Array.isArray(obj['questions'])
    ? (obj['questions'] as Array<{
        question: string;
        header: string;
        multiSelect: boolean;
        options: Array<{ label: string; description: string }>;
      }>)
    : [];
  const answers = Array.isArray(obj['answers'])
    ? (obj['answers'] as Array<{
        questionIndex: number;
        header: string;
        question: string;
        selectedLabels: string[];
      }>)
    : [];
  const runId = typeof obj['runId'] === 'string' ? (obj['runId'] as string) : '';
  return { questions, answers, runId };
}

// §P2-D-fix：把 assistant 的 message.appended（带 runId）投影成 message.completed AgentEvent。
//   没 runId 时用合成的 'r-hist-{seq}' 作为兜底 runId，让 reducer 能放进 runsBySession。
function projectAssistantMessageEvent(
  ev: HistoryEventLite,
  _fallbackRunId: RunId | null,
): { event: AgentEvent; runId: RunId } | null {
  if (ev.type !== 'message.appended') return null;
  const p = ev.payload as {
    message?: {
      id?: string;
      role?: string;
      parts?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
      tokens?: number;
      createdAt?: string;
    };
    runId?: string | null;
  } | null;
  const msg = p?.message;
  if (!msg) return null;
  const runId = (p?.runId ?? ev.runId) as string | null | undefined;
  const rid: RunId = runId ? asRunId(runId) : asRunId(`r-hist-${ev.seq}`);
  const mid = (msg.id ?? `m-hist-${ev.seq}`) as ReturnType<typeof asMessageId>;
  const parts = Array.isArray(msg.parts) ? msg.parts : [];
  const text = parts
    .filter((pt) => pt.type === 'text' && typeof pt.text === 'string')
    .map((pt) => pt.text ?? '')
    .join('');
  const event: AgentEvent = {
    kind: 'message.completed',
    runId: rid,
    message: {
      id: mid,
      role: 'assistant',
      parts: parts.map((pt) => {
        if (pt.type === 'text') return { type: 'text', text: pt.text ?? '' };
        if (pt.type === 'reasoning') return { type: 'reasoning', text: pt.text ?? '' };
        if (pt.type === 'tool_use')
          return {
            type: 'tool_use',
            id: asToolCallId(pt.id ?? ''),
            name: pt.name ?? '',
            input: pt.input,
          };
        if (pt.type === 'tool_result') {
          return {
            type: 'tool_result',
            toolCallId: asToolCallId((pt as { toolCallId?: string }).toolCallId ?? ''),
            content: {
              kind: 'inline',
              text:
                typeof (pt as { text?: string }).text === 'string'
                  ? ((pt as { text?: string }).text ?? '')
                  : '',
            },
            isError: Boolean((pt as { isError?: boolean }).isError),
          };
        }
        return { type: 'text', text: '' };
      }),
      tokens: (msg.tokens ?? Math.ceil(text.length / 3.6)) as never,
      createdAt: (msg.createdAt ?? ev.at) as IsoTimestamp,
      compactionLevel: 0 as never,
      meta: {},
    },
    // §P2-D-fix：把历史 ev.at 透传出去，reducer 据此设置 RunRecord.startedAt
    at: ev.at as IsoTimestamp,
  };
  // 兜底用 text 单 delta 也喂一条，让 reduceEvent 把 text 字段填进去（message.completed 已经会覆盖 text，
  //   但若 message.completed 的 parts 全是空，仍会走 cur.text 兜底，所以 OK）。
  return { event, runId: rid };
}

/**
 * §Run-process-simplify — 把持久化的 run 状态字符串归一化为完整的 RunStatus。
 *
 *   背景（修法 B）：旧实现把状态三值收敛成
 *     completed | failed | interrupted
 *   → `awaiting_user`（等用户回答，**不是失败**）与 `budget_exceeded`
 *     都被降级成 `interrupted` → 而 `interrupted` 在 FAILURE_STATUSES 里
 *     → 历史回放的折叠块全部被判为「失败」→ 自动展开 → 每个都触发懒加载 IPC。
 *
 *   现在保留完整枚举（RunStatus 有 6 个值），未知值才收敛为 'interrupted'。
 */
function normalizeRunStatus(raw: string | undefined): RunStatus {
  switch (raw) {
    case 'completed':
    case 'failed':
    case 'interrupted':
    case 'budget_exceeded':
    case 'awaiting_user':
    case 'timeout':
      return raw;
    default:
      // 'aborted' / 未知值 → 'interrupted'（最贴近语义）
      return 'interrupted';
  }
}

/**
 * §Run-process-simplify — 把单个 run 的**原始持久化事件**投影成 AgentEvent。
 *
 *   与 projectSessionEventToAgentEvent 同源，但只处理「运行过程」需要的几类事件，
 *   且**保留完整的工具结果形态**（inline / externalized / view / image）——
 *   历史回放路径不需要 view（折叠块只渲染文本），但懒加载明细要。
 *
 *   注意：message.appended(assistant) 走 projectAssistantMessageEvent，
 *   它会把 reasoning part 一起带过去 —— 思维链全文就在那里面。
 */
function projectRunProcessEvent(ev: HistoryEventLite, runId: RunId): AgentEvent | null {
  if (ev.type === 'message.appended') {
    const proj = projectAssistantMessageEvent(ev, runId);
    // projectAssistantMessageEvent 会用 payload.runId ?? ev.runId，
    // 而这里已知 runId（按 run 拉取）→ 强制对齐到目标 run。
    if (!proj) return null;
    // 显式收窄到 message.completed（projectAssistantMessageEvent 只产这一种），
    // 直接 spread AgentEvent 联合类型会被 TS 摊成更宽的形状而报错。
    const msgEv = proj.event as Extract<AgentEvent, { kind: 'message.completed' }>;
    return { ...msgEv, runId };
  }
  if (ev.type === 'run.started') {
    return { kind: 'run.started', runId, at: ev.at as IsoTimestamp };
  }
  if (ev.type === 'run.completed' || ev.type === 'run.interrupted') {
    const p = ev.payload as { runId?: string; status?: string } | null;
    return {
      kind: 'run.completed',
      runId,
      status: normalizeRunStatus(p?.status),
      usage: EMPTY_RUN_USAGE,
      at: ev.at as IsoTimestamp,
    };
  }
  if (ev.type === 'tool.call.requested') {
    const p = ev.payload as {
      toolCallId?: string;
      name?: string;
      input?: unknown;
      tier?: string;
    } | null;
    if (!p?.toolCallId) return null;
    return {
      kind: 'tool.call.started',
      runId,
      toolCallId: asToolCallId(p.toolCallId),
      name: p.name ?? '',
      args: p.input,
      tier: p.tier ?? 'normal',
      at: ev.at as IsoTimestamp,
    };
  }
  if (ev.type === 'tool.call.completed') {
    const p = ev.payload as {
      toolCallId?: string;
      result?: {
        kind?: string;
        text?: string;
        preview?: string;
        envelope?: unknown;
        images?: unknown;
      };
      isError?: boolean;
      durationMs?: number;
    } | null;
    if (!p?.toolCallId) return null;
    const r = p.result;
    const kind = r?.kind ?? 'inline';
    const result: Extract<AgentEvent, { kind: 'tool.call.completed' }>['result'] =
      kind === 'view'
        ? { kind: 'view', text: r?.text ?? '', envelope: (r?.envelope ?? {}) as ViewEnvelope }
        : kind === 'externalized'
          ? {
              kind: 'externalized',
              artifactId: '',
              summary: '',
              preview: r?.preview ?? '',
              totalBytes: 0,
            }
          : kind === 'image'
            ? {
                kind: 'image',
                text: r?.text ?? '',
                images: Array.isArray(r?.images) ? (r.images as never) : [],
              }
            : { kind: 'inline', text: r?.text ?? '' };
    return {
      kind: 'tool.call.completed',
      runId,
      toolCallId: asToolCallId(p.toolCallId),
      result,
      isError: p.isError === true,
      durationMs: typeof p.durationMs === 'number' ? p.durationMs : 0,
      at: ev.at as IsoTimestamp,
    };
  }
  return null;
}

// §P2-D-fix：把非 message 的 SessionEvent 投影成等价 AgentEvent。
//   - run.started / run.completed / run.interrupted → 透传（注意：run.completed 需要 at）
//   - tool.call.requested → tool.call.started
//   - tool.call.completed → 透传
//   - 其它事件 no-op（reducer 收到也不认，没关系）
function projectSessionEventToAgentEvent(
  ev: HistoryEventLite,
  sessionId: SessionId,
): AgentEvent | null {
  // P2-9：todo 快照回放（每次 todo_write 落库一条，后者覆盖前者）
  if (ev.type === 'todo.updated') {
    const p = ev.payload as { items?: unknown; progress?: unknown } | null;
    const items = Array.isArray(p?.items) ? (p.items as TodoListItem[]) : [];
    const progress =
      p?.progress && typeof p.progress === 'object'
        ? (p.progress as TodoProgress)
        : { pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
    return {
      kind: 'todo.updated',
      sessionId,
      items,
      progress,
      at: ev.at as IsoTimestamp,
    };
  }
  if (ev.type === 'run.started') {
    const p = ev.payload as { runId?: string; at?: string } | null;
    const rid = (p?.runId ?? ev.runId) as string | null | undefined;
    if (!rid) return null;
    return {
      kind: 'run.started',
      runId: asRunId(rid),
      at: (p?.at ?? ev.at) as IsoTimestamp,
    };
  }
  if (ev.type === 'run.completed' || ev.type === 'run.interrupted') {
    const p = ev.payload as { runId?: string; status?: string; at?: string } | null;
    const rid = (p?.runId ?? ev.runId) as string | null | undefined;
    if (!rid) return null;
    return {
      kind: 'run.completed',
      runId: asRunId(rid),
      status: normalizeRunStatus(p?.status),
      usage: EMPTY_RUN_USAGE,
      // §P2-D-fix：把历史 ev.at 透传出去，reducer 据此设置 RunRecord.finishedAt
      at: (p?.at ?? ev.at) as IsoTimestamp,
    };
  }
  if (ev.type === 'tool.call.requested') {
    const p = ev.payload as {
      toolCallId?: string;
      runId?: string;
      name?: string;
      input?: unknown;
      tier?: string;
    } | null;
    if (!p?.toolCallId || !p.runId) return null;
    return {
      kind: 'tool.call.started',
      runId: asRunId(p.runId),
      toolCallId: asToolCallId(p.toolCallId),
      name: p.name ?? '',
      args: p.input,
      tier: p.tier ?? 'normal',
      // §P2-D-fix：把历史 ev.at 透传出去，reducer 据此设置 tool.startedAt
      at: ev.at as IsoTimestamp,
    };
  }
  if (ev.type === 'tool.call.completed') {
    const p = ev.payload as {
      toolCallId?: string;
      runId?: string | null;
      result?: { kind?: string; text?: string; preview?: string };
      isError?: boolean;
      durationMs?: number;
    } | null;
    if (!p?.toolCallId) return null;
    // 缺 runId 的 tool.call.completed 跳过（reducer 没法定位 run）
    if (!p.runId) return null;
    const resultKind = p.result?.kind === 'externalized' ? 'externalized' : 'inline';
    const event: AgentEvent = {
      kind: 'tool.call.completed',
      runId: asRunId(p.runId),
      toolCallId: asToolCallId(p.toolCallId),
      isError: p.isError === true,
      durationMs: typeof p.durationMs === 'number' ? p.durationMs : 0,
      result:
        resultKind === 'inline'
          ? { kind: 'inline', text: p.result?.text ?? '' }
          : {
              kind: 'externalized',
              artifactId: '',
              summary: '',
              preview: p.result?.preview ?? '',
              totalBytes: 0,
            },
      // §P2-D-fix：把历史 ev.at 透传出去
      at: ev.at as IsoTimestamp,
    };
    return event;
  }
  return null;
}
