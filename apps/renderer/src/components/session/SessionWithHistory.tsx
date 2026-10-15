// ============================================================================
// session/SessionWithHistory.tsx
//
// v1.83+ 阶段 C：左栏合并"活跃会话 + 会话历史"
// ----------------------------------------------------------------------------
// 设计动机：
//   - 原 ZhLeftSidebar 把 5 个 panel 塞进 216px tab，左下"挤"。
//   - 5 panel 中 "会话" 与 "历史" 是同一对象（session）的两种视图，重复切 tab 成本高。
//   - 合并为左栏的单列堆叠："活跃" + "历史" 两个 label 段，共享滚动容器；
//     既保留 SessionList 的高对比紧凑布局，也保留 SessionHistoryPanel 的
//     搜索/标签/归档/导出能力。
//
// 不动 call flow：
//   - AppProps 不变；onSelectSession / onCreateSession / onExportHistorySession
//     / onArchiveToggleHistorySession / ... 等所有 callback 仍由 caller 注入。
//   - 内部直接把 SessionList 和 SessionHistoryPanel 摆在一起，不做数据融合。
//   - SessionList 测试断言（className `session-list`）保持命中。
// ============================================================================

import { type ReactNode, useState } from 'react';
import { SessionHistoryPanel } from '../../app/session-history.tsx';
import type { useSessionHistoryPanelProps } from '../../hooks/panels/use-session-history-panel-props.ts';
import type { AppProps } from '../../main.tsx';
import { SessionList } from './SessionList.tsx';

export interface SessionWithHistoryProps {
  /** active session 元数据（来自 AppProps.sessions） */
  sessions: AppProps['sessions'];
  activeSessionId: string | null;
  /** caller 注入：选 / 新建活跃会话 */
  onSelectSession(id: string): void;
  onCreateSession(): void;
  /** §P2-D — 单条 / 全清删除（不传则 SessionList 不显示删除按钮） */
  onDeleteSession?: ((id: string) => void) | undefined;
  onClearAllSessions?: (() => void) | undefined;
  /** §19 M5-09 / ADR-0046：历史域 hook 的产物（已在 App 层用 useSessionHistoryPanelProps 算好） */
  historyPanelProps: ReturnType<typeof useSessionHistoryPanelProps>;
  /**
   * 紧凑模式下默认折叠历史段（避免 52px 宽左栏里历史区被挤出滚动条）。
   *  - wide（默认）: 始终展开
   *  - compact/narrow: 默认折叠，用户可点击展开
   */
  density?: 'wide' | 'compact' | 'narrow';
}

export function SessionWithHistory(props: SessionWithHistoryProps): ReactNode {
  const density = props.density ?? 'wide';
  return (
    <div className="zh-session-with-history" data-density={density}>
      <SessionListSection
        sessions={props.sessions}
        activeSessionId={props.activeSessionId}
        onSelectSession={props.onSelectSession}
        onCreateSession={props.onCreateSession}
        onDeleteSession={props.onDeleteSession}
        onClearAllSessions={props.onClearAllSessions}
      />
      <SessionHistorySection
        historyPanelProps={props.historyPanelProps}
        defaultOpen={density === 'wide'}
      />
    </div>
  );
}

function SessionListSection(props: {
  sessions: AppProps['sessions'];
  activeSessionId: string | null;
  onSelectSession(id: string): void;
  onCreateSession(): void;
  onDeleteSession?: ((id: string) => void) | undefined;
  onClearAllSessions?: (() => void) | undefined;
}): ReactNode {
  return (
    <section className="zh-session-active" data-testid="zh-session-active">
      <header className="zh-session-section-head">
        <span className="zh-session-section-title">活跃 · Active</span>
        <button
          type="button"
          className="zh-session-section-create"
          onClick={props.onCreateSession}
          data-testid="zh-session-create"
          aria-label="新建会话"
        >
          + 新建
        </button>
      </header>
      <SessionList
        sessions={props.sessions}
        activeSessionId={props.activeSessionId}
        onSelect={props.onSelectSession}
        onCreate={props.onCreateSession}
        {...(props.onDeleteSession ? { onDelete: props.onDeleteSession } : {})}
        {...(props.onClearAllSessions ? { onClearAll: props.onClearAllSessions } : {})}
      />
    </section>
  );
}

function SessionHistorySection(props: {
  historyPanelProps: ReturnType<typeof useSessionHistoryPanelProps>;
  defaultOpen: boolean;
}): ReactNode {
  // useState 的 lazy initializer 与 prop 保持一致，避免 SSR 期间 hydration mismatch。
  // （即使本组件目前不在 SSR 路径上写，也保持习惯以防回归。）
  const [open, setOpen] = useState<boolean>(() => props.defaultOpen);
  // 没传历史域回调 → historyPanelProps.visible = false → SessionHistoryPanel 渲染 null
  // 此时整个 section 显示"无历史"提示，但仍保留折叠条方便未来接入。
  const hasHistory = props.historyPanelProps.visible === true;
  return (
    <section
      className="zh-session-history-section"
      data-testid="zh-session-history-section"
      data-open={open}
    >
      <header className="zh-session-section-head">
        <button
          type="button"
          className="zh-session-section-toggle"
          onClick={() => setOpen((v) => !v)}
          data-testid="zh-session-history-toggle"
          aria-expanded={open}
        >
          <span className="zh-session-section-title">历史 · History</span>
          <span className="zh-session-section-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>
      </header>
      {open ? (
        hasHistory ? (
          <div className="zh-session-history-wrap">
            <SessionHistoryPanel {...props.historyPanelProps} />
          </div>
        ) : (
          <p className="zh-session-section-empty" data-testid="zh-session-history-empty">
            历史域未启用（需提供 onExportHistorySession 等回调）
          </p>
        )
      ) : null}
    </section>
  );
}
