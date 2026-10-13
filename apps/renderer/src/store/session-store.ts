/**
 * §C.2 — Session store + reducer
 *
 *  设计动机：
 *    - 阶段 A 把 AppProps 做成 seed-only；A.5 抽出 8 个 useXxx hook 但仍读 AppProps。
 *    - 阶段 C 目标：把「runtime 事件流」通过 IPC 推到 renderer，喂给 store；
 *      store → React → useXxx hook 派生。
 *    - 本 PR 聚焦"session / messages / tools / busy"这一核心域（IPC 推送
 *      频度最高）；其它域（task / permission / history / skills / mcp /
 *      dashboard / trace）保留 AppProps 形态，待 C 后续 PR 按需扩展。
 *
 *  范式：vanilla observer（无依赖）—— 不引入 zustand / jotai。
 *    - createStore(reducer, initial) → { getState, setState, subscribe }
 *    - reducer(state, action) → nextState（纯函数；可单测）
 *    - subscribe(listener) → () => void  （unsub）
 *    - React 端用 useSyncExternalStore 订阅 → 与 React 18 并发模式兼容
 *
 *  事件流：shanhai.event envelope → reducer 按 event.kind 分发到子 reducer
 *    - text.delta / reasoning.delta → 累积到对应 sessionId + messageId 的 streaming 消息
 *    - tool.call.completed → 追加到对应 session 的 tools 列表
 *    - tool.call.progress → 更新 toolCard.status / partialOutput
 *    - budget.update → 更新全局 budget
 *    - 其余 state-change 事件（session.open / .close / .interrupt 等）→ 同步 activeSessionId
 */
import type { AgentEvent, SessionId } from '@shanhai/contracts';

/** §C.2：消息条目（与 AppProps.messages 对齐） */
export interface StoreMessage {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  timestamp: string;
  /** §13.3 文本流式：true 时表示尚未 flush（renderer 端可做省略号动画） */
  streaming?: boolean;
}

/** §C.2：tool 卡（与 AppProps.tools 对齐） */
export interface StoreTool {
  name: string;
  argsSummary: string;
  status:
    | 'pending'
    | 'awaiting_permission'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'denied'
    | 'aborted'
    | 'externalized';
  durationMs?: number;
  resultPreview?: string;
  isError: boolean;
}

/** §C.2：dashboard 域（覆盖 AppProps.dashboard） */
export interface StoreDashboard {
  contextUsageRatio: number;
  cachedRatio: number;
  promptCost: number;
  completionCost: number;
  cachedCost: number;
  totalCost: number;
}

/** §C.2：SessionStore 全量 state */
export interface SessionState {
  /** sessionId → 消息流（key 全局；不同 session 各自分组） */
  messagesBySession: Record<SessionId, StoreMessage[]>;
  /** sessionId → tool 卡列表（按时间追加） */
  toolsBySession: Record<SessionId, StoreTool[]>;
  /** 当前激活 sessionId；runtime 通过 session.open 事件可改 */
  activeSessionId: SessionId | null;
  /** 是否正在跑（runtime 派发 task 后置 true，结束时置 false） */
  busy: boolean;
  /** 费用 / 上下文仪表盘 */
  dashboard: StoreDashboard;
  /** 最近一次 budget 推送的时间戳（用于节流去重） */
  lastBudgetAt: number;
  /** 最近一次 dispatch 触发的 action 名（debug / 单测用） */
  lastAction: string | null;
}

/** §C.2：action 形状（reducer 输入） */
export type SessionAction =
  | { type: 'event'; sessionId: SessionId; event: AgentEvent }
  | { type: 'setActive'; sessionId: SessionId | null }
  | { type: 'reset' }
  | { type: 'seed'; messagesBySession: Record<SessionId, StoreMessage[]> };

export const initialSessionState: SessionState = {
  messagesBySession: {},
  toolsBySession: {},
  activeSessionId: null,
  busy: false,
  dashboard: {
    contextUsageRatio: 0,
    cachedRatio: 0,
    promptCost: 0,
    completionCost: 0,
    cachedCost: 0,
    totalCost: 0,
  },
  lastBudgetAt: 0,
  lastAction: null,
};

