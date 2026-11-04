/**
 * §C-rightpane-session-agg — Session Dashboard store + reducer
 *
 *  设计动机（取代旧的 session-store 内嵌 `dashboard: StoreDashboard` 单例字段）：
 *    - 旧实现：dashboard 字段挂在 sessionStore.state 下，是**跨 session 累加**的全局聚合；
 *      切会话会显示错的"上一会话累计"，重启清零。这是用户反馈的 3 大痛点根因之一。
 *    - 新实现：bySession 隔离的 record map（O(1) 命中）；每次切会话 / 重启后，
 *      并行 IPC 拉 sessionAggregate + sessionCacheHit 两份真值（SQLite 索引覆盖），
 *      hydrate 到对应 sid 的 record。
 *    - 实时对话期间，`run.completed` event 携带的 RunUsage 在这里继续做**增量更新**；
 *      右栏显示"即时"反馈而不必等下一次 IPC。冲突由 SQLite 真值在下次 load() 时覆盖。
 *
 *  范式：domain store + reducer（与 task / mcp / permission / dashboard v2 同型）。
 *
 *  字段设计：
 *    - bySession[sessionId] = { ...fields..., status, error, lastUpdatedAt }
 *    - status: 'idle' | 'loading' | 'ready' | 'error'
 *      - idle: 未拉过
 *      - loading: 正在拉真值（可能是首次或显式 refresh）
 *      - ready: 已拉到 SQLite 真值
 *      - error: 拉取失败（UI 显示 — / 0，errorCode 留 error 流定位）
 *    - 'update' action 提供 delta 形式（O(1) 累加），不触发 IPC
 *    - 'hydrate' action 用 IPC 真值覆盖（可能比 delta 后到达）
 *
 *  同步保证：
 *    - reducer 始终返回新引用（nextState === state 直接跳过，不通知）
 *    - 'hydrate' / 'update' 之间冲突：hydrate 是 source of truth（SQLite），
 *      update 仅在 retry 中间阶段使用，最终状态由 hydrate 决定
 */

import type { IsoTimestamp, SessionId, Usd } from '@shanhai/contracts';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

/**
 * §Cache-diag / P1：单次 LLM 请求的缓存命中明细（与 contracts 的
 *   SessionCacheHitRequestPointView 同形；renderer 不引 contracts 类型避免包体依赖）。
 */
export interface SessionCacheHitRequestPoint {
  /** 会话内第几次 LLM 请求（1-based，稳定序号 —— 用作 React key） */
  seq: number;
  at: string;
  runId: string | null;
  promptTokens: number;
  cachedTokens: number;
  /** 本次请求"理论可进缓存前缀"的 token 数；0 = 未知 */
  cacheableTokens: number;
  /** 缓存覆盖率 = cached / prompt（分母含结构性不可缓存部分） */
  coverageRatio: number | null;
  /** 上一条请求的 prompt token（null = 本会话第 1 条） */
  prevPromptTokens: number | null;
  /** 断链：命中量 < 上一条 prompt 的 20% → 前缀在早期分叉 */
  isChainBreak: boolean;
  /** 是否为该 session 的第 1 次请求（冷启动） */
  isColdStart: boolean;
}

/**
 * §C-rightpane-session-agg：单 session 的运行时聚合视图。
 * 字段重命名（新名字更准确；旧 promptCost/completionCost/cachedCost 全部去掉：
 *   那些字段实际是 token，不是 cost，命名误导已多处吐槽）。
 */
