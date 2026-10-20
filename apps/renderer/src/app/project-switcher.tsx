// ============================================================================
// app/project-switcher.tsx — 顶栏「项目」切换器
//
//  交互：
//    - 顶栏常驻一枚「目」印 + 当前项目名；点击展开项目清单（下拉）
//    - 清单内每项：项目名 + 绝对路径；当前项朱砂点标记；缺失目录置灰并提示
//    - 底部「选择目录…」调主进程 dialog；hover 项目行右侧出现「移除」印
//    - 纯展示组件：所有 IPC 调用由 caller（AppPropsBootstrap）注入
//
//  视觉：沿用 zh 体系（玄夜底 / 朱砂瞳 / 铜金边 / 素宣字 / 宋体标题）
// ============================================================================
import { type ReactNode, useEffect, useRef, useState } from 'react';

export interface WorkspaceProjectItem {
  root: string;
  name: string;
  lastOpenedAt: string;
  active: boolean;
  missing: boolean;
}

export interface ProjectSwitcherProps {
  activeRoot: string | null;
  projects: readonly WorkspaceProjectItem[];
  busy: boolean;
  error: string | null;
  /**
   * 'session' = 有活动会话，选择目录 = 绑定到该会话；
   * 'draft'   = 尚未建会话，选择目录 = 下一个新会话的默认目录。
   */
  context?: 'session' | 'draft';
  onPick(): void;
  onOpen(root: string): void;
  onRemove(root: string): void;
}

export function ProjectSwitcher(props: ProjectSwitcherProps): ReactNode {
  const [open, setOpen] = useState<boolean>(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const active =
    props.projects.find((p) => p.active) ??
    props.projects.find((p) => p.root === props.activeRoot) ??
    null;
  const label = active?.name ?? '未绑定项目';
  const context = props.context ?? 'draft';

  // 点击面板外部 / Esc 关闭（标题栏是 drag 区，必须显式监听）
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e: MouseEvent): void => {
      const el = rootRef.current;
      if (el && e.target instanceof Node && !el.contains(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div
      className="zh-project"
      ref={rootRef}
      data-open={open ? 'true' : 'false'}
      data-context={context}
    >
      <button
        type="button"
        className="zh-project-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          props.activeRoot
            ? `${context === 'session' ? '当前会话目录' : '新会话默认目录'}：${props.activeRoot}`
            : '尚未绑定项目目录'
        }
        data-testid="zh-project-trigger"
      >
        <span className="zh-project-glyph" aria-hidden="true">
          目
        </span>
        {context === 'draft' ? (
          <span className="zh-project-draft" title="尚未创建会话，绑定将作为新会话的目录">
            新
          </span>
        ) : null}
        <span className="zh-project-name" data-testid="zh-project-name">
          {label}
        </span>
        <span className="zh-project-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open ? (
        <ProjectMenu
          {...(props.activeRoot !== null ? { activeRoot: props.activeRoot } : {})}
          projects={props.projects}
          busy={props.busy}
          error={props.error}
          context={context}
          onPick={() => {
            props.onPick();
          }}
          onOpen={(root) => {
            props.onOpen(root);
            setOpen(false);
          }}
          onRemove={(root) => {
            props.onRemove(root);
          }}
        />
      ) : null}
    </div>
  );
}

export interface ProjectMenuProps {
  activeRoot?: string | null;
  projects: readonly WorkspaceProjectItem[];
  busy: boolean;
  error: string | null;
  context?: 'session' | 'draft';
  onPick(): void;
  onOpen(root: string): void;
  onRemove(root: string): void;
}

/**
 * 下拉面板本体（从 switcher 拆出，便于 SSR 单测直接渲染 open 态）。
 */
export function ProjectMenu(props: ProjectMenuProps): ReactNode {
  const context = props.context ?? 'draft';
  const scopeLabel = context === 'session' ? '当前会话' : '新会话';
  return (
    <div
      className="zh-project-menu"
      role="menu"
      data-testid="zh-project-menu"
      data-context={context}
    >
      <header className="zh-project-menu-head">
        <span className="zh-project-menu-eyebrow">项目 · {scopeLabel}</span>
        <span className="zh-project-menu-count">{props.projects.length}</span>
      </header>

      {props.error ? (
        <p className="zh-project-error" data-testid="zh-project-error">
          {props.error}
        </p>
      ) : null}

      {props.projects.length === 0 ? (
        <p className="zh-project-empty" data-testid="zh-project-empty">
          尚未绑定项目。选择目录后，工具与命令都会以它为工作根。
        </p>
      ) : (
        <ul className="zh-project-list">
          {props.projects.map((p) => (
            <li key={p.root}>
              <button
                type="button"
                className="zh-project-item"
                data-active={p.active ? 'true' : 'false'}
                data-missing={p.missing ? 'true' : 'false'}
                disabled={props.busy || p.missing}
                onClick={() => {
                  if (!p.active && !p.missing) props.onOpen(p.root);
                }}
                title={
                  p.missing
                    ? `目录不存在：${p.root}`
                    : `${context === 'session' ? '绑定到当前会话' : '用作新会话目录'}：${p.root}`
                }
                data-testid="zh-project-item"
              >
                <span className="zh-project-item-mark" aria-hidden="true">
                  {p.active ? '●' : p.missing ? '×' : '○'}
                </span>
                <span className="zh-project-item-text">
                  <span className="zh-project-item-name">{p.name}</span>
                  <span className="zh-project-item-path">{p.root}</span>
                </span>
              </button>
              <button
                type="button"
                className="zh-project-item-remove"
                aria-label={`移除项目 ${p.name}`}
                title="从列表移除（不会删除磁盘目录）"
                disabled={props.busy}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onRemove(p.root);
                }}
                data-testid="zh-project-remove"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}

      <footer className="zh-project-actions">
        <button
          type="button"
          className="zh-project-pick"
          disabled={props.busy}
          onClick={() => {
            props.onPick();
          }}
          data-testid="zh-project-pick"
        >
          <span className="zh-project-pick-glyph" aria-hidden="true">
            ＋
          </span>
          <span>{props.busy ? '绑定中…' : '选择目录…'}</span>
        </button>
        <p className="zh-project-hint">
          {context === 'session'
            ? '切换后立即作用于当前会话；运行中的会话需等本轮结束'
            : '绑定后新会话默认在此目录下开发'}
        </p>
      </footer>
    </div>
  );
}
