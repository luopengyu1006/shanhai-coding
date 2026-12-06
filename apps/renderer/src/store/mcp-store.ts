/**
 * §C+.3 — MCP domain store + reducer
 *
 *  数据源：shanhai.mcp.list / get / add / update / remove / setEnabled / reconnect / tools
 *  8 channel（§19 M4-04 / ADR-0062）。
 *  reducer 行为（caller invoke 后回填）：
 *    - 'list/set': 替换整个 servers 列表
 *    - 'upsertServer': 单条更新 / 新增（按 config.id）
 *    - 'removeServer': 按 id 删除
 *    - 'setEnabled': 切 enabled
 *    - 'setStatus': 切 connection.status
 *    - 'setExpanded' / 'unsetExpanded': UI 折叠状态
 *    - 'setShowAdd' / 'unsetShowAdd': 新增 wizard 显隐
 *    - 'setBusy' / 'setError' / 'setAddBusy' / 'setAddError': 顶层 busy / error
 *    - 'setTools': 切某 serverId 的 tools
 *    - 'setToolsBusy' / 'setToolsError': 切某 serverId 的 tools busy / error
 *    - 'reset'
 *
 *  mcp 数据是 nested（servers / toolsByServer / busyByServer），
 *  reducer 内部维护 keyed Map 形态以避免 N² 更新。
 *  （原 task-store 已随 §10.6 v1 下线移除，不再有对照域。）
 */
import type { McpServerListEntryView, McpToolView } from '../app/mcp-settings-panel.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface McpState {
  servers: readonly McpServerListEntryView[];
  showAdd: boolean;
  expandedServerId: string | null;
  /** serverId → tools 列表 */
  toolsByServer: Readonly<Record<string, readonly McpToolView[]>>;
  /** 顶层 busy / error（list / refresh） */
  busy: boolean;
  error: string | null;
  /** add wizard 专属 */
  addBusy: boolean;
  addError: string | null;
  /** per-server tools busy / error（按 serverId 索引） */
  toolsBusyByServer: Readonly<Record<string, boolean>>;
  toolsErrorByServer: Readonly<Record<string, string | null>>;
  lastAction: string | null;
}

export const initialMcpState: McpState = {
  servers: [],
  showAdd: false,
  expandedServerId: null,
  toolsByServer: {},
  busy: false,
  error: null,
  addBusy: false,
  addError: null,
  toolsBusyByServer: {},
  toolsErrorByServer: {},
  lastAction: null,
};

export type McpAction =
  | { type: 'list/set'; servers: readonly McpServerListEntryView[] }
  | { type: 'upsertServer'; server: McpServerListEntryView }
  | { type: 'removeServer'; serverId: string }
  | { type: 'setEnabled'; serverId: string; enabled: boolean }
  | {
      type: 'setStatus';
      serverId: string;
      status: McpServerListEntryView['connection']['status'];
      errorMessage?: string | null;
    }
  | { type: 'setExpanded'; serverId: string | null }
  | { type: 'setShowAdd'; visible: boolean }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'setAddBusy'; busy: boolean }
  | { type: 'setAddError'; error: string | null }
  | { type: 'setTools'; serverId: string; tools: readonly McpToolView[] }
  | { type: 'setToolsBusy'; serverId: string; busy: boolean }
  | { type: 'setToolsError'; serverId: string; error: string | null }
  | { type: 'reset' };

export function mcpReducer(state: McpState, action: McpAction): McpState {
  switch (action.type) {
    case 'reset':
      return { ...initialMcpState, lastAction: 'reset' };
    case 'list/set':
      return { ...state, servers: action.servers, lastAction: 'list/set' };
    case 'upsertServer': {
      const idx = state.servers.findIndex((s) => s.config.id === action.server.config.id);
      const next =
        idx >= 0
          ? state.servers.map((s, i) => (i === idx ? action.server : s))
          : [...state.servers, action.server];
      return { ...state, servers: next, lastAction: 'upsertServer' };
    }
    case 'removeServer':
      return {
        ...state,
        servers: state.servers.filter((s) => s.config.id !== action.serverId),
        // 删除当前展开 → 清 expandedServerId
        expandedServerId:
          state.expandedServerId === action.serverId ? null : state.expandedServerId,
        // 清该 server 的 tools 缓存
        toolsByServer: omitKey(state.toolsByServer, action.serverId),
        toolsBusyByServer: omitKey(state.toolsBusyByServer, action.serverId),
        toolsErrorByServer: omitKey(state.toolsErrorByServer, action.serverId),
        lastAction: 'removeServer',
      };
    case 'setEnabled':
      return {
        ...state,
        servers: state.servers.map((s) =>
          s.config.id === action.serverId
            ? { ...s, config: { ...s.config, enabled: action.enabled } }
            : s,
        ),
        lastAction: 'setEnabled',
      };
    case 'setStatus':
      return {
        ...state,
        servers: state.servers.map((s) =>
          s.config.id === action.serverId
            ? {
                ...s,
                connection: {
                  ...s.connection,
                  status: action.status,
                  ...(action.errorMessage !== undefined && action.errorMessage !== null
                    ? { errorMessage: action.errorMessage }
                    : {}),
                },
              }
            : s,
        ),
        lastAction: 'setStatus',
      };
    case 'setExpanded':
      return { ...state, expandedServerId: action.serverId, lastAction: 'setExpanded' };
    case 'setShowAdd':
      return { ...state, showAdd: action.visible, lastAction: 'setShowAdd' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
    case 'setAddBusy':
      return { ...state, addBusy: action.busy, lastAction: 'setAddBusy' };
    case 'setAddError':
      return { ...state, addError: action.error, lastAction: 'setAddError' };
    case 'setTools':
      return {
        ...state,
        toolsByServer: { ...state.toolsByServer, [action.serverId]: action.tools },
        lastAction: 'setTools',
      };
    case 'setToolsBusy':
      return {
        ...state,
        toolsBusyByServer: { ...state.toolsBusyByServer, [action.serverId]: action.busy },
        lastAction: 'setToolsBusy',
      };
    case 'setToolsError':
      return {
        ...state,
        toolsErrorByServer: { ...state.toolsErrorByServer, [action.serverId]: action.error },
        lastAction: 'setToolsError',
      };
  }
}

function omitKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  if (!(key in record)) return { ...record };
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== key) next[k] = v;
  }
  return next;
}

export function createMcpStore(
  reducer: (state: McpState, action: McpAction) => McpState = mcpReducer,
  initial: McpState = initialMcpState,
): DomainStore<McpState, McpAction> {
  return createDomainStore(reducer, initial);
}