export interface SessionDashboardRecord {
  /** 累计 prompt token（费用口径：跨所有 run 加起来） */
  promptTokens: number;
  /** 累计 completion token */
  completionTokens: number;
  /** 累计 cached token（命中部分） */
  cachedTokens: number;
  /** 累计 cost（USD） */
  totalCostUsd: number;
  /** 累计 cache hit ratio（cached/prompt，0~1）；null = 无数据 */
  cacheHitRatio: number | null;
  /**
   * §Cache-diag / P1：逐次 LLM 请求的缓存命中明细（按时间升序）。
   *   - 用于右栏展示"每轮命中率"，一眼看出断链发生在第几次请求
   *   - 空数组 = 未拉取 / 无记录
   */
  cacheHitRequests: SessionCacheHitRequestPoint[];
  /** prompt token 数（用于 cache hit 比例计算，恒与 promptTokens 同值，预留便于 audit） */
  cacheHitPromptTokens: number;
  /** 最近一次 LLM 调用的 provider/model（用于解析 contextWindow） */
  lastModel: { providerId: string; modelId: string } | null;
  /**
   * §C-rightpane-context-correct：最近一次 LLM 调用的 prompt_tokens（单 run 真值）。
   *   - 用于"上下文占用 = lastPromptTokens / window"
   *   - 与 promptTokens（累计）不同：用户期望的语义是观察临界值逼近
   *   - recordCount=0 时为 null
   */
  lastPromptTokens: number | null;
  /** 用过的总记录条数（SQLite 真值优先；为 0 表示未拉过 / 拉不到） */
  recordCount: number;
  /** 该 session 上下文窗口 token（renderer 解析；null = 未知，用全局默认 120_000） */
  windowTokens: number | null;
  /** 加载状态 */
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** 错误码（status==='error' 时） */
  errorCode: string | null;
  /** 最近一次 hydrate/update 的 ISO 时间 */
  lastUpdatedAt: IsoTimestamp | null;
}

export const EMPTY_SESSION_DASHBOARD: SessionDashboardRecord = {
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  totalCostUsd: 0,
  cacheHitRatio: null,
  cacheHitRequests: [],
  cacheHitPromptTokens: 0,
  lastModel: null,
  // §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度（区分于累计）
  lastPromptTokens: null,
  recordCount: 0,
  windowTokens: null,
  status: 'idle',
  errorCode: null,
  lastUpdatedAt: null,
};

/** §C-rightpane-session-agg：reducer / 测试共同引用一个常量，避免 double-define */
export function emptySessionDashboard(): SessionDashboardRecord {
  return { ...EMPTY_SESSION_DASHBOARD };
}

export interface SessionDashboardState {
  /** sid → record（每次 reset 不会自动清理；展示按需读取） */
  bySession: Record<string, SessionDashboardRecord>;
  /** 最近一次 dispatch action（debug / 单测断言） */
  lastAction: string | null;
}

export const initialSessionDashboardState: SessionDashboardState = {
  bySession: {},
  lastAction: null,
};

/**
 * §C-rightpane-session-agg：run.completed 增量更新入口（deltas）。
 *   - 累计口径字段（promptTokens / completionTokens / cachedTokens / costUsd）取 delta
 *   - lastPromptTokens 是单值覆盖（最新一次 LLM 调用的 prompt 大小，不是累加）
 *   - lastModel 同样是覆盖
 */
export interface SessionDashboardDelta {
  sessionId: SessionId;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  /** costUsd 单位 USD；负数 = refund */
  costUsd?: number;
  /**
   * §C-rightpane-context-correct：本 run 的 prompt_tokens（单值覆盖到 lastPromptTokens）
   *   - 与 promptTokens（累加 delta）不同：lastPromptTokens 是覆盖
   *   - 来源：run.completed 事件携带的 ev.usage.promptTokens
   */
  lastPromptTokens?: number;
  /** 该 run 涉及的 provider/model（仅当有值时更新） */
  providerId?: string;
  modelId?: string;
}