/**
 * §C.2：纯 reducer（可单测）。
 *   - 不持有任何外部状态
 *   - 不抛错（event.kind 未知时静默 return state）
 *   - lastAction 字段保留最近一次 dispatch 的 type 用于单测断言
 */
export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'reset':
      return { ...initialSessionState, lastAction: 'reset' };
    case 'seed':
      return { ...state, messagesBySession: action.messagesBySession, lastAction: 'seed' };
    case 'setActive':
      return { ...state, activeSessionId: action.sessionId, lastAction: 'setActive' };
    case 'event':
      return reduceEvent(state, action.sessionId, action.event);
  }
}

function reduceEvent(state: SessionState, sessionId: SessionId, ev: AgentEvent): SessionState {
  switch (ev.kind) {
    case 'text.delta': {
      // §13.3：按 messageId 累积；同 messageId 多次 send 合成一条 streaming 消息
      const list = state.messagesBySession[sessionId] ?? [];
      const existing = list.find((m) => m.id === ev.messageId);
      const next: StoreMessage[] = existing
        ? list.map((m) =>
            m.id === ev.messageId
              ? { ...m, text: m.text + ev.text, streaming: true }
              : m
          )
        : [
            ...list,
            {
              id: ev.messageId,
              role: 'assistant',
              text: ev.text,
              timestamp: new Date().toISOString(),
              streaming: true,
            },
          ];
      return {
        ...state,
        messagesBySession: { ...state.messagesBySession, [sessionId]: next },
        lastAction: 'event:text.delta',
      };
    }
    case 'reasoning.delta': {
      // reasoning.delta 无 messageId；按 runId 作为聚合 key（可与 text.delta 区分）
      const list = state.messagesBySession[sessionId] ?? [];
      const key = `reasoning:${ev.runId}`;
      const existing = list.find((m) => m.id === key);
      const next: StoreMessage[] = existing
        ? list.map((m) =>
            m.id === key
              ? { ...m, text: m.text + ev.text, streaming: true, role: 'assistant' as const }
              : m
          )
        : [
            ...list,
            {
              id: key,
              role: 'assistant',
              text: ev.text,
              timestamp: new Date().toISOString(),
              streaming: true,
            },
          ];
      return {
        ...state,
        messagesBySession: { ...state.messagesBySession, [sessionId]: next },
        lastAction: 'event:reasoning.delta',
      };
    }
    case 'message.completed': {
      // flush streaming：用 ev.message.parts 拼出 text 替换累积
      const m = ev.message;
      const text = m.parts
        .filter((p) => p.type === 'text' || p.type === 'reasoning')
        .map((p) => (p.type === 'text' ? p.text : p.type === 'reasoning' ? p.text : ''))
        .join('');
      const list = state.messagesBySession[sessionId] ?? [];
      const existing = list.find((msg) => msg.id === m.id);
      const next: StoreMessage[] = existing
        ? list.map((msg) =>
            msg.id === m.id
              ? { ...msg, text, streaming: false, role: m.role as StoreMessage['role'] }
              : msg
          )
        : [
            ...list,
            {
              id: m.id,
              role: m.role as StoreMessage['role'],
              text,
              timestamp: new Date().toISOString(),
              streaming: false,
            },
          ];
      return {
        ...state,
        messagesBySession: { ...state.messagesBySession, [sessionId]: next },
        lastAction: 'event:message.completed',
      };
    }
    case 'tool.call.started': {
      const list = state.toolsBySession[sessionId] ?? [];
      const next: StoreTool = {
        name: ev.name,
        argsSummary: typeof ev.args === 'string' ? ev.args : JSON.stringify(ev.args ?? {}),
        status: 'running',
        isError: false,
      };
      return {
        ...state,
        toolsBySession: { ...state.toolsBySession, [sessionId]: [...list, next] },
        lastAction: 'event:tool.call.started',
      };
    }
    case 'tool.call.completed': {
      const list = state.toolsBySession[sessionId] ?? [];
      // 优先更新同名 tool（started → completed 转换）
      const existingIdx = list.findIndex((t) => t.name === ev.toolCallId);
      const next: StoreTool = {
        name: ev.toolCallId,
        argsSummary: '',
        status: ev.isError ? 'failed' : 'succeeded',
        durationMs: ev.durationMs,
        resultPreview:
          ev.result.kind === 'inline'
            ? ev.result.text.slice(0, 200)
            : `[externalized: ${ev.result.artifactId}]`,
        isError: ev.isError,
      };
      const nextList =
        existingIdx >= 0
          ? list.map((t, i) => (i === existingIdx ? { ...t, ...next } : t))
          : [...list, next];
      return {
        ...state,
        toolsBySession: { ...state.toolsBySession, [sessionId]: nextList },
        lastAction: 'event:tool.call.completed',
      };
    }
    case 'tool.call.progress': {
      // 简化：partial_output 文本塞 resultPreview（500 字符上限）
      const list = state.toolsBySession[sessionId] ?? [];
      const existingIdx = list.findIndex((t) => t.name === ev.toolCallId);
      const partial =
        ev.event.type === 'partial_output' ? (ev.event.text ?? '').slice(-500) : '';
      const updated: StoreTool = {
        name: ev.toolCallId,
        argsSummary: '',
        status: 'running',
        resultPreview: partial,
        isError: false,
      };
      const nextList =
        existingIdx >= 0
          ? list.map((t, i) => (i === existingIdx ? { ...t, ...updated } : t))
          : [...list, updated];
      return {
        ...state,
        toolsBySession: { ...state.toolsBySession, [sessionId]: nextList },
        lastAction: 'event:tool.call.progress',
      };
    }
    case 'budget.update': {
      // §13.3 节流：1s 内只接受一次 budget.update（避免 reducer 抖动）
      const now = Date.now();
      if (state.lastBudgetAt > 0 && now - state.lastBudgetAt < 1000) {
        return { ...state, lastAction: 'event:budget.update(throttled)' };
      }
      const r = ev.report;
      return {
        ...state,
        dashboard: {
          ...state.dashboard,
          contextUsageRatio: r.usageRatio,
          cachedRatio: r.cacheHitRatio,
        },
        lastBudgetAt: now,
        lastAction: 'event:budget.update',
      };
    }
    case 'cost.cap.exceeded': {
      // 触发了费用熔断 → 标 busy=false 通知 UI 停流；提示信息从 reason 拿
      return {
        ...state,
        busy: false,
        lastAction: `event:cost.cap.exceeded(${ev.reason})`,
      };
    }
    case 'run.started': {
      return { ...state, busy: true, lastAction: 'event:run.started' };
    }
    case 'run.completed': {
      return { ...state, busy: false, lastAction: 'event:run.completed' };
    }
    case 'runtime.recovered': {
      // 崩溃恢复 → 重新订阅 events（不在 store 内部处理；外部 wire）
      return { ...state, lastAction: 'event:runtime.recovered' };
    }
    case 'error': {
      return { ...state, busy: false, lastAction: `event:error(${ev.code})` };
    }
    case 'permission.requested': {
      // permission dialog 由 caller 监听；store 仅记录 lastAction 供 debug
      return { ...state, lastAction: 'event:permission.requested' };
    }
    case 'permission.resolved':
    case 'question.asked':
    case 'context.compacted':
    case 'budget.alert':
    case 'loop.guard':
    case 'checkpoint.created':
    case 'subagent.spawned':
    case 'subagent.started':
    case 'subagent.event':
    case 'subagent.completed':
    case 'memory.updated':
    case 'index.progress':
      // 暂不处理：留给后续卡按需扩展 reducer
      return { ...state, lastAction: `event:${ev.kind}` };
  }
}

// ───── Vanilla observer store ─────

export interface SessionStore {
  getState: () => SessionState;
  dispatch: (action: SessionAction) => void;
  subscribe: (listener: () => void) => () => void;
}

/**
 * §C.2：构造 vanilla store。
 *   - 单 reducer + 初始 state
 *   - subscribe 注册 listener；dispatch 后通知全部 listener
 *   - listener 只在 dispatch 时触发；不会因外部副作用自动通知（避免循环）
 */
export function createSessionStore(
  reducer: (state: SessionState, action: SessionAction) => SessionState = sessionReducer,
  initial: SessionState = initialSessionState,
): SessionStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const next = reducer(state, action);
      if (next === state) return;
      state = next;
      // 复制 listeners 防止 listener 中调 unsubscribe 导致迭代中断
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
