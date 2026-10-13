// ============================================================================
// session/SessionList.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 304-309,311-340）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import type { ReactNode } from 'react';

export interface SessionListProps {
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
  activeSessionId: string | null;
  onSelect(id: string): void;
  onCreate(): void;
}

export function SessionList({
  sessions,
  activeSessionId,
  onSelect,
  onCreate,
}: SessionListProps): ReactNode {
  return (
    <aside className="session-list">
      <header>
        <button type="button" onClick={onCreate}>
          + 新建会话
        </button>
      </header>
      <ul>
        {sessions.map((s) => (
          <li
            key={s.id}
            data-active={activeSessionId === s.id ? 'true' : 'false'}
            data-session-id={s.id}
          >
            <button type="button" className="session-item" onClick={() => onSelect(s.id)}>
              <span className="title">{s.title}</span>
              <span className="updated">{s.updatedAt}</span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}
