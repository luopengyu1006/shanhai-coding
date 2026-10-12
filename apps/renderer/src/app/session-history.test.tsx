import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  type SessionHistoryItemView,
  SessionHistoryPanel,
  SessionHistorySearchBox,
  type SessionHistorySearchResultView,
  SessionRow,
  TagEditor,
} from './session-history.tsx';

const baseSession: SessionHistoryItemView = {
  id: 's_abc_00000000000000000000000000000',
  title: 'login refactor',
  projectKey: 'shanhai',
  status: 'idle',
  tags: ['auth', 'refactor'],
  parentSessionId: null,
  createdAt: '2026-10-10T10:00:00.000Z',
  updatedAt: '2026-10-11T10:00:00.000Z',
  lastEventSeq: 42,
};

const baseSearchResult: SessionHistorySearchResultView = {
  hits: [
    {
      sessionId: baseSession.id,
      seq: 5,
      type: 'message.created',
      runId: null,
      at: '2026-10-10T10:00:00.000Z',
      snippet: '…login refactor flow…',
    },
  ],
  sessionIds: [baseSession.id],
};

describe('§19 M5-09 — SessionHistoryPanel / 子组件', () => {
  it('Panel: visible=false → 不渲染', () => {
    const html = renderToStaticMarkup(
      <SessionHistoryPanel
        visible={false}
        sessions={[baseSession]}
        selectedId={null}
        busy={false}
        error={null}
        searchQuery=""
        caseInsensitive={false}
        searchResult={null}
        searching={false}
        showArchived={false}
        onToggleShowArchived={() => undefined}
        onRefresh={() => undefined}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
        onSearchQuery={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSearchSubmit={() => undefined}
        onSearchClear={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('Panel: visible=true + sessions 非空 → 渲染 header + search + 行', () => {
    const html = renderToStaticMarkup(
      <SessionHistoryPanel
        visible
        sessions={[baseSession]}
        selectedId={null}
        busy={false}
        error={null}
        searchQuery=""
        caseInsensitive={false}
        searchResult={null}
        searching={false}
        showArchived={false}
        onToggleShowArchived={() => undefined}
        onRefresh={() => undefined}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
        onSearchQuery={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSearchSubmit={() => undefined}
        onSearchClear={() => undefined}
      />,
    );
    expect(html).toContain('session-history-panel');
    expect(html).toContain('会话历史');
    expect(html).toContain('1 条');
    expect(html).toContain('session-history-search');
    expect(html).toContain('session-history-list');
    expect(html).toContain('login refactor');
    expect(html).toContain('events=42');
  });

  it('Panel: 空 sessions → 渲染 HistoryEmpty', () => {
    const html = renderToStaticMarkup(
      <SessionHistoryPanel
        visible
        sessions={[]}
        selectedId={null}
        busy={false}
        error={null}
        searchQuery=""
        caseInsensitive={false}
        searchResult={null}
        searching={false}
        showArchived={false}
        onToggleShowArchived={() => undefined}
        onRefresh={() => undefined}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
        onSearchQuery={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSearchSubmit={() => undefined}
        onSearchClear={() => undefined}
      />,
    );
    expect(html).toContain('session-history-empty');
    expect(html).toContain('暂无历史会话');
  });

  it('Panel: 搜索无 hit 时提示「当前搜索无命中」', () => {
    const html = renderToStaticMarkup(
      <SessionHistoryPanel
        visible
        sessions={[]}
        selectedId={null}
        busy={false}
        error={null}
        searchQuery="未命中"
        caseInsensitive={false}
        searchResult={null}
        searching={false}
        showArchived={false}
        onToggleShowArchived={() => undefined}
        onRefresh={() => undefined}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
        onSearchQuery={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSearchSubmit={() => undefined}
        onSearchClear={() => undefined}
      />,
    );
    expect(html).toContain('当前搜索无命中会话');
  });

  it('Panel: searchResult.hits 渲染命中段（snippet + sessionId prefix）', () => {
    const html = renderToStaticMarkup(
      <SessionHistoryPanel
        visible
        sessions={[baseSession]}
        selectedId={null}
        busy={false}
        error={null}
        searchQuery="login"
        caseInsensitive={false}
        searchResult={baseSearchResult}
        searching={false}
        showArchived={false}
        onToggleShowArchived={() => undefined}
        onRefresh={() => undefined}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
        onSearchQuery={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSearchSubmit={() => undefined}
        onSearchClear={() => undefined}
      />,
    );
    expect(html).toContain('session-history-search-hits');
    expect(html).toContain('login refactor flow');
    expect(html).toContain('hit-session');
  });

  it('Panel: matched session → 行带 matched class', () => {
    const html = renderToStaticMarkup(
      <SessionHistoryPanel
        visible
        sessions={[baseSession]}
        selectedId={null}
        busy={false}
        error={null}
        searchQuery="x"
        caseInsensitive={false}
        searchResult={baseSearchResult}
        searching={false}
        showArchived={false}
        onToggleShowArchived={() => undefined}
        onRefresh={() => undefined}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
        onSearchQuery={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSearchSubmit={() => undefined}
        onSearchClear={() => undefined}
      />,
    );
    expect(html).toContain('data-matched="true"');
  });

  it('Panel: error 渲染顶部错误条', () => {
    const html = renderToStaticMarkup(
      <SessionHistoryPanel
        visible
        sessions={[]}
        selectedId={null}
        busy={false}
        error="boom"
        searchQuery=""
        caseInsensitive={false}
        searchResult={null}
        searching={false}
        showArchived={false}
        onToggleShowArchived={() => undefined}
        onRefresh={() => undefined}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
        onSearchQuery={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSearchSubmit={() => undefined}
        onSearchClear={() => undefined}
      />,
    );
    expect(html).toContain('session-history-error');
    expect(html).toContain('boom');
  });

  it('SessionRow: archived 时按钮文案切换为「取消归档」', () => {
    const archived = { ...baseSession, status: 'archived' as const };
    const html = renderToStaticMarkup(
      <SessionRow
        session={archived}
        selected={false}
        busy={false}
        matchedSession={false}
        onSelect={() => undefined}
        onExport={() => undefined}
        onArchiveToggle={() => undefined}
        onSetTags={() => undefined}
      />,
    );
    expect(html).toContain('取消归档');
    expect(html).toContain('session-row-unarchive');
  });

  it('TagEditor: 渲染已有 tags chips', () => {
    const html = renderToStaticMarkup(
      <TagEditor value={['alpha', 'beta']} busy={false} onChange={() => undefined} />,
    );
    expect(html).toContain('session-tag-list');
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
    expect(html).toContain('data-tag="alpha"');
  });

  it('SessionHistorySearchBox: 空 query 时 submit 禁用', () => {
    const html = renderToStaticMarkup(
      <SessionHistorySearchBox
        value=""
        caseInsensitive={false}
        busy={false}
        onChange={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSubmit={() => undefined}
        onClear={() => undefined}
      />,
    );
    expect(html).toContain('disabled');
    // 不渲染清除按钮
    expect(html).not.toContain('session-history-search-clear');
  });

  it('SessionHistorySearchBox: 非空 query 时渲染清除按钮', () => {
    const html = renderToStaticMarkup(
      <SessionHistorySearchBox
        value="auth"
        caseInsensitive
        busy={false}
        onChange={() => undefined}
        onToggleCaseInsensitive={() => undefined}
        onSubmit={() => undefined}
        onClear={() => undefined}
      />,
    );
    expect(html).toContain('session-history-search-clear');
    expect(html).toContain('checked=""');
  });
});
