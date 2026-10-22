// SPEC §7.8 + §19 M3-16 — 记忆面板 UI
//   三 Tab：候选待审 / Active / Archived
//   行内操作：promote / reject / archive / pin / remove
//   过滤：layer / kind / 关键字搜索
//   纯 React 组件，无副作用，事件从 store 注入便于单测

import { type ReactNode, useState } from 'react';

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
  // P3：价值闭环
  utility?: number;
  confirmations?: number;
  contradictions?: number;
}

export interface MemoryPanelProps {
  visible: boolean;
  /**
   * §Settings-redesign：嵌入到 settings 面板内部时，去掉外层 header（h2 + × close）、
   * 行内 promote/reject/archive/pin/remove 按钮（暂无 IPC，no-op 显出来反而误导）。
   * 单独挂载（如 sidebar 侧栏）维持默认 = false 行为不变。
   */
  compact?: boolean;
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
  // P3：点赞 / 点踩 / 为什么注入（compact 模式也展示）
  onFeedback?(id: string, signal: 'useful' | 'not_useful'): void;
  onWhy?(id: string): void;
  whyById?: Record<string, string>;
  // P4：编辑 / 删除（compact 设置面板也提供；会产生 user_edit / user_delete 信号）
  onEdit?(id: string, content: string): void;
  onDelete?(id: string): void;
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

// §MemoryPanel-content-shape：IPC 实际传入的 content 可能是
//   * string：正常文本
//   * { $text: string }：think-tag/块级 AST 叶子节点（被上游误当成 content 透出）
//   * null / undefined：缺字段
//   * 其他对象：兜底为 JSON 字符串，避免 React 报「Objects are not valid as a React child」
function renderContent(c: unknown): string {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (typeof c === 'number' || typeof c === 'boolean') return String(c);
  if (typeof c === 'object') {
    const obj = c as { $text?: unknown; text?: unknown; content?: unknown };
    if (typeof obj.$text === 'string') return obj.$text;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
    try {
      return JSON.stringify(c);
    } catch {
      return '';
    }
  }
  return '';
}

function matchesFilter(e: MemoryEntryView, search: string, layer: MemoryLayer | 'all'): boolean {
  if (layer !== 'all' && e.layer !== layer) return false;
  if (search.length === 0) return true;
  const q = search.toLowerCase();
  // §MemoryPanel-render-fix：IPC 漏传/字段未定义时，content/kind 退化为空串、
  //   tags 退化为空数组 —— 避免 e.tags.length 在 undefined 上抛错把整条
  //   SettingsDialog → MemoryPanel 渲染链炸掉。
  const tags = e.tags ?? [];
  return (
    (e.content ?? '').toLowerCase().includes(q) ||
    (e.kind ?? '').toLowerCase().includes(q) ||
    tags.some((t) => t.toLowerCase().includes(q))
  );
}

export function MemoryPanel({
  visible,
  compact = false,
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
  onFeedback,
  onWhy,
  whyById,
  onEdit,
  onDelete,
}: MemoryPanelProps): ReactNode | null {
  // P4：行内编辑（hooks 必须在 early return 之前）
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  if (!visible) return null;
  // 防御：entries / tags / content / source 任一字段 undefined 都跳过抛错
  const safeEntries = entries ?? [];
  const filtered = safeEntries.filter(
    (e) => (tab === 'all' || e.status === tab) && matchesFilter(e, search, layerFilter),
  );
  const counts = safeEntries.reduce<Record<string, number>>((acc, e) => {
    acc[e.status] = (acc[e.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <aside
      className={compact ? 'memory-panel memory-panel--compact' : 'memory-panel'}
      aria-label={compact ? undefined : '记忆面板'}
    >
      {compact ? null : (
        <header>
          <h2>记忆 ({safeEntries.length})</h2>
          <button type="button" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </header>
      )}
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
                <span className="kind">{renderContent(e.kind)}</span>
                <span className="confidence">
                  conf {renderContent((e.confidence * 100).toFixed(0))}
                </span>
                <span className="hits">hits {renderContent(e.hitCount)}</span>
                {e.utility !== undefined ? (
                  <span className="utility" title="归因得到的有用分（0-100）">
                    utility {Math.round(e.utility * 100)}
                  </span>
                ) : null}
                <span className="status">{STATUS_LABEL[e.status]}</span>
              </header>
              <p className="content">{renderContent(e.content)}</p>
              {e.detail ? <p className="detail">详情: {renderContent(e.detail)}</p> : null}
              {(e.tags ?? []).length > 0 ? (
                <p className="tags">
                  {(e.tags ?? []).map((t, i) => (
                    // §MemoryPanel-tag-shape：IPC 偶发把 tag 传成 {$text: ...} AST 节点，
                    //   用 renderContent 兜底成字符串；index 作 key 后缀去重（同一字符串多
                    //   节点会被 React 折叠丢弃，加 i 保留每个）。
                    // biome-ignore lint/suspicious/noArrayIndexKey: 用 index 后缀去重是 §MemoryPanel-tag-shape 设计
                    <span key={`${String(t)}#${i}`} className="tag">
                      #{renderContent(t)}
                    </span>
                  ))}
                </p>
              ) : null}
              {/* P3/P4：价值闭环 + 编辑/删除 —— compact 模式也保留 */}
              {(onFeedback ?? onWhy ?? onEdit ?? onDelete) ? (
                <footer className="row-actions row-actions--feedback">
                  {onFeedback ? (
                    <>
                      <button
                        type="button"
                        onClick={() => onFeedback(e.id, 'useful')}
                        title="这条记忆有用 → utility 上调"
                      >
                        👍 有用
                      </button>
                      <button
                        type="button"
                        onClick={() => onFeedback(e.id, 'not_useful')}
                        title="这条记忆没用/错误 → utility 下调"
                      >
                        👎 没用
                      </button>
                    </>
                  ) : null}
                  {onWhy ? (
                    <button type="button" onClick={() => onWhy(e.id)}>
                      为什么
                    </button>
                  ) : null}
                  {onEdit ? (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(e.id);
                        setEditText(e.content);
                      }}
                    >
                      编辑
                    </button>
                  ) : null}
                  {onDelete ? (
                    <button
                      type="button"
                      className="danger"
                      onClick={() => {
                        if (typeof window !== 'undefined' && !window.confirm('删除这条记忆？'))
                          return;
                        onDelete(e.id);
                      }}
                    >
                      删除
                    </button>
                  ) : null}
                </footer>
              ) : null}
              {editingId === e.id ? (
                <div className="memory-edit">
                  <textarea
                    value={editText}
                    maxLength={300}
                    rows={3}
                    onChange={(ev) => setEditText(ev.currentTarget.value)}
                  />
                  <div className="memory-edit-actions">
                    <span>{editText.length}/300</span>
                    <button
                      type="button"
                      onClick={() => {
                        const next = editText.trim();
                        if (next.length > 0 && next !== e.content) onEdit?.(e.id, next);
                        setEditingId(null);
                      }}
                    >
                      保存
                    </button>
                    <button type="button" onClick={() => setEditingId(null)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : null}
              {whyById?.[e.id] ? <p className="detail memory-why">{whyById[e.id]}</p> : null}
              {compact ? null : (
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
              )}
              <p className="meta">
                创建 {renderContent(e.createdAt ?? '—')} · 更新 {renderContent(e.updatedAt ?? '—')}{' '}
                · 来源{' '}
                {typeof e.source === 'string'
                  ? e.source
                  : e.source
                    ? renderContent((e.source as { type?: unknown }).type ?? 'unknown')
                    : 'unknown'}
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
