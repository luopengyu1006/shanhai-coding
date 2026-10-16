// SPEC §7.8 + §19 M3-16 — 记忆面板 UI
//   三 Tab：候选待审 / Active / Archived
//   行内操作：promote / reject / archive / pin / remove
//   过滤：layer / kind / 关键字搜索
//   纯 React 组件，无副作用，事件从 store 注入便于单测

import type { ReactNode } from 'react';

export type MemoryLayer = 'working' | 'longterm' | 'project';
export type MemoryStatus = 'candidate' | 'active' | 'pinned' | 'archived' | 'rejected';

export interface MemoryEntryView {
  id: string;
  layer: MemoryLayer;
  kind: string;
  content: string;
  detail?: string;
  status: MemoryStatus;
  confidence: number;
  hitCount: number;
  createdAt: string;
  updatedAt: string;
  // §7.6：source 是结构化对象（agent_reflection / user_explicit 等）。
  //   renderer 端不强类型，渲染层会序列化为字符串展示。
  source: string | { type: string; [k: string]: unknown };
  tags: string[];
}

export interface MemoryPanelProps {
  visible: boolean;
  entries: MemoryEntryView[];
  /** 当前 Tab：'candidate' | 'active' | 'archived' | 'all' */
  tab: MemoryStatus | 'all';
  search: string;
  layerFilter: MemoryLayer | 'all';
  onTabChange(tab: MemoryStatus | 'all'): void;
  onSearchChange(s: string): void;
  onLayerFilterChange(layer: MemoryLayer | 'all'): void;
  onPromote(id: string): void;
  onReject(id: string): void;
  onArchive(id: string): void;
  onPin(id: string): void;
  onRemove(id: string): void;
  onClose(): void;
}

const LAYER_LABEL: Record<MemoryLayer, string> = {
  working: 'Working',
  longterm: 'Longterm',
  project: 'Project',
};

const STATUS_LABEL: Record<MemoryStatus, string> = {
  candidate: '候选',
  active: '生效',
  pinned: '置顶',
  archived: '归档',
  rejected: '拒绝',
};

function matchesFilter(e: MemoryEntryView, search: string, layer: MemoryLayer | 'all'): boolean {
  if (layer !== 'all' && e.layer !== layer) return false;
  if (search.length === 0) return true;
  const q = search.toLowerCase();
  return (
    e.content.toLowerCase().includes(q) ||
    e.kind.toLowerCase().includes(q) ||
    e.tags.some((t) => t.toLowerCase().includes(q))
  );
}