export type SessionDashboardAction =
  | { type: 'load/start'; sessionId: SessionId }
  | {
      type: 'hydrate';
      sessionId: SessionId;
      aggregate: {
        promptTokens: number;
        completionTokens: number;
        cachedTokens: number;
        totalCostUsd: number;
        recordCount: number;
        lastModel: { providerId: string; modelId: string } | null;
        /** §C-rightpane-context-correct：最近一次 LLM 调用的 prompt 长度 */
        lastPromptTokens: number | null;
      };
      cacheHit: {
        promptTokens: number;
        cachedTokens: number;
        hitRatio: number | null;
        recordCount: number;
      } | null;
      /** §Cache-diag / P1：逐次请求的缓存命中明细（可空 = 未拉取） */
      cacheHitRequests?: SessionCacheHitRequestPoint[] | null;
      windowTokens: number | null;
    }
  | {
      type: 'window/set';
      sessionId: SessionId;
      windowTokens: number | null;
    }
  | { type: 'update'; delta: SessionDashboardDelta }
  | { type: 'error'; sessionId: SessionId; code: string }
  | { type: 'reset'; sessionId?: SessionId };

/** 内部：取或初始化 sid 对应的 record（不修改 input state） */
function ensureRecord(
  bySession: Record<string, SessionDashboardRecord>,
  sessionId: SessionId,
): SessionDashboardRecord {
  return bySession[sessionId] ?? { ...EMPTY_SESSION_DASHBOARD };
}

