// ============================================================================
// session/SessionList.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx；v1.83+ 标题更突出 + 日期精简。
// v1.84+ 项目折叠分组：按 workspaceRoot 分组，原生 <details> 折叠。
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
// ============================================================================

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionResultBadge } from '../../store/session-store.ts';
import { HoverTip } from '../overlays/HoverTip.tsx';
import { ProjectGroup } from './ProjectGroup.tsx';
import {
  groupSessionsByProject,
  type ProjectGroup as ProjectGroupData,
  type SidebarSession,
} from './session-grouping.ts';

const EMPTY_RUNNING_SET: ReadonlySet<string> = new Set();

/** §Sidebar-result-badge：无徽标时的空映射（避免每次渲染新建对象） */
const EMPTY_BADGE_MAP: Readonly<Record<string, SessionResultBadge>> = {};

/**
 * §Sidebar-result-badge：徽标种类 → 中文说明（悬浮提示 / aria-label）。
 *   语义："这条会话有结果，你还没看"。
 */
const RESULT_BADGE_LABEL: Readonly<Record<SessionResultBadge, string>> = {
  completed: '已完成',
  failed: '执行失败',
  interrupted: '已中断',
  attention: '待你回答',
};

/** 悬浮提示延迟（ms）。原生 title 在多数平台约 1000ms 才出现，过于迟钝；
 *  这里压到 140ms —— 扫视列表时几乎无感，但移动鼠标路过不会误触发。 */
const HOVER_TIP_DELAY_MS = 140;

/** localStorage key：项目折叠状态持久化 */
const COLLAPSE_STORAGE_KEY = 'zh-sidebar-project-collapse';

export interface SessionListProps {
  sessions: Array<{ id: string; title: string; updatedAt: string; workspaceRoot?: string }>;
  activeSessionId: string | null;
  onSelect(id: string): void;
  onCreate(): void;
  /** §P2-D — 单条删除回调（不传则不显示删除按钮） */
  onDelete?(id: string): void;
  /** §P2-D — 「清空所有」回调（不传则不显示「清空」按钮） */
  onClearAll?(): void;
  /** docs/PLAN-multi-session-parallel P5：并行运行中 sessionId 集合；
   *   渲染侧栏运行中徽标（朱砂小圆点 + 流动光环）。不传视为空集合。 */
  runningIds?: readonly string[];
  /** §Sidebar-result-badge — sessionId → 结果徽标种类。
   *   语义："这条会话有结果，你还没看"。不传视为无徽标。
   *   - 运行中的会话不显示它（呼吸红点已表达状态） */
  resultBadges?: Readonly<Record<string, SessionResultBadge>>;
  /**
   * v1.84+ 项目折叠分组：已注册项目元数据。
   *   传空 / undefined → 降级为扁平列表（向后兼容旧装配 / 测试）。
   */
  workspaceProjects?: readonly {
    root: string;
    name: string;
    lastOpenedAt: string;
    active: boolean;
    missing: boolean;
  }[];
  /** v1.84+ 当前激活项目根路径（null = 无激活项目） */
  activeRoot?: string | null;
  /** v1.84+ 在指定项目下新建会话（hover「+」按钮触发） */
  onCreateInProject?(workspaceRoot: string): void;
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

/**
 * v1.85 时区修正：tooltip 里直接渲染原始 ISO 字面（如 `2026-10-13T10:00:00.000Z`）
 *   对跨时区用户而言会被误读为本地时间。改为 `toLocaleString()`（按当前进程时区 +
 *   locale 输出），与左侧 `formatSessionDate` 的本地化语义一致。
 *   输入无效时返回空串，与 `formatSessionDate` 的容错保持一致。
 */
export function formatFullLocalDateTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString();
}

/**
 * 会话绑定的项目名（目录 basename）。多项目并行时侧栏用它区分上下文。
 *   未绑定（旧数据 / 刚进 draft）→ 空串，调用方决定是否显示占位。
 */
