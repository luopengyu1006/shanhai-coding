// ============================================================================
// overlays/SettingsDialog.tsx
//
// v1.83+ 阶段 C：合并 MCP 服务器 / 权限规则 / Skills 为一个"工具与权限"设置弹窗
// ----------------------------------------------------------------------------
// 设计动机：
//   - 三个 panel 都是"系统级配置"，与当前 session 弱耦合，访问频率低；
//     长期挂在视野里浪费右栏 260px。
//   - 合并为独立弹窗（中央模态卡片，720px 宽）：
//       · MCP 服务器（§19 M4-04 / ADR-0062）
//       · 权限规则（§19 M5-16 / ADR-0045）
//       · Skills 目录（§19 M4-09 / ADR-0052，原右栏内容迁入）
//   - 概念上等同 Electron BrowserWindow 新窗（用户需求 §v1.83 的"独立设置"）；
//     v1 阶段用 renderer 内 modal overlay 实现，不动 desktop 主进程 → 符合
//     "不要动现在的调用流程逻辑"。
//   - 后续可平移：将 SettingsDialog 整体塞进一个新 BrowserWindow（preload 复用，
//     IPC channel 不变），仅需在 desktop 主进程加一个"openSettings" handler。
//
// 不动 call flow：
//   - 三个 hook（useMcpSettingsPanelProps / usePermissionRulesPanelProps /
//     useSkillsCatalogPanelProps）输出形态与原 panel 一致；内部直接 mount 对应 panel。
//   - 弹窗关闭时（display:none）所有 panel 仍 mount，IPC 订阅与表单状态保留。
//   - AppProps 不变；不新增 IPC 通道。
// ============================================================================

import type { ReactNode } from 'react';
import { McpSettingsPanel } from '../../app/mcp-settings-panel.tsx';
import { PermissionRulesPanel } from '../../app/permission-rules.tsx';
import { SkillsCatalogPanel } from '../../app/skills-catalog.tsx';
import type { useMcpSettingsPanelProps } from '../../hooks/panels/use-mcp-settings-panel-props.ts';
import type { usePermissionRulesPanelProps } from '../../hooks/panels/use-permission-rules-panel-props.ts';
import type { useSkillsCatalogPanelProps } from '../../hooks/panels/use-skills-catalog-panel-props.ts';

/** 设置弹窗三个 tab 之一 */
export type SettingsTab = 'mcp' | 'permission' | 'skills';

const TAB_LABELS: ReadonlyArray<{ key: SettingsTab; label: string; sub: string }> = [
  { key: 'mcp', label: 'MCP', sub: '服务器' },
  { key: 'permission', label: '权限', sub: '规则' },
  { key: 'skills', label: 'Skills', sub: '技能目录' },
];

export interface SettingsDialogProps {
  /** 弹窗开关（由 App 顶层 useState 控制） */
  open: boolean;
  /** 当前激活的 tab */
  tab: SettingsTab;
  onTabChange(next: SettingsTab): void;
  /** 关闭回调（点 backdrop / × 按钮 / Esc 键） */
  onClose(): void;
  /** 三个 panel hook 产物 */
  mcpSettingsPanelProps: ReturnType<typeof useMcpSettingsPanelProps>;
  permissionPanelProps: ReturnType<typeof usePermissionRulesPanelProps>;
  skillsPanelProps: ReturnType<typeof useSkillsCatalogPanelProps>;
}

export function SettingsDialog(props: SettingsDialogProps): ReactNode {
  // 始终 mount，关闭时 display:none —— 保留三个 panel 的 IPC 订阅、状态、表单。
  return (
    <div
      className="zh-settings-dialog"
      data-open={props.open}
      data-testid="zh-settings-dialog"
      aria-hidden={!props.open}
    >
      <button
        type="button"
        className="zh-settings-backdrop"
        aria-label="关闭设置"
        onClick={props.open ? props.onClose : undefined}
        onKeyDown={(e) => {
          if (props.open && e.key === 'Escape') {
            props.onClose();
          }
        }}
        data-testid="zh-settings-dialog-backdrop"
      />
      <div
        className="zh-settings-card"
        role="dialog"
        aria-label="设置"
        aria-modal="true"
        data-testid="zh-settings-dialog-card"
      >
        <header className="zh-settings-head">
          <h2 className="zh-settings-title">设置 · Settings</h2>
          <button
            type="button"
            className="zh-settings-close"
            onClick={props.onClose}
            data-testid="zh-settings-dialog-close"
            aria-label="关闭设置"
            title="关闭"
          >
            ×
          </button>
        </header>
        <div className="zh-settings-tabs" role="tablist" aria-label="设置分类">
          {TAB_LABELS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={props.tab === t.key}
              data-testid={`zh-settings-tab-${t.key}`}
              data-active={props.tab === t.key}
              className="zh-settings-tab"
              onClick={() => props.onTabChange(t.key)}
            >
              <span className="zh-settings-tab-label">{t.label}</span>
              <span className="zh-settings-tab-sub">{t.sub}</span>
            </button>
          ))}
        </div>
        <div className="zh-settings-body">
          {/* 三个 panel 同时 mount，仅切换可见性（保留各自 IPC / 滚动位置 / 表单）。 */}
          <div
            className="zh-settings-pane"
            data-tab="mcp"
            data-active={props.tab === 'mcp'}
            hidden={props.tab !== 'mcp'}
          >
            {props.mcpSettingsPanelProps.visible ? (
              <McpSettingsPanel {...props.mcpSettingsPanelProps} />
            ) : (
              <PaneEmpty domain="MCP" />
            )}
          </div>
          <div
            className="zh-settings-pane"
            data-tab="permission"
            data-active={props.tab === 'permission'}
            hidden={props.tab !== 'permission'}
          >
            {props.permissionPanelProps.visible ? (
              <PermissionRulesPanel {...props.permissionPanelProps} />
            ) : (
              <PaneEmpty domain="权限规则" />
            )}
          </div>
          <div
            className="zh-settings-pane"
            data-tab="skills"
            data-active={props.tab === 'skills'}
            hidden={props.tab !== 'skills'}
          >
            {props.skillsPanelProps.visible ? (
              <SkillsCatalogPanel {...props.skillsPanelProps} />
            ) : (
              <PaneEmpty domain="Skills" />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function PaneEmpty(props: { domain: string }): ReactNode {
  return (
    <p className="zh-settings-empty" data-testid={`zh-settings-empty-${props.domain}`}>
      {props.domain} 域未启用（需提供对应回调）
    </p>
  );
}
