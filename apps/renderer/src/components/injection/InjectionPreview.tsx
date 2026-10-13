// SPEC §7.7 + §19 M3-17 — 本次注入透视 UI
//   本轮注入到 prompt 的记忆条目 + omittedCount 高亮
//   与内核 MemoryInjection (entries + tokens + renderedBlock + omittedCount) 对齐
//   纯 React 组件，无副作用，便于单测

import type { ReactNode } from 'react';

export interface InjectedMemoryView {
  id: string;
  layer: 'working' | 'longterm' | 'project';
  kind: string;
  content: string;
  /** 在本轮被注入到 prompt 的实际文本（truncateByTokens 之后） */
  injectedText: string;
  /** tokens 估算 */
  tokens: number;
  /** 是否被裁剪（omittedCount 计数来源） */
  truncated: boolean;
  /** 排序（priority：pinned > active > candidate，project > longterm） */
  rank: number;
}

export interface InjectionPreviewProps {
  visible: boolean;
  /** 本轮注入的条目 */
  entries: InjectedMemoryView[];
  /** 被裁剪未注入的条目（omitted） */
  omitted: Array<{ id?: string; reason: 'budget' | 'dedup' | 'archived' }>;
  /** 本轮 MemoryInjection 总 tokens */
  totalTokens: number;
  /** 注入预算（contextBudget.memory 分配） */
  budgetTokens: number;
  onClose(): void;
  onOpenPanel?(): void;
}

export function InjectionPreview({
  visible,
  entries,
  omitted,
  totalTokens,
  budgetTokens,
  onClose,
  onOpenPanel,
}: InjectionPreviewProps): ReactNode | null {
  if (!visible) return null;
  const usageRatio = budgetTokens > 0 ? Math.min(1, totalTokens / budgetTokens) : 0;
  const truncatedCount = entries.filter((e) => e.truncated).length;

  return (
    <section className="injection-preview" aria-label="本次注入透视">
      <header>
        <h3>本次记忆注入</h3>
        <div className="meta">
          <span data-testid="injection-total-tokens">
            {totalTokens} / {budgetTokens} tokens
          </span>
          <button type="button" onClick={onOpenPanel}>
            打开面板
          </button>
          <button type="button" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
      </header>
      <div className="usage-bar" data-usage={usageRatio.toFixed(2)}>
        <span className="used" style={{ width: `${usageRatio * 100}%` }} />
        <span className="legend">
          {entries.length} 注入 · {truncatedCount} 截断 · {omitted.length} 省略
        </span>
      </div>
      <ol className="injection-list">
        {entries.length === 0 ? (
          <li className="empty">本次未注入任何记忆条目</li>
        ) : (
          entries.map((e) => (
            <li
              key={e.id}
              className={`injection-item layer-${e.layer} ${e.truncated ? 'truncated' : ''}`}
              data-rank={e.rank}
            >
              <header className="item-head">
                <span className="layer">{layerLabel(e.layer)}</span>
                <span className="kind">{e.kind}</span>
                <span className="tokens">{e.tokens} tok</span>
                {e.truncated ? <span className="badge">截断</span> : null}
              </header>
              <pre className="injected-text">{e.injectedText}</pre>
              <footer className="item-foot">
                <span>rank {e.rank}</span>
                <span>id {e.id}</span>
              </footer>
            </li>
          ))
        )}
      </ol>
      {omitted.length > 0 ? (
        <details className="omitted-list">
          <summary>被省略的条目（{omitted.length}）</summary>
          <ul>
            {omitted.map((o, i) => (
              <li key={o.id ?? `omitted-${i}`}>
                <span className="reason">{o.reason}</span>
                {o.id ? <span className="id">{o.id}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

function layerLabel(layer: 'working' | 'longterm' | 'project'): string {
  switch (layer) {
    case 'working':
      return 'Working';
    case 'longterm':
      return 'Longterm';
    case 'project':
      return 'Project';
  }
}

// ─── Injection preview 状态 reducer（§14.6）─────────────────────
export type InjectionPreviewAction =
  | { type: 'set-visible'; visible: boolean }
  | {
      type: 'set-entries';
      entries: InjectedMemoryView[];
      omitted: InjectionPreviewProps['omitted'];
      totalTokens: number;
      budgetTokens: number;
    }
  | { type: 'toggle-truncated-highlight'; on: boolean }
  | { type: 'clear' };

export interface InjectionPreviewState {
  visible: boolean;
  entries: InjectedMemoryView[];
  omitted: InjectionPreviewProps['omitted'];
  totalTokens: number;
  budgetTokens: number;
  /** 高亮被截断的条目（默认 true） */
  highlightTruncated: boolean;
}

export function initialInjectionPreviewState(): InjectionPreviewState {
  return {
    visible: false,
    entries: [],
    omitted: [],
    totalTokens: 0,
    budgetTokens: 0,
    highlightTruncated: true,
  };
}

export function injectionPreviewReducer(
  state: InjectionPreviewState,
  action: InjectionPreviewAction,
): InjectionPreviewState {
  switch (action.type) {
    case 'set-visible':
      return { ...state, visible: action.visible };
    case 'set-entries':
      return {
        ...state,
        entries: action.entries,
        omitted: action.omitted,
        totalTokens: action.totalTokens,
        budgetTokens: action.budgetTokens,
      };
    case 'toggle-truncated-highlight':
      return { ...state, highlightTruncated: action.on };
    case 'clear':
      return { ...state, entries: [], omitted: [], totalTokens: 0 };
    default:
      return state;
  }
}
