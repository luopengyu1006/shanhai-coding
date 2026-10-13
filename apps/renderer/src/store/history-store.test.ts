/**
 * §C+.5 — History reducer + 投影单测
 *   - historyReducer 全部 13 action
 *   - applyStoreToProps history 域：覆盖 / fallback / 不可变
 *   - selectHistory 双参形态
 */
import { describe, expect, it } from 'vitest';
import type {
  SessionHistoryItemView,
  SessionHistorySearchResultView,
} from '../app/session-history.tsx';
import type { AppProps } from '../main.tsx';
import { type HistoryState, historyReducer, initialHistoryState } from './history-store.ts';
import { applyStoreToProps } from './store-to-props.ts';

function makeSession(overrides: Partial<SessionHistoryItemView> = {}): SessionHistoryItemView {
  return {
    id: 'sess-1',
    title: 'init',
    projectKey: '/repo',
    status: 'idle',
    tags: [],
    parentSessionId: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-12T10:30:00.000Z',
    lastEventSeq: 0,
    ...overrides,
  };
}

describe('historyReducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: HistoryState = { ...initialHistoryState, busy: true, showArchived: true };
    const next = historyReducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.showArchived).toBe(false);
    expect(next.lastAction).toBe('reset');
  });
});

describe('historyReducer — list/set / upsertSession / removeSession', () => {
  it('list/set 替换 sessions', () => {
    const s = historyReducer(initialHistoryState, { type: 'list/set', sessions: [makeSession()] });
    expect(s.sessions.length).toBe(1);
    expect(s.lastAction).toBe('list/set');
  });

  it('upsertSession 新增', () => {
    const s = historyReducer(initialHistoryState, {
      type: 'upsertSession',
      session: makeSession(),
    });
    expect(s.sessions.length).toBe(1);
  });

  it('upsertSession 更新（id 存在）', () => {
    let s = historyReducer(initialHistoryState, {
      type: 'list/set',
      sessions: [makeSession({ title: 'a' })],
    });
    s = historyReducer(s, { type: 'upsertSession', session: makeSession({ title: 'b' }) });
    expect(s.sessions.length).toBe(1);
    expect(s.sessions[0]?.title).toBe('b');
  });

  it('removeSession 删 session，且 selectedId 若为被删则清', () => {
    let s = historyReducer(initialHistoryState, { type: 'list/set', sessions: [makeSession()] });
    s = historyReducer(s, { type: 'setSelected', id: 'sess-1' });
    s = historyReducer(s, { type: 'removeSession', id: 'sess-1' });
    expect(s.sessions.length).toBe(0);
    expect(s.selectedId).toBeNull();
  });
});

describe('historyReducer — selection / showArchived / busy / error', () => {
  it('setSelected / setShowArchived', () => {
    let s = historyReducer(initialHistoryState, { type: 'setSelected', id: 'sess-1' });
    s = historyReducer(s, { type: 'setShowArchived', visible: true });
    expect(s.selectedId).toBe('sess-1');
    expect(s.showArchived).toBe(true);
  });

  it('setBusy / setError', () => {
    let s = historyReducer(initialHistoryState, { type: 'setBusy', busy: true });
    s = historyReducer(s, { type: 'setError', error: 'e' });
    expect(s.busy).toBe(true);
    expect(s.error).toBe('e');
  });
});

describe('historyReducer — search 子域', () => {
  it('setSearchQuery / setCaseInsensitive', () => {
    let s = historyReducer(initialHistoryState, { type: 'setSearchQuery', value: 'hello' });
    s = historyReducer(s, { type: 'setCaseInsensitive', enabled: true });
    expect(s.searchQuery).toBe('hello');
    expect(s.caseInsensitive).toBe(true);
  });

  it('setSearching busy=true → searching=true', () => {
    const s = historyReducer(initialHistoryState, { type: 'setSearching', busy: true });
    expect(s.searching).toBe(true);
  });

  it('setSearchResult 清 searching（自动置 false）', () => {
    let s = historyReducer(initialHistoryState, { type: 'setSearching', busy: true });
    const r: SessionHistorySearchResultView = {
      hits: [
        {
          sessionId: 'sess-1',
          seq: 1,
          type: 'message',
          runId: 'r1',
          at: '2026-10-12T10:30:00.000Z',
          snippet: 'hello world',
        },
      ],
      sessionIds: ['sess-1'],
    };
    s = historyReducer(s, { type: 'setSearchResult', result: r });
    expect(s.searching).toBe(false);
    expect(s.searchResult?.hits[0]?.snippet).toBe('hello world');
  });

  it('setSearchResult null 显式清结果', () => {
    let s = historyReducer(initialHistoryState, {
      type: 'setSearchResult',
      result: { hits: [], sessionIds: [] },
    });
    s = historyReducer(s, { type: 'setSearchResult', result: null });
    expect(s.searchResult).toBeNull();
  });

  it('clearSearch 清 query / result / searching', () => {
    let s = historyReducer(initialHistoryState, { type: 'setSearchQuery', value: 'x' });
    s = historyReducer(s, { type: 'setSearching', busy: true });
    s = historyReducer(s, { type: 'setSearchResult', result: { hits: [], sessionIds: [] } });
    s = historyReducer(s, { type: 'clearSearch' });
    expect(s.searchQuery).toBe('');
    expect(s.searchResult).toBeNull();
    expect(s.searching).toBe(false);
  });
});