export function sessionProjectLabel(root: string | undefined): string {
  if (!root) return '';
  const parts = root.split(/[\\/]/).filter((p) => p.length > 0);
  return parts[parts.length - 1] ?? root;
}

/**
 * v1.84+ 读取项目折叠状态（localStorage）。
 *   返回 Record<root, boolean>：true = 展开，false = 折叠。
 *   解析失败 → 空对象（全部走默认逻辑）。
 */
function loadCollapseState(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, boolean>;
    }
    return {};
  } catch {
    return {};
  }
}

/** v1.84+ 写入项目折叠状态（localStorage）。 */
function saveCollapseState(state: Record<string, boolean>): void {
  try {
    localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // localStorage 不可用（隐私模式 / 配额满）→ 静默忽略
  }
}

export function SessionList({
  sessions,
  activeSessionId,
  onSelect,
  onCreate,
  onDelete,
  onClearAll,
  runningIds,
  resultBadges,
  workspaceProjects,
  onCreateInProject,
}: SessionListProps): ReactNode {
  /** 待确认删除的会话 id（null = 弹窗关闭） */
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  /** 悬浮提示状态：锚点元素 + 所属会话 id（null = 不显示）。
   *  挂在卡片按钮上（而非删除按钮 / 项目徽标），这些子目标移动到它们自己时
   *  不会触发提示。 */
  const [tip, setTip] = useState<{ anchor: HTMLElement; sessionId: string } | null>(null);
  const tipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** v1.84+ 项目折叠状态（root → 是否展开） */
  const [collapseState, setCollapseState] = useState<Record<string, boolean>>(() => {
    if (typeof window === 'undefined') return {};
    return loadCollapseState();
  });

  /** 关闭提示并停掉尚未到延迟的 pending 定时器 */
  const cancelTip = useCallback((): void => {
    if (tipTimerRef.current !== null) {
      clearTimeout(tipTimerRef.current);
      tipTimerRef.current = null;
    }
    setTip(null);
  }, []);

  const openTip = useCallback((anchor: HTMLElement, sessionId: string): void => {
    if (tipTimerRef.current !== null) clearTimeout(tipTimerRef.current);
    tipTimerRef.current = setTimeout(() => {
      tipTimerRef.current = null;
      setTip({ anchor, sessionId });
    }, HOVER_TIP_DELAY_MS);
  }, []);

  /** 卸载时停掉 pending 定时器，避免 setState 泄漏 */
  useEffect(() => cancelTip, [cancelTip]);

  // docs/PLAN-multi-session-parallel P5：把数组转 Set 让 O(1) 查找，
  //   避免大列表 N² 次线性扫描；与 reducer 自然去重的语义对齐（不依赖引用相等）。
  const runningSet: ReadonlySet<string> = runningIds ? new Set(runningIds) : EMPTY_RUNNING_SET;
  /** §Sidebar-result-badge：结果未读徽标（sessionId → 种类） */
  const badgeMap = resultBadges ?? EMPTY_BADGE_MAP;
  /** 悬浮提示的内容源 */
  const tipSession = tip ? sessions.find((s) => s.id === tip.sessionId) : undefined;
  const tipRunning = tipSession ? runningSet.has(tipSession.id) : false;
  const tipBadge = tipSession ? badgeMap[tipSession.id] : undefined;

  const handleDeleteConfirm = (): void => {
    if (pendingDeleteId !== null && onDelete) {
      onDelete(pendingDeleteId);
    }
    setPendingDeleteId(null);
  };

  const pendingDeleteTitle = pendingDeleteId
    ? sessions.find((s) => s.id === pendingDeleteId)?.title || '新会话'
    : null;

  /** v1.84+ 派生项目分组（纯函数，无项目元数据时返回 null → 降级扁平列表） */
  const grouped = useMemo(
    () =>
      workspaceProjects && workspaceProjects.length > 0
        ? groupSessionsByProject(sessions, workspaceProjects, runningIds)
        : null,
    [sessions, workspaceProjects, runningIds],
  );

  /** v1.84+ 切换项目折叠状态 + 持久化 */
  const handleToggleGroup = useCallback((root: string, open: boolean): void => {
    setCollapseState((prev) => {
      const next = { ...prev, [root]: open };
      saveCollapseState(next);
      return next;
    });
  }, []);

  /** v1.84+ 获取项目展开状态（默认：激活项目展开，非激活折叠，未分组展开） */
  const isGroupExpanded = useCallback(
    (root: string, isActive: boolean): boolean => {
      if (root in collapseState) return collapseState[root] ?? false;
      return isActive; // 默认：激活展开，非激活折叠
    },
    [collapseState],
  );

  /** v1.84+ 渲染单个会话条目（button 透明无框，覆盖整个 li 区域）
   *  compact=true 时去掉项目名 + 日期（组内已有项目头，不重复） */
  const renderSessionItem = useCallback(
    (s: SidebarSession, compact: boolean): ReactNode => {
      const isRunning = runningSet.has(s.id);
      const resultBadge = badgeMap[s.id];
      return (
        <>
          <span className="title">{s.title || '新会话'}</span>
          {!compact ? (
            <span className="session-item-meta">
              {sessionProjectLabel(s.workspaceRoot) !== '' ? (
                <span
                  className="session-item-project"
                  data-testid="session-item-project"
                  data-bound="true"
                >
                  <svg
                    className="session-item-project-lock"
                    width="9"
                    height="9"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-label="已归属"
                    data-testid="session-item-project-lock"
                  >
                    <rect x="3" y="7" width="10" height="7" rx="1" />
                    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
                  </svg>
                  {sessionProjectLabel(s.workspaceRoot)}
                </span>
              ) : null}
              {isRunning ? (
                <span
                  className="session-running-badge"
                  data-testid="session-running-badge"
                  role="img"
                  aria-label="正在生成"
                >
                  <span className="session-running-dot" />
                </span>
              ) : null}
              {!isRunning && resultBadge ? (
                <span
                  className="session-result-badge"
                  data-testid="session-result-badge"
                  data-badge={resultBadge}
                  role="img"
                  aria-label={RESULT_BADGE_LABEL[resultBadge]}
                />
              ) : null}
              <span className="updated">{formatSessionDate(s.updatedAt)}</span>
            </span>
          ) : (
            /* compact 模式：运行态呼吸红点 + 结果徽标 */
            <>
              {isRunning ? (
                <span
                  className="session-running-badge session-running-badge--inline"
                  data-testid="session-running-badge"
                  role="img"
                  aria-label="正在生成"
                >
                  <span className="session-running-dot" />
                </span>
              ) : null}
              {!isRunning && resultBadge ? (
                <span
                  className="session-result-badge session-result-badge--inline"
                  data-testid="session-result-badge"
                  data-badge={resultBadge}
                  role="img"
                  aria-label={RESULT_BADGE_LABEL[resultBadge]}
                />
              ) : null}
            </>
          )}
          {onDelete ? (
            <button
              type="button"
              className="session-item-delete"
              data-testid="session-item-delete"
              aria-label={`删除会话 ${s.title || '新会话'}`}
              title="删除此会话"
              onClick={(e) => {
                e.stopPropagation();
                setPendingDeleteId(s.id);
              }}
            >
              {/* 垃圾桶 SVG 图标（lucide-style 描边款） */}
              <svg
                className="session-item-delete-icon"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M3 6h18" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                <path d="M10 11v6M14 11v6" />
                <path d="M9 6V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V6" opacity="0.5" />
              </svg>
            </button>
          ) : null}
        </>
      );
    },
    [runningSet, badgeMap, onDelete],
  );

  // ─── 分组模式渲染 ──────────────────────────────────────────────────────
  if (grouped) {
    return (
      <aside className="session-list session-list--grouped">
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

        {/* 项目分组 */}
        {grouped.groups.map((g: ProjectGroupData) => (
          <ProjectGroup
            key={g.root}
            group={g}
            expanded={isGroupExpanded(g.root, g.active)}
            activeSessionId={activeSessionId}
            {...(runningIds ? { runningIds } : {})}
            {...(resultBadges ? { resultBadges } : {})}
            onToggle={(open) => handleToggleGroup(g.root, open)}
            onSelectSession={onSelect}
            onHoverSession={openTip}
            onCancelHover={cancelTip}
            renderSession={renderSessionItem}
            {...(onCreateInProject ? { onCreateInProject } : {})}
          />
        ))}

        {/* 未分组（无 workspaceRoot 的会话） */}
        {grouped.ungrouped.sessionCount > 0 ? (
          <div className="zh-project-group zh-project-group--ungrouped">
            <div className="zh-project-group-head zh-project-group-head--static">
              <span className="zh-project-glyph" aria-hidden="true">
                散
              </span>
              <span className="zh-project-name">未分组</span>
              <span className="zh-project-count">{grouped.ungrouped.sessionCount}</span>
            </div>
            <div className="zh-project-group-body">
              <ul className="zh-project-sessions">
                {grouped.ungrouped.sessions.map((s) => {
                  const isRunning = runningSet.has(s.id);
                  return (
                    <li
                      key={s.id}
                      data-session-id={s.id}
                      data-active={activeSessionId === s.id ? 'true' : 'false'}
                      data-running={isRunning ? 'true' : 'false'}
                      className="zh-project-session-row"
                      onClick={() => onSelect(s.id)}
                      onMouseEnter={(e) => openTip(e.currentTarget, s.id)}
                      onMouseLeave={cancelTip}
                      onFocus={(e) => openTip(e.currentTarget, s.id)}
                      onBlur={cancelTip}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelect(s.id);
                        }
                      }}
                    >
                      {renderSessionItem(s, true)}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        ) : null}

        {/* 删除确认弹窗 */}
        {pendingDeleteId !== null ? (
          <div
            className="session-delete-confirm-overlay"
            role="dialog"
            aria-modal="true"
            data-testid="session-delete-confirm"
          >
            <div className="session-delete-confirm-card">
              <h3 className="session-delete-confirm-title">删除会话</h3>
              <p className="session-delete-confirm-desc">
                确定要删除「<strong>{pendingDeleteTitle}</strong>」吗？
                <br />
                删除后无法恢复。
              </p>
              <div className="session-delete-confirm-actions">
                <button
                  type="button"
                  className="zh-ghost"
                  data-testid="session-delete-confirm-cancel"
                  onClick={() => setPendingDeleteId(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="zh-primary"
                  data-testid="session-delete-confirm-ok"
                  onClick={handleDeleteConfirm}
                >
                  确认删除
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* 会话卡片悬浮提示 */}
        <HoverTip anchor={tip?.anchor ?? null} placement="right">
          {tipSession ? (
            <>
              <span className="zh-hover-tip-title">{tipSession.title || '新会话'}</span>
              {tipSession.workspaceRoot ? (
                <span className="zh-hover-tip-meta zh-hover-tip-path">
                  {tipSession.workspaceRoot}
                </span>
              ) : null}
              {formatFullLocalDateTime(tipSession.updatedAt) ? (
                <span className="zh-hover-tip-meta">
                  {formatFullLocalDateTime(tipSession.updatedAt)}
                  {tipRunning ? <span className="zh-hover-tip-running"> · 正在生成</span> : null}
                  {!tipRunning && tipBadge ? (
                    <span className="zh-hover-tip-running"> · {RESULT_BADGE_LABEL[tipBadge]}</span>
                  ) : null}
                </span>
              ) : null}
            </>
          ) : null}
        </HoverTip>
      </aside>
    );
  }

  // ─── 扁平列表模式（向后兼容：无项目元数据时降级） ─────────────────────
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
        {sessions.map((s) => {
          const isRunning = runningSet.has(s.id);
          const resultBadge = badgeMap[s.id];
          return (
            <li
              key={s.id}
              data-active={activeSessionId === s.id ? 'true' : 'false'}
              data-running={isRunning ? 'true' : 'false'}
              data-session-id={s.id}
              onClick={() => onSelect(s.id)}
              onMouseEnter={(e) => openTip(e.currentTarget, s.id)}
              onMouseLeave={cancelTip}
              onFocus={(e) => openTip(e.currentTarget, s.id)}
              onBlur={cancelTip}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect(s.id);
                }
              }}
            >
              <span className="title">{s.title || '新会话'}</span>
              <span className="session-item-meta">
                {sessionProjectLabel(s.workspaceRoot) !== '' ? (
                  <span
                    className="session-item-project"
                    data-testid="session-item-project"
                    data-bound="true"
                  >
                    <svg
                      className="session-item-project-lock"
                      width="9"
                      height="9"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-label="已归属"
                      data-testid="session-item-project-lock"
                    >
                      <rect x="3" y="7" width="10" height="7" rx="1" />
                      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
                    </svg>
                    {sessionProjectLabel(s.workspaceRoot)}
                  </span>
                ) : null}
                {isRunning ? (
                  <span
                    className="session-running-badge"
                    data-testid="session-running-badge"
                    role="img"
                    aria-label="正在生成"
                  >
                    <span className="session-running-dot" />
                  </span>
                ) : null}
                {!isRunning && resultBadge ? (
                  <span
                    className="session-result-badge"
                    data-testid="session-result-badge"
                    data-badge={resultBadge}
                    role="img"
                    aria-label={RESULT_BADGE_LABEL[resultBadge]}
                  />
                ) : null}
                <span className="updated">{formatSessionDate(s.updatedAt)}</span>
              </span>
              {onDelete ? (
                <button
                  type="button"
                  className="session-item-delete"
                  data-testid="session-item-delete"
                  aria-label={`删除会话 ${s.title || '新会话'}`}
                  title="删除此会话"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPendingDeleteId(s.id);
                  }}
                >
                  {/* 垃圾桶 SVG 图标（lucide-style 描边款） */}
                  <svg
                    className="session-item-delete-icon"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M3 6h18" />
                    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                    <path d="M10 11v6M14 11v6" />
                    <path
                      d="M9 6V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V6"
                      opacity="0.5"
                    />
                  </svg>
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>

      {/* 删除确认弹窗 */}
      {pendingDeleteId !== null ? (
        <div
          className="session-delete-confirm-overlay"
          role="dialog"
          aria-modal="true"
          data-testid="session-delete-confirm"
        >
          <div className="session-delete-confirm-card">
            <h3 className="session-delete-confirm-title">删除会话</h3>
            <p className="session-delete-confirm-desc">
              确定要删除「<strong>{pendingDeleteTitle}</strong>」吗？
              <br />
              删除后无法恢复。
            </p>
            <div className="session-delete-confirm-actions">
              <button
                type="button"
                className="zh-ghost"
                data-testid="session-delete-confirm-cancel"
                onClick={() => setPendingDeleteId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="zh-primary"
                data-testid="session-delete-confirm-ok"
                onClick={handleDeleteConfirm}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 会话卡片悬浮提示 */}
      <HoverTip anchor={tip?.anchor ?? null} placement="right">
        {tipSession ? (
          <>
            <span className="zh-hover-tip-title">{tipSession.title || '新会话'}</span>
            {tipSession.workspaceRoot ? (
              <span className="zh-hover-tip-meta zh-hover-tip-path">
                {tipSession.workspaceRoot}
              </span>
            ) : null}
            {formatFullLocalDateTime(tipSession.updatedAt) ? (
              <span className="zh-hover-tip-meta">
                {formatFullLocalDateTime(tipSession.updatedAt)}
                {tipRunning ? <span className="zh-hover-tip-running"> ﾷ 正在生成</span> : null}
                {!tipRunning && tipBadge ? (
                  <span className="zh-hover-tip-running"> · {RESULT_BADGE_LABEL[tipBadge]}</span>
                ) : null}
              </span>
            ) : null}
          </>
        ) : null}
      </HoverTip>
    </aside>
  );
}