export function sessionDashboardReducer(
  state: SessionDashboardState,
  action: SessionDashboardAction,
): SessionDashboardState {
  switch (action.type) {
    case 'load/start': {
      const cur = ensureRecord(state.bySession, action.sessionId);
      if (cur.status === 'loading' || cur.status === 'ready') {
        return { ...state, lastAction: `load/start(${action.sessionId}, noop)` };
      }
      return {
        ...state,
        bySession: {
          ...state.bySession,
          [action.sessionId]: { ...cur, status: 'loading', errorCode: null },
        },
        lastAction: `load/start(${action.sessionId})`,
      };
    }
    case 'hydrate': {
      const cur = ensureRecord(state.bySession, action.sessionId);
      // 同步 cacheHit 数据；优先用 cacheHit.hitRatio（语义同 sessionCacheHit 服务端计算）。
      const hitPrompt = action.cacheHit?.promptTokens ?? 0;
      const _hitCached = action.cacheHit?.cachedTokens ?? 0;
      // 这里 hitRatio 由服务端算好；如果服务端返 null（recordCount=0）也存 null 表示「无数据」。
      const next: SessionDashboardRecord = {
        ...cur,
        promptTokens: action.aggregate.promptTokens,
        completionTokens: action.aggregate.completionTokens,
        cachedTokens: action.aggregate.cachedTokens,
        totalCostUsd: action.aggregate.totalCostUsd,
        cacheHitPromptTokens: hitPrompt,
        cacheHitRatio: action.cacheHit !== null ? action.cacheHit.hitRatio : cur.cacheHitRatio,
        // §Cache-diag / P1：逐次明细（未拉取时保留旧值，不清空）
        cacheHitRequests: action.cacheHitRequests ?? cur.cacheHitRequests,
        lastModel: action.aggregate.lastModel ?? cur.lastModel,
        // §C-rightpane-context-correct：lastPromptTokens（最近一次而非累计）
        lastPromptTokens: action.aggregate.lastPromptTokens ?? cur.lastPromptTokens,
        recordCount: action.aggregate.recordCount,
        windowTokens: action.windowTokens ?? cur.windowTokens,
        status: 'ready',
        errorCode: null,
        // lastUpdatedAt 用客户端 ISO 而非服务端（与服务端时间戳可能跨时钟）
        lastUpdatedAt: new Date().toISOString() as IsoTimestamp,
      };
      return {
        ...state,
        bySession: { ...state.bySession, [action.sessionId]: next },
        lastAction: `hydrate(${action.sessionId})`,
      };
    }
    case 'window/set': {
      const cur = ensureRecord(state.bySession, action.sessionId);
      if (cur.windowTokens === action.windowTokens) {
        return { ...state, lastAction: `window/set(${action.sessionId}, noop)` };
      }
      return {
        ...state,
        bySession: {
          ...state.bySession,
          [action.sessionId]: { ...cur, windowTokens: action.windowTokens },
        },
        lastAction: `window/set(${action.sessionId})`,
      };
    }
    case 'update': {
      const sid = action.delta.sessionId;
      const cur = ensureRecord(state.bySession, sid);
      // §C-rightpane-cacheHit-realtime：累加完后再算一次命中率（与 hydrate 服务端语义一致：cached/prompt）
      //   - 历史 bug：update 只累加了 promptTokens/cachedTokens，但 cacheHitRatio 没刷；
      //     实时对话中右栏「缓存命中」要等下次 hydrate（= 切左栏）才更新。
      //   - 修复：每次 update 都重新计算，next hydrate 仍以 SQLite 为准做最终覆盖。
      const nextPromptTokens = cur.promptTokens + (action.delta.promptTokens ?? 0);
      const nextCachedTokens = cur.cachedTokens + (action.delta.cachedTokens ?? 0);
      const next: SessionDashboardRecord = {
        ...cur,
        // 实时累加（run.completed 增量来源）；cost 单位 Usd（renderer 用时除 100 万）
        promptTokens: nextPromptTokens,
        completionTokens: cur.completionTokens + (action.delta.completionTokens ?? 0),
        cachedTokens: nextCachedTokens,
        totalCostUsd: cur.totalCostUsd + (action.delta.costUsd ?? 0),
        // 缓存命中跟随累加值实时刷新；promptTokens 尚未累加上时保留旧值
        cacheHitRatio:
          nextPromptTokens > 0 ? nextCachedTokens / nextPromptTokens : cur.cacheHitRatio,
        cacheHitPromptTokens: nextPromptTokens,
        // §C-rightpane-context-correct：lastPromptTokens 是单值覆盖（最近一次）
        //   - run.completed 时用 ev.usage.promptTokens 直接覆盖（不需要累加）
        //   - 也支持未提供：保持上一次 hydrate 后的值
        lastPromptTokens:
          action.delta.lastPromptTokens !== undefined
            ? action.delta.lastPromptTokens
            : cur.lastPromptTokens,
        lastModel:
          action.delta.providerId && action.delta.modelId
            ? { providerId: action.delta.providerId, modelId: action.delta.modelId }
            : cur.lastModel,
        lastUpdatedAt: new Date().toISOString() as IsoTimestamp,
      };
      return {
        ...state,
        bySession: { ...state.bySession, [sid]: next },
        lastAction: `update(${sid})`,
      };
    }
    case 'error': {
      const cur = ensureRecord(state.bySession, action.sessionId);
      // 如果之前 status==='ready'，错误不应回退成全 0；
      //   仅标记 errorCode + status='error'，保留已有数字字段
      return {
        ...state,
        bySession: {
          ...state.bySession,
          [action.sessionId]: { ...cur, status: 'error', errorCode: action.code },
        },
        lastAction: `error(${action.sessionId},${action.code})`,
      };
    }
    case 'reset': {
      if (action.sessionId) {
        const { [action.sessionId]: _, ...rest } = state.bySession;
        return {
          bySession: rest,
          lastAction: `reset(${action.sessionId})`,
        };
      }
      return { bySession: {}, lastAction: 'reset(all)' };
    }
  }
}

export function createSessionDashboardStore(
  reducer: (
    state: SessionDashboardState,
    action: SessionDashboardAction,
  ) => SessionDashboardState = sessionDashboardReducer,
  initial: SessionDashboardState = initialSessionDashboardState,
): DomainStore<SessionDashboardState, SessionDashboardAction> {
  return createDomainStore(reducer, initial);
}

// ─── 类型 brand 跳过：Usd 用 number 表示 ───
//   runtime 端已 cast 成 Usd；此处仅借用 named type 让 IDE 显示更友好，无运行时差别。
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _UsdBrandCarrier = Usd;
