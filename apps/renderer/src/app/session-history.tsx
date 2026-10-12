// SPEC §19 M5-09 / ADR-0046 — 会话历史管理 UI（纯展示）
//
// 设计要点（§0.1 hard rule 9 — 纯展示 / 状态从 caller 注入）：
//   1) SessionHistoryPanel + SearchBox / SessionRow / TagEditor / HistoryEmpty 全部
//      纯函数式 React 组件；事件回调 + 数据通过 props 注入
//   2) §13.1 IPC 通道：session.history.list / .search / session.tags.set /
//      session.archive / session.export
//      —— preload bridge 端走通用 invoke<TParams, TResult>(channel, params)；
//      renderer 端调用方（store）负责 invoke，本组件仅 props + 回调
//   3) §0.4 显式失败：所有错误以 userMessage 字段展示，不抛
//   4) §0.10 守门：search query 非空校验在 caller/store；本组件不再次校验
//   5) exportJson 直接给 caller，复制到剪贴板（仅在有 invoke export 的环境可用）；
//      本组件仅暴露回调 onExport(sessionId)

import type { FormEvent, ReactNode } from 'react';

// ───── 类型（复用 contracts 形状；renderer 端不 brand）─────────────────────────

export type SessionStatusView =
  | 'idle'
  | 'running'
  | 'awaiting_permission'
  | 'paused'
  | 'failed'
  | 'archived';

export interface SessionHistoryItemView {
  id: string;
  title: string;
  projectKey: string;
  status: SessionStatusView;
  tags: readonly string[];
  parentSessionId: string | null;
  createdAt: string;
  updatedAt: string;
  lastEventSeq: number;
}

export interface SessionHistorySearchHitView {
  sessionId: string;
  seq: number;
  type: string;
  runId: string | null;
  at: string;
  snippet: string;
}

export interface SessionHistorySearchResultView {
  hits: readonly SessionHistorySearchHitView[];
  sessionIds: readonly string[];
}

// ───── SearchBox — §13.1 全文搜索 ─────────────────────────────────────────────

export interface SessionHistorySearchBoxProps {
  value: string;
  caseInsensitive: boolean;
  busy: boolean;
  onChange(value: string): void;
  onToggleCaseInsensitive(): void;
  onSubmit(): void;
  onClear(): void;
}

export function SessionHistorySearchBox({
  value,
  caseInsensitive,
  busy,
  onChange,
  onToggleCaseInsensitive,
  onSubmit,
  onClear,
}: SessionHistorySearchBoxProps): ReactNode {
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    onSubmit();
  }
  return (
    <form
      className="session-history-search"
      onSubmit={handleSubmit}
      data-testid="session-history-search"
    >
      <input
        type="text"
        className="session-history-search-input"
        placeholder="搜索消息内容 / 关键词"
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
        data-testid="session-history-search-input"
      />
      <label className="session-history-search-case">
        <input
          type="checkbox"
          checked={caseInsensitive}
          onChange={onToggleCaseInsensitive}
          data-testid="session-history-search-case"
        />
        <span>忽略大小写</span>
      </label>
      <button
        type="submit"
        className="session-history-search-submit"
        disabled={busy || value.length === 0}
        data-testid="session-history-search-submit"
      >
        搜索
      </button>
      {value.length > 0 ? (
        <button
          type="button"
          className="session-history-search-clear"
          onClick={onClear}
          data-testid="session-history-search-clear"
        >
          清除
        </button>
      ) : null}
    </form>
  );
}

// ───── SearchResults — 命中段 ────────────────────────────────────────────────────────

export interface SessionHistorySearchResultsProps {
  hits: readonly SessionHistorySearchHitView[];
  busy: boolean;
}