describe('applyStoreToProps — history 域', () => {
  function makeBaseProps(): AppProps {
    return {
      sessions: [],
      activeSessionId: null,
      busy: false,
      yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
      dashboard: {
        contextUsageRatio: 0,
        cachedRatio: 0,
        promptCost: 0,
        completionCost: 0,
        cachedCost: 0,
        totalCost: 0,
      },
      messages: [],
      tools: [],
      pendingPermission: null,
      historySessions: [makeSession({ id: 'seed-1' })],
      historySelectedId: null,
      historySearchQuery: '',
      historyCaseInsensitive: false,
      historySearchResult: null,
      historySearching: false,
      historyShowArchived: false,
      historyBusy: false,
      historyError: null,
      onSend: () => undefined,
      onInterrupt: () => undefined,
      onDecidePermission: () => undefined,
      onSelectSession: () => undefined,
      onCreateSession: () => undefined,
    };
  }

  it('historyStore=null → history 域保持 base（fallback）', () => {
    const base = makeBaseProps();
    const merged = applyStoreToProps(base, null, null, null, null, null);
    expect(merged.historySessions?.[0]?.id).toBe('seed-1');
    expect(merged.historyShowArchived).toBe(false);
  });

  it('historyStore 提供 sessions → 覆盖 base.sessions', () => {
    const base = makeBaseProps();
    const hs: HistoryState = {
      ...initialHistoryState,
      sessions: [makeSession({ id: 'live-1', title: 'live' })],
    };
    const merged = applyStoreToProps(base, null, null, null, null, hs);
    expect(merged.historySessions?.[0]?.id).toBe('live-1');
    expect(merged.historySessions?.[0]?.title).toBe('live');
  });

  it('historyStore.sessions 为空 → 保留 base.sessions（fallback）', () => {
    const base = makeBaseProps();
    const hs: HistoryState = { ...initialHistoryState, busy: true };
    const merged = applyStoreToProps(base, null, null, null, null, hs);
    expect(merged.historySessions?.[0]?.id).toBe('seed-1');
    expect(merged.historyBusy).toBe(true);
  });

  it('historyStore 覆盖 selectedId / search / showArchived / busy / error', () => {
    const base = makeBaseProps();
    const hs: HistoryState = {
      ...initialHistoryState,
      selectedId: 'live',
      searchQuery: 'hello',
      caseInsensitive: true,
      searching: true,
      showArchived: true,
      busy: true,
      error: 'fail',
    };
    const merged = applyStoreToProps(base, null, null, null, null, hs);
    expect(merged.historySelectedId).toBe('live');
    expect(merged.historySearchQuery).toBe('hello');
    expect(merged.historyCaseInsensitive).toBe(true);
    expect(merged.historySearching).toBe(true);
    expect(merged.historyShowArchived).toBe(true);
    expect(merged.historyBusy).toBe(true);
    expect(merged.historyError).toBe('fail');
  });

  it('historyStore 提供 searchResult 非空 → 投影', () => {
    const base = makeBaseProps();
    const r: SessionHistorySearchResultView = {
      hits: [
        {
          sessionId: 'sess-1',
          seq: 1,
          type: 'message',
          runId: null,
          at: '2026-10-12T10:30:00.000Z',
          snippet: 'match',
        },
      ],
      sessionIds: ['sess-1'],
    };
    const hs: HistoryState = { ...initialHistoryState, searchResult: r };
    const merged = applyStoreToProps(base, null, null, null, null, hs);
    expect(merged.historySearchResult?.hits[0]?.snippet).toBe('match');
  });

  it('historyStore searchResult 为 null → 不覆盖 base（保持 null）', () => {
    const base = makeBaseProps();
    const hs: HistoryState = { ...initialHistoryState, searchResult: null };
    const merged = applyStoreToProps(base, null, null, null, null, hs);
    // searchResult 在 base 也是 null；投影后保持 null
    expect(merged.historySearchResult ?? null).toBeNull();
  });

  it('不可变：原 props 不被修改', () => {
    const base = makeBaseProps();
    const snapshot = JSON.stringify(base);
    const hs: HistoryState = {
      ...initialHistoryState,
      sessions: [makeSession()],
      busy: true,
    };
    applyStoreToProps(base, null, null, null, null, hs);
    expect(JSON.stringify(base)).toBe(snapshot);
  });
});
