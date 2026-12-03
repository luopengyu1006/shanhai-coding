// ============================================================================
// session/ProjectGroup.tsx — 侧栏单个项目折叠块
//
//  用原生 <details>/<summary> 实现折叠（与项目现有 7+ 处折叠一致）
//  受控 open：defaultOpen 由调用方传入，onToggle 回调更新折叠状态
// ============================================================================

import type { ReactNode } from 'react';
import type { ProjectGroup as ProjectGroupData } from './session-grouping.ts';

export type SessionResultBadge = 'completed' | 'failed' | 'interrupted' | 'attention';

export interface ProjectGroupProps {
  group: ProjectGroupData;
  /** 是否展开 */
  expanded: boolean;
  /** 当前激活会话 id（用于 li data-active 高亮） */
  activeSessionId: string | null;
  /** 运行中会话 id 集合（用于 li data-running） */
  runningIds?: readonly string[];
  /** 结果未读徽标（sessionId → 种类，用于项目行绿点 + 会话行徽标） */
  resultBadges?: Readonly<Record<string, SessionResultBadge>>;
  /** 折叠/展开切换回调 */
  onToggle(open: boolean): void;
  /** 选中会话（li 点击） */
  onSelectSession(id: string): void;
  /** 悬浮提示打开（li mouseenter） */
  onHoverSession(anchor: HTMLElement, sessionId: string): void;
  /** 悬浮提示关闭（li mouseleave / blur） */
  onCancelHover(): void;
  /** 渲染单个会话条目（内容直接放在 li 内，点击由 li 处理） */
  renderSession(session: ProjectGroupData['sessions'][number], compact: boolean): ReactNode;
  /** 在此项目下新建会话（不传则不显示「+」按钮） */
  onCreateInProject?(workspaceRoot: string): void;
}

export function ProjectGroup({
  group,
  expanded,
  activeSessionId,
  runningIds,
  resultBadges,
  onToggle,
  onSelectSession,
  onHoverSession,
  onCancelHover,
  renderSession,
  onCreateInProject,
}: ProjectGroupProps): ReactNode {
  const groupHasRunning =
    runningIds != null && group.sessions.some((s) => runningIds.includes(s.id));
  const groupHasUnread =
    resultBadges != null && group.sessions.some((s) => resultBadges[s.id] != null);
  return (
    <details
      className="zh-project-group"
      data-project-root={group.root}
      data-active={group.active ? 'true' : 'false'}
      data-missing={group.missing ? 'true' : 'false'}
      data-expanded={expanded ? 'true' : 'false'}
      open
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: summary 在 details 内天然可交互，此处接管 toggle 做 CSS 动画 */}
      <summary
        className="zh-project-group-head"
        onClick={(e) => {
          e.preventDefault();
          onToggle(!expanded);
        }}
      >
        <span className="zh-project-caret" aria-hidden="true">
          ▾
        </span>
        <span className="zh-project-glyph" aria-hidden="true">
          目
        </span>
        <span className="zh-project-name" title={group.root}>
          {group.name}
        </span>
        <span className="zh-project-tail">
          {onCreateInProject && !group.missing ? (
            <button
              type="button"
              className="zh-project-add"
              data-testid="zh-project-add"
              aria-label={`在 ${group.name} 下新建会话`}
              title="在此项目下新建会话"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onCreateInProject(group.root);
              }}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <line x1="8" y1="3" x2="8" y2="13" />
                <line x1="3" y1="8" x2="13" y2="8" />
              </svg>
            </button>
          ) : null}
          {groupHasRunning ? (
            <span
              className="zh-project-running-badge"
              data-testid="zh-project-running-badge"
              role="img"
              aria-label="有会话正在运行"
            >
              <span className="zh-project-running-dot" />
            </span>
          ) : null}
          {!groupHasRunning && groupHasUnread ? (
            <span
              className="zh-project-done-badge"
              data-testid="zh-project-done-badge"
              role="img"
              aria-label="有未读结果"
            />
          ) : null}
          <span className="zh-project-count">{group.sessionCount}</span>
        </span>
      </summary>
      <div className="zh-project-group-body">
        {group.sessions.length > 0 ? (
          <ul className="zh-project-sessions">
            {group.sessions.map((s) => {
              const isRunning = runningIds?.includes(s.id) ?? false;
              return (
                <li
                  key={s.id}
                  data-session-id={s.id}
                  data-active={activeSessionId === s.id ? 'true' : 'false'}
                  data-running={isRunning ? 'true' : 'false'}
                  className="zh-project-session-row"
                  onClick={() => onSelectSession(s.id)}
                  onMouseEnter={(e) => onHoverSession(e.currentTarget, s.id)}
                  onMouseLeave={onCancelHover}
                  onFocus={(e) => onHoverSession(e.currentTarget, s.id)}
                  onBlur={onCancelHover}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectSession(s.id);
                    }
                  }}
                >
                  {renderSession(s, true)}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="zh-project-empty-hint">暂无会话</p>
        )}
      </div>
    </details>
  );
}