export function SessionHistorySearchResults({
  hits,
  busy,
}: SessionHistorySearchResultsProps): ReactNode {
  if (busy) {
    return (
      <p className="session-history-search-busy" data-testid="session-history-search-busy">
        搜索中…
      </p>
    );
  }
  if (hits.length === 0) {
    return null;
  }
  return (
    <ul className="session-history-search-hits" data-testid="session-history-search-hits">
      {hits.map((h) => (
        <li
          key={`${h.sessionId}-${h.seq}`}
          className="session-history-search-hit"
          data-testid="session-history-search-hit"
        >
          <div className="hit-meta">
            <span className="hit-session" data-testid="hit-session">
              {h.sessionId.slice(0, 8)}
            </span>
            <span className="hit-seq">seq={h.seq}</span>
            <span className="hit-type">{h.type}</span>
            <span className="hit-at">{h.at}</span>
          </div>
          <pre className="hit-snippet" data-testid="hit-snippet">
            {h.snippet}
          </pre>
        </li>
      ))}
    </ul>
  );
}

// ───── TagEditor — 标签编辑 ──────────────────────────────────────────────────────────

export interface TagEditorProps {
  value: readonly string[];
  busy: boolean;
  onChange(next: readonly string[]): void;
}

export function TagEditor({ value, busy, onChange }: TagEditorProps): ReactNode {
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const raw = String(fd.get('tags') ?? '').trim();
    const next = raw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    onChange(next);
    e.currentTarget.reset();
  }
  return (
    <form className="session-tag-editor" onSubmit={handleSubmit} data-testid="session-tag-editor">
      <input
        type="text"
        name="tags"
        placeholder="新标签（英文逗号分隔）"
        disabled={busy}
        data-testid="session-tag-editor-input"
      />
      <button type="submit" disabled={busy} data-testid="session-tag-editor-submit">
        保存标签
      </button>
      {value.length > 0 ? (
        <ul className="session-tag-list" data-testid="session-tag-list">
          {value.map((t) => (
            <li key={t} className="session-tag-chip" data-testid="session-tag-chip" data-tag={t}>
              {t}
            </li>
          ))}
        </ul>
      ) : null}
    </form>
  );
}

// ───── SessionRow — 单行 ──────────────────────────────────────────────────────────────

export interface SessionRowProps {
  session: SessionHistoryItemView;
  selected: boolean;
  busy: boolean;
  matchedSession: boolean;
  onSelect(id: string): void;
  onExport(id: string): void;
  onArchiveToggle(id: string, archived: boolean): void;
  onSetTags(id: string, tags: readonly string[]): void;
}

export function SessionRow({
  session,
  selected,
  busy,
  matchedSession,
  onSelect,
  onExport,
  onArchiveToggle,
  onSetTags,
}: SessionRowProps): ReactNode {
  const isArchived = session.status === 'archived';
  return (
    <li
      className={`session-row${selected ? ' selected' : ''}${matchedSession ? ' matched' : ''}`}
      data-testid="session-row"
      data-status={session.status}
      data-matched={matchedSession ? 'true' : 'false'}
    >
      <button
        type="button"
        className="session-row-body"
        onClick={() => onSelect(session.id)}
        data-testid="session-row-body"
      >
        <span className="session-row-title" data-testid="session-row-title">
          {session.title || '(无标题)'}
        </span>
        <span className="session-row-project">{session.projectKey}</span>
        <span className="session-row-status" data-testid="session-row-status">
          {session.status}
        </span>
        <span className="session-row-updated">{session.updatedAt}</span>
        <span className="session-row-events">events={session.lastEventSeq}</span>
      </button>
      <div className="session-row-actions">
        <button
          type="button"
          className="session-row-export"
          onClick={() => onExport(session.id)}
          disabled={busy}
          data-testid="session-row-export"
        >
          导出
        </button>
        <button
          type="button"
          className={isArchived ? 'session-row-unarchive' : 'session-row-archive'}
          onClick={() => onArchiveToggle(session.id, !isArchived)}
          disabled={busy}
          data-testid="session-row-archive"
        >
          {isArchived ? '取消归档' : '归档'}
        </button>
      </div>
      <TagEditor value={session.tags} busy={busy} onChange={(t) => onSetTags(session.id, t)} />
    </li>
  );
}

// ───── HistoryEmpty — 空态 ────────────────────────────────────────────────────────────

export interface SessionHistoryEmptyProps {
  /** 有搜索但无命中 */
  searched: boolean;
}

