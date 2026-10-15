// ============================================================================
// session/SessionList.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx；v1.83+ 标题更突出 + 日期精简。
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface SessionListProps {
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
  activeSessionId: string | null;
  onSelect(id: string): void;
  onCreate(): void;
  /** §P2-D — 单条删除回调（不传则不显示删除按钮） */
  onDelete?(id: string): void;
  /** §P2-D — 「清空所有」回调（不传则不显示「清空」按钮） */
  onClearAll?(): void;
}

/**
 * v1.83+：把 ISO 时间戳渲染成「今天 14:32 / 昨天 / 10-08」式的紧凑形式。
 * - 当天 → `HH:mm`
 * - 昨天 → `昨天`
 * - 今年 → `MM-DD`
 * - 跨年 → `YYYY-MM-DD`
 */
export function formatSessionDate(iso: string, now: Date = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameDay = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const startOfDay = (x: Date): Date => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const todayStart = startOfDay(now);
  const targetStart = startOfDay(d);
  const diffDays = Math.round((todayStart.getTime() - targetStart.getTime()) / 86_400_000);
  const pad = (n: number): string => n.toString().padStart(2, '0');
  if (diffDays <= 0 && sameDay(d, now)) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (diffDays === 1) return '昨天';
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function SessionList({
  sessions,
  activeSessionId,
  onSelect,
  onCreate,
  onDelete,
  onClearAll,
}: SessionListProps): ReactNode {
  return (
    <aside className="session-list">
      <header>
        <button type="button" onClick={onCreate}>
          + 新建会话
        </button>
        {onClearAll ? (
          <button
            type="button"
            className="session-list-clear-all"
            data-testid="session-list-clear-all"
            title={`清空所有${sessions.length > 0 ? ` ${sessions.length} 条` : ''}会话`}
            onClick={() => {
              if (
                typeof window === 'undefined' ||
                window.confirm(
                  `清空所有${sessions.length > 0 ? ` ${sessions.length} 条` : ''}会话？此操作不可撤销。`,
                )
              ) {
                onClearAll();
              }
            }}
          >
            清空
          </button>
        ) : null}
      </header>
      <ul>
        {sessions.map((s) => (
          <li
            key={s.id}
            data-active={activeSessionId === s.id ? 'true' : 'false'}
            data-session-id={s.id}
          >
            <button
              type="button"
              className="session-item"
              onClick={() => onSelect(s.id)}
              title={`${s.title}${s.updatedAt ? ` · ${s.updatedAt}` : ''}`}
            >
              <span className="title">{s.title || '新会话'}</span>
              <span className="updated">{formatSessionDate(s.updatedAt)}</span>
            </button>
            {onDelete ? (
              <button
                type="button"
                className="session-item-delete"
                data-testid="session-item-delete"
                aria-label={`删除会话 ${s.title || '新会话'}`}
                title="删除此会话"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(s.id);
                }}
              >
                ×
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </aside>
  );
}
