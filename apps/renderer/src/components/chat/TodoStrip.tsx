// ============================================================================
// chat/TodoStrip.tsx
// P2-9：把工作记忆里的 todo 清单显示在输入框上方。
//   数据来自 `todo.updated` AgentEvent（store.todosBySession → AppProps.todos），
//   会话恢复时由 `shanhai.session.todos` 拉一次快照补齐。
//
//   展示策略（贴合山海「少即是多」的砚台风格）：
//     * 折叠：只展示 in_progress（当前正在做的事），其余只在统计里出现；
//     * 展开：展示全部状态（进行中 → 待办 → 已完成 → 已取消），列表限高内部滚动；
//     * 空清单返回 null；不接任何 IPC / 副作用。
// ============================================================================

import type { TodoListItem } from '@shanhai/contracts';
import { formatTodoProgress, tallyTodoProgress } from '@shanhai/contracts';
import { type ReactNode, useState } from 'react';

export interface TodoStripProps {
  items: readonly TodoListItem[];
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

/** 展开后的分组顺序：正在做 → 待办 → 已完成 → 已取消。 */
const STATUS_ORDER: Record<TodoListItem['status'], number> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
  cancelled: 3,
};

export function TodoStrip({ items }: TodoStripProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;

  const ordered = [...items].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  const inProgress = ordered.filter((t) => t.status === 'in_progress');
  const pending = ordered.filter((t) => t.status === 'pending');
  // 折叠态只给「当前正在做 + 接下来 2 项」，与注入视图一致：
  //   任务条不再一次性铺满整张清单，模型/用户都聚焦在下一步。
  const collapsedVisible = [...inProgress, ...pending].slice(0, 3);
  const visible = expanded ? ordered : collapsedVisible;
  const canExpand = items.length > collapsedVisible.length;
  const statsText = formatTodoProgress(tallyTodoProgress(items));

  return (
    <section
      className="todo-strip"
      aria-label="任务清单"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="todo-strip-head">
        <span className="todo-strip-title">任务</span>
        <span className="todo-strip-stat">{statsText}</span>
        {canExpand ? (
          <button
            type="button"
            className="todo-strip-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : '展开全部'}
          </button>
        ) : null}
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
        </ul>
      ) : (
        <div className="todo-strip-empty">暂无待办任务</div>
      )}
    </section>
  );
}
