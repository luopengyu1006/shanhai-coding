/**
 * §C+ — store 状态 → AppProps 域数据 投影
 *
 *  设计动机：
 *    - 阶段 A.5 的 useXxx hooks 全部走 selectXxx(p: AppProps) 派生；
 *    - 阶段 C 引入了 store，但 hooks API 表面要保持稳定（避免大改 8 个 hook + 12 个 panel 测）。
 *    - 折中：把 store 状态投影成"session 域" AppProps 字段（sessions / activeSessionId /
 *      busy / messages / messagesBySession / tools / dashboard），merge 进原 AppProps；
 *      然后 selectSession(merged) 走旧路径工作。
 *
 *  原则（§0.1 硬规则 9：loud-fail）：
 *    - store 提供的字段永远覆盖 AppProps 中同名字段（store 是 source of truth）
 *    - store 缺位（Provider 未挂）→ 返纯 AppProps（保持 main.test.tsx 兼容）
 *    - 投影不可变（不修改原 props / store）
 *
 *  后续扩展：MCP / tasks / permissions / history / skills / dashboard v2 / trace
 *  域的 store 投影按需补；本 PR 只覆盖 session 域。
 */
import type { AppProps } from '../main.tsx';
import {
  type SessionState,
  type StoreMessage,
  type StoreTool,
  type StoreDashboard,
} from './session-store.ts';
import type { SessionId } from '@shanhai/contracts';

/**
 * §C+：把 store 维护的 session 域状态叠加到 AppProps 上。
 *   字段覆盖关系：
 *     - sessions：从 store.messagesBySession 提取 sessionId → 构造 session meta
 *       （仅含 id；title / updatedAt 暂缺，由 entry.tsx 后续 seed 阶段补）
 *     - activeSessionId：store.activeSessionId ?? props.activeSessionId
 *     - busy：store.busy
 *     - messages / messagesBySession：store 全权
 *     - tools：当前 activeSessionId 的 tools（兼容单 session view）
 *     - dashboard：store 全权
 *   其它域（task / permission / history / skills / mcp / yolo / channel / consent）
 *   保持 AppProps 形态，store 暂不管理。
 */
export function applyStoreToProps(props: AppProps, store: SessionState | null): AppProps {
  if (store === null) return props;
  return {
    ...props,
    sessions: deriveSessionsFromStore(store, props.sessions),
    activeSessionId: store.activeSessionId ?? props.activeSessionId,
    busy: store.busy,
    messagesBySession: projectMessages(store.messagesBySession),
    messages: store.activeSessionId
      ? (store.messagesBySession[store.activeSessionId] ?? props.messages)
      : props.messages,
    tools: store.activeSessionId
      ? (store.toolsBySession[store.activeSessionId] ?? props.tools)
      : props.tools,
    dashboard: projectDashboard(store.dashboard, props.dashboard),
  };
}

/** 从 store 提取 sessionId 列表（保持 AppProps.sessions 的形态） */
function deriveSessionsFromStore(
  store: SessionState,
  fallback: AppProps['sessions'],
): AppProps['sessions'] {
  const ids = Object.keys(store.messagesBySession) as SessionId[];
  if (ids.length === 0) return fallback;
  // 已知 sessionId：保留 fallback 中的 title / updatedAt；fallback 中缺则用占位
  const lookup = new Map(fallback.map((s) => [s.id, s]));
  return ids.map((id) => {
    const existing = lookup.get(id);
    return existing ?? { id, title: id, updatedAt: new Date().toISOString() };
  });
}

/** StoreMessage[] → AppProps.messages 形态（字段全兼容） */
function projectMessages(
  bySession: Record<SessionId, StoreMessage[]>,
): NonNullable<AppProps['messagesBySession']> {
  const out: Record<string, AppProps['messages']> = {};
  for (const [sid, list] of Object.entries(bySession)) {
    out[sid] = list.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      timestamp: m.timestamp,
      ...(m.streaming ? { streaming: true } : {}),
    }));
  }
  return out;
}

/** StoreDashboard → AppProps.dashboard（直接字段映射） */
function projectDashboard(
  store: StoreDashboard,
  fallback: AppProps['dashboard'],
): AppProps['dashboard'] {
  return {
    contextUsageRatio: store.contextUsageRatio || fallback.contextUsageRatio,
    cachedRatio: store.cachedRatio || fallback.cachedRatio,
    // 其它字段 store 暂不管理，保留 fallback
    promptCost: fallback.promptCost,
    completionCost: fallback.completionCost,
    cachedCost: fallback.cachedCost,
    totalCost: fallback.totalCost,
  };
}

/** StoreTool[] → AppProps.tools 形态（字段全兼容） */
export function projectTools(list: readonly StoreTool[]): AppProps['tools'] {
  return list.map((t) => {
    const out: AppProps['tools'][number] = {
      name: t.name,
      argsSummary: t.argsSummary,
      status: t.status,
      isError: t.isError,
    };
    if (t.durationMs !== undefined) out.durationMs = t.durationMs;
    if (t.resultPreview !== undefined) out.resultPreview = t.resultPreview;
    return out;
  });
}