export function MemoryPanel({
  visible,
  entries,
  tab,
  search,
  layerFilter,
  onTabChange,
  onSearchChange,
  onLayerFilterChange,
  onPromote,
  onReject,
  onArchive,
  onPin,
  onRemove,
  onClose,
}: MemoryPanelProps): ReactNode | null {
  if (!visible) return null;
  const filtered = entries.filter(
    (e) => (tab === 'all' || e.status === tab) && matchesFilter(e, search, layerFilter),
  );
  const counts = entries.reduce<Record<string, number>>((acc, e) => {
    acc[e.status] = (acc[e.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <aside className="memory-panel" aria-label="记忆面板">
      <header>
        <h2>记忆 ({entries.length})</h2>
        <button type="button" onClick={onClose} aria-label="关闭">
          ✕
        </button>
      </header>
      <nav className="memory-tabs">
        {(['candidate', 'active', 'archived', 'all'] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            data-active={tab === t ? 'true' : 'false'}
            onClick={() => onTabChange(t)}
          >
            {t === 'all' ? '全部' : STATUS_LABEL[t]} ({counts[t] ?? 0})
          </button>
        ))}
      </nav>
      <div className="memory-filters">
        <input
          type="search"
          placeholder="搜索内容 / kind / tag"
          value={search}
          onChange={(e) => onSearchChange(e.currentTarget.value)}
        />
        <select
          value={layerFilter}
          onChange={(e) => onLayerFilterChange(e.currentTarget.value as MemoryLayer | 'all')}
        >
          <option value="all">全部层</option>
          <option value="longterm">Longterm</option>
          <option value="project">Project</option>
          <option value="working">Working</option>
        </select>
      </div>
      <ul className="memory-list">
        {filtered.length === 0 ? (
          <li className="empty">无匹配条目</li>
        ) : (
          filtered.map((e) => (
            <li key={e.id} className={`memory-row status-${e.status} layer-${e.layer}`}>
              <header className="row-head">
                <span className="layer">{LAYER_LABEL[e.layer]}</span>
                <span className="kind">{e.kind}</span>
                <span className="confidence">conf {(e.confidence * 100).toFixed(0)}%</span>
                <span className="hits">hits {e.hitCount}</span>
                <span className="status">{STATUS_LABEL[e.status]}</span>
              </header>
              <p className="content">{e.content}</p>
              {e.detail ? <p className="detail">详情: {e.detail}</p> : null}
              {e.tags.length > 0 ? (
                <p className="tags">
                  {e.tags.map((t) => (
                    <span key={t} className="tag">
                      #{t}
                    </span>
                  ))}
                </p>
              ) : null}
              <footer className="row-actions">
                {e.status === 'candidate' ? (
                  <>
                    <button type="button" onClick={() => onPromote(e.id)}>
                      提升
                    </button>
                    <button type="button" onClick={() => onReject(e.id)}>
                      拒绝
                    </button>
                  </>
                ) : null}
                {e.status === 'active' ? (
                  <button type="button" onClick={() => onPin(e.id)}>
                    置顶
                  </button>
                ) : null}
                {e.status !== 'archived' ? (
                  <button type="button" onClick={() => onArchive(e.id)}>
                    归档
                  </button>
                ) : null}
                <button type="button" onClick={() => onRemove(e.id)} className="danger">
                  删除
                </button>
              </footer>
              <p className="meta">
                创建 {e.createdAt} · 更新 {e.updatedAt} · 来源{' '}
                {typeof e.source === 'string' ? e.source : e.source.type}
              </p>
            </li>
          ))
        )}
      </ul>
    </aside>
  );
}

// ─── Memory Panel 状态 reducer（§14.6 设计模式）─────────────────────
export type MemoryPanelAction =
  | { type: 'set-tab'; tab: MemoryStatus | 'all' }
  | { type: 'set-search'; search: string }
  | { type: 'set-layer'; layer: MemoryLayer | 'all' }
  | { type: 'set-visible'; visible: boolean }
  | { type: 'upsert-entry'; entry: MemoryEntryView }
  | { type: 'remove-entry'; id: string }
  | { type: 'set-entries'; entries: MemoryEntryView[] };

export interface MemoryPanelState {
  visible: boolean;
  tab: MemoryStatus | 'all';
  search: string;
  layerFilter: MemoryLayer | 'all';
  entries: MemoryEntryView[];
}

export function initialMemoryPanelState(entries: MemoryEntryView[] = []): MemoryPanelState {
  return { visible: false, tab: 'candidate', search: '', layerFilter: 'all', entries };
}

export function memoryPanelReducer(
  state: MemoryPanelState,
  action: MemoryPanelAction,
): MemoryPanelState {
  switch (action.type) {
    case 'set-tab':
      return { ...state, tab: action.tab };
    case 'set-search':
      return { ...state, search: action.search };
    case 'set-layer':
      return { ...state, layerFilter: action.layer };
    case 'set-visible':
      return { ...state, visible: action.visible };
    case 'upsert-entry': {
      const idx = state.entries.findIndex((e) => e.id === action.entry.id);
      if (idx === -1) return { ...state, entries: [...state.entries, action.entry] };
      const next = state.entries.slice();
      next[idx] = action.entry;
      return { ...state, entries: next };
    }
    case 'remove-entry':
      return { ...state, entries: state.entries.filter((e) => e.id !== action.id) };
    case 'set-entries':
      return { ...state, entries: action.entries };
    default:
      return state;
  }
}
