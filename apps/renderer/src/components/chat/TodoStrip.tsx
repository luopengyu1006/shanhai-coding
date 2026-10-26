// ============================================================================
// chat/TodoStrip.tsx
// P2-9：把工作记忆里的 todo 清单显示在输入框上方。
//   数据来自 `todo.updated` AgentEvent（store.todosBySession → AppProps.todos），
//   会话恢复时由 `shanhai.session.todos` 拉一次快照补齐。
//   纯展示组件：空清单返回 null；不接任何 IPC / 副作用。
// ============================================================================

import type { TodoListItem } from '@shanhai/contracts';
import { formatTodoProgress, tallyTodoProgress } from '@shanhai/contracts';
import { type ReactNode, useState } from 'react';

export interface TodoStripProps {
  items: readonly TodoListItem[];
  /** 折叠状态下最多展示多少条待办（超出折叠为「另有 N 条」）。缺省 6。 */
  maxVisible?: number;
}

const PRIORITY_LABEL: Record<TodoListItem['priority'], string> = {
  high: '高',
  medium: '中',
  low: '低',
};

const STATUS_MARK: Record<TodoListItem['status'], string> = {
  in_progress: '~',
  pending: '·',
  completed: '✓',
  cancelled: '×',
};

export function TodoStrip({ items, maxVisible = 6 }: TodoStripProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;

  const active = items.filter((t) => t.status === 'in_progress' || t.status === 'pending');
  const inProgress = active.filter((t) => t.status === 'in_progress');
  const pending = active.filter((t) => t.status === 'pending');

  // 与注入视图同序：进行中在前，其余保持 store 顺序（store 侧已按 position 排序）
  const ordered = [...inProgress, ...pending];
  const visible = ordered.slice(0, expanded ? ordered.length : Math.max(0, maxVisible));
  const hidden = ordered.length - visible.length;
  const statsText = formatTodoProgress(tallyTodoProgress(items));

  return (
    <section className="todo-strip" aria-label="任务清单">
      <div className="todo-strip-head">
        <span className="todo-strip-title">任务</span>
        <span className="todo-strip-stat">{statsText}</span>
      </div>
      {visible.length > 0 ? (
        <ul className="todo-strip-list">
          {visible.map((t) => (
            <li key={t.id} className="todo-strip-item" data-status={t.status}>
              <span className="todo-strip-mark" aria-hidden="true">
                {STATUS_MARK[t.status]}
              </span>
              <span className="todo-strip-text">{t.content}</span>
              <span className="todo-strip-priority" data-priority={t.priority}>
                {PRIORITY_LABEL[t.priority]}
              </span>
            </li>
          ))}
          {hidden > 0 ? <li className="todo-strip-more">…另有 {hidden} 条</li> : null}
        </ul>
      ) : (
        <div className="todo-strip-empty">没有进行中的任务</div>
      )}
      {ordered.length > maxVisible ? (
        <button
          type="button"
          className="todo-strip-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起' : '展开全部'}
        </button>
      ) : null}
    </section>
  );
}
