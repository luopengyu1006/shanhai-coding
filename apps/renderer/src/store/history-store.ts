/**
 * §C+.5 — History (session history) domain store + reducer
 *
 *  数据源：shanhai.session.history.list / search / session.tags.set / session.archive /
 *    session.export 5 channel（§19 M5-09 / ADR-0046）。
 *  reducer 行为：
 *    - 'list/set': 替换 sessions 列表
 *    - 'upsertSession': 单条更新 / 新增（按 id）
 *    - 'removeSession': 按 id 删除
 *    - 'setSelected': 切 selectedId
 *    - 'setShowArchived' / 'unsetShowArchived': archived 过滤开关
 *    - 'setSearchQuery' / 'clearSearch': 搜索框
 *    - 'setCaseInsensitive': 大小写不敏感
 *    - 'setSearchResult' / 'clearSearchResult': 搜索结果
 *    - 'setBusy' / 'setError'
 *    - 'reset'
 *
 *  与 mcp / task / permission store 同型：基于 createDomainStore 范式。
 *  history 比 permission 多 1 个 search 子域（query / caseInsensitive / result / searching）。
 */
import type {
  SessionHistoryItemView,
  SessionHistorySearchResultView,
} from '../app/session-history.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface HistoryState {
  sessions: readonly SessionHistoryItemView[];
  selectedId: string | null;
  /** 搜索框 query */
  searchQuery: string;
  caseInsensitive: boolean;
  /** 当前搜索结果（null = 未触发） */
  searchResult: SessionHistorySearchResultView | null;
  searching: boolean;
  /** 是否含 archived sessions */
  showArchived: boolean;
  busy: boolean;
  error: string | null;
  lastAction: string | null;
}

export const initialHistoryState: HistoryState = {
  sessions: [],
  selectedId: null,
  searchQuery: '',
  caseInsensitive: false,
  searchResult: null,
  searching: false,
  showArchived: false,
  busy: false,
  error: null,
  lastAction: null,
};

export type HistoryAction =
  | { type: 'list/set'; sessions: readonly SessionHistoryItemView[] }
  | { type: 'upsertSession'; session: SessionHistoryItemView }
  | { type: 'removeSession'; id: string }
  | { type: 'setSelected'; id: string | null }
  | { type: 'setShowArchived'; visible: boolean }
  | { type: 'setSearchQuery'; value: string }
  | { type: 'clearSearch' }
  | { type: 'setCaseInsensitive'; enabled: boolean }
  | { type: 'setSearchResult'; result: SessionHistorySearchResultView | null }
  | { type: 'setSearching'; busy: boolean }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'reset' };

export function historyReducer(state: HistoryState, action: HistoryAction): HistoryState {
  switch (action.type) {
    case 'reset':
      return { ...initialHistoryState, lastAction: 'reset' };
    case 'list/set':
      return { ...state, sessions: action.sessions, lastAction: 'list/set' };
    case 'upsertSession': {
      const idx = state.sessions.findIndex((s) => s.id === action.session.id);
      const next =
        idx >= 0
          ? state.sessions.map((s, i) => (i === idx ? action.session : s))
          : [...state.sessions, action.session];
      return { ...state, sessions: next, lastAction: 'upsertSession' };
    }
    case 'removeSession':
      return {
        ...state,
        sessions: state.sessions.filter((s) => s.id !== action.id),
        selectedId: state.selectedId === action.id ? null : state.selectedId,
        lastAction: 'removeSession',
      };
    case 'setSelected':
      return { ...state, selectedId: action.id, lastAction: 'setSelected' };
    case 'setShowArchived':
      return { ...state, showArchived: action.visible, lastAction: 'setShowArchived' };
    case 'setSearchQuery':
      return { ...state, searchQuery: action.value, lastAction: 'setSearchQuery' };
    case 'clearSearch':
      return {
        ...state,
        searchQuery: '',
        searchResult: null,
        searching: false,
        lastAction: 'clearSearch',
      };
    case 'setCaseInsensitive':
      return { ...state, caseInsensitive: action.enabled, lastAction: 'setCaseInsensitive' };
    case 'setSearchResult':
      return {
        ...state,
        searchResult: action.result,
        searching: false,
        lastAction: 'setSearchResult',
      };
    case 'setSearching':
      return { ...state, searching: action.busy, lastAction: 'setSearching' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
  }
}

export function createHistoryStore(
  reducer: (state: HistoryState, action: HistoryAction) => HistoryState = historyReducer,
  initial: HistoryState = initialHistoryState,
): DomainStore<HistoryState, HistoryAction> {
  return createDomainStore(reducer, initial);
}