export function SessionHistoryEmpty({ searched }: SessionHistoryEmptyProps): ReactNode {
  return (
    <p className="session-history-empty" data-testid="session-history-empty">
      {searched ? '当前搜索无命中会话；尝试调整关键词或包含 archived' : '暂无历史会话'}
    </p>
  );
}

// ───── SessionHistoryPanel — 容器 ────────────────────────────────────────────────────

export interface SessionHistoryPanelProps {
  visible: boolean;
  sessions: readonly SessionHistoryItemView[];
  selectedId: string | null;
  busy: boolean;
  error: string | null;
  /** 当前搜索 query（持久显示在 SearchBox） */
  searchQuery: string;
  caseInsensitive: boolean;
  /** 搜索结果（hits + matched sessionIds）；null = 未搜索 */
  searchResult: SessionHistorySearchResultView | null;
  /** search 行为是否进行中（用于显示 busy 提示） */
  searching: boolean;
  /** 是否仅展示 archived（默认 false） */
  showArchived: boolean;
  onToggleShowArchived(): void;
  onRefresh(): void;
  onSelect(id: string): void;
  onExport(id: string): void;
  onArchiveToggle(id: string, archived: boolean): void;
  onSetTags(id: string, tags: readonly string[]): void;
  onSearchQuery(value: string): void;
  onToggleCaseInsensitive(): void;
  onSearchSubmit(): void;
  onSearchClear(): void;
}

/**
 * §19 M5-09 / ADR-0046 — 会话历史管理 UI（容器）
 *   验收口径：
 *     * 列表 ✓
 *     * 搜索（ripgrep 通道） ✓
 *     * 标签 ✓
 *     * 归档 ✓
 *     * 导出 ✓
 *     * fork 留 Phase 2（§0.1 硬规则 9：单卡做窄）
 */
export function SessionHistoryPanel(props: SessionHistoryPanelProps): ReactNode {
  if (!props.visible) return null;
  // matched sessionIds 集合 → 用来给命中会话加边框
  const matchedIds = new Set(props.searchResult?.sessionIds ?? []);
  return (
    <aside className="session-history-panel" data-testid="session-history-panel">
      <header className="session-history-header">
        <h2>会话历史</h2>
        <span className="session-history-count" data-testid="session-history-count">
          {props.sessions.length} 条
        </span>
        <label className="session-history-archive-toggle">
          <input
            type="checkbox"
            checked={props.showArchived}
            onChange={props.onToggleShowArchived}
            data-testid="session-history-archive-toggle"
          />
          <span>含已归档</span>
        </label>
        <button
          type="button"
          className="session-history-refresh"
          onClick={props.onRefresh}
          disabled={props.busy}
          data-testid="session-history-refresh"
        >
          刷新
        </button>
      </header>
      {props.error ? (
        <p className="session-history-error" data-testid="session-history-error">
          {props.error}
        </p>
      ) : null}
      <SessionHistorySearchBox
        value={props.searchQuery}
        caseInsensitive={props.caseInsensitive}
        busy={props.searching}
        onChange={props.onSearchQuery}
        onToggleCaseInsensitive={props.onToggleCaseInsensitive}
        onSubmit={props.onSearchSubmit}
        onClear={props.onSearchClear}
      />
      {props.searchResult ? (
        <SessionHistorySearchResults hits={props.searchResult.hits} busy={props.searching} />
      ) : null}
      {props.sessions.length === 0 ? (
        <SessionHistoryEmpty searched={props.searchQuery.length > 0} />
      ) : (
        <ul className="session-history-list" data-testid="session-history-list">
          {props.sessions.map((s) => (
            <SessionRow
              key={s.id}
              session={s}
              selected={s.id === props.selectedId}
              busy={props.busy}
              matchedSession={matchedIds.has(s.id)}
              onSelect={props.onSelect}
              onExport={props.onExport}
              onArchiveToggle={props.onArchiveToggle}
              onSetTags={props.onSetTags}
            />
          ))}
        </ul>
      )}
    </aside>
  );
}
