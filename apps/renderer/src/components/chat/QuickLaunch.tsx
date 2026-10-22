// ============================================================================
// components/chat/QuickLaunch.tsx — 砚台左下「快捷印」
//
//   交互：
//     - 「令」印：在当前工作根打开系统终端（cmd.exe / Terminal.app）
//     - 「径」印：在资源管理器打开同一目录
//     - 不展示目录文字；完整路径只在 hover tooltip 里出现
//     - 未绑定 / busy 时两个入口禁用，不弹错
//     - 打开失败由 caller 注入 error，在签条上方浮出朱砂提示（aria-live）
//
//   纯展示组件：IPC 调用由 caller（AppPropsBootstrap）注入。
// ============================================================================
import type { ReactNode } from 'react';

export interface QuickLaunchProps {
  /** 当前会话 / draft 的工作根；null = 尚未绑定，入口禁用 */
  workspaceRoot: string | null;
  busy?: boolean;
  /** 打开失败提示（caller 负责超时清除） */
  error?: string | null;
  onOpenTerminal?(root: string): void;
  onRevealWorkspace?(root: string): void;
}

export function QuickLaunch(props: QuickLaunchProps): ReactNode {
  const root = props.workspaceRoot;
  const ready = typeof root === 'string' && root.length > 0;
  const disabled = !ready || props.busy === true;
  const hint = ready ? root : '尚未绑定工作目录';

  return (
    <div className="zh-quick-launch" data-ready={ready ? 'true' : 'false'}>
      <button
        type="button"
        className="zh-quick-btn"
        data-action="terminal"
        disabled={disabled}
        title={ready ? `打开终端\n${hint}` : hint}
        aria-label="在工作目录打开终端"
        onClick={() => {
          if (ready) props.onOpenTerminal?.(root);
        }}
      >
        令
      </button>
      <button
        type="button"
        className="zh-quick-btn"
        data-action="reveal"
        disabled={disabled}
        title={ready ? `在资源管理器中打开\n${hint}` : hint}
        aria-label="在资源管理器中打开工作目录"
        onClick={() => {
          if (ready) props.onRevealWorkspace?.(root);
        }}
      >
        径
      </button>
      {props.error ? (
        <span className="zh-quick-error" role="status">
          {props.error}
        </span>
      ) : null}
    </div>
  );
}
