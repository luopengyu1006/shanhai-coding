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
//       · §Dashboard-v2-relocate：用量统计（DashboardV2 4 个聚合卡片 + refresh/scope）
//         —— 全局 / 跨 session 数据，与"设置"语义一致；不再放右栏（与 session 无强绑定）
//   - 概念上等同 Electron BrowserWindow 新窗（用户需求 §v1.83 的"独立设置"）；
//     v1 阶段用 renderer 内 modal overlay 实现，不动 desktop 主进程 → 符合
//     "不要动现在的调用流程逻辑"。
//   - 后续可平移：将 SettingsDialog 整体塞进一个新 BrowserWindow（preload 复用，
//     IPC channel 不变），仅需在 desktop 主进程加一个"openSettings" handler。
//
// 不动 call flow：
//   - 四个 hook（useMcpSettingsPanelProps / usePermissionRulesPanelProps /
//     useSkillsCatalogPanelProps / useDashboardPanelProps）输出形态与原 panel 一致；
//     内部直接 mount 对应 panel。
//   - 弹窗关闭时（display:none）所有 panel 仍 mount，IPC 订阅与表单状态保留。
//   - AppProps 不变；不新增 IPC 通道。
// ============================================================================

import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DashboardV2 } from '../../app/dashboard-v2.tsx';
import { McpSettingsPanel } from '../../app/mcp-settings-panel.tsx';
import { MemorySettingsPanel } from '../../app/memory-settings-panel.tsx';
import { ModelsSettingsPanel } from '../../app/models-settings-panel.tsx';
import { PermissionRulesPanel } from '../../app/permission-rules.tsx';
import { RemoteSettingsPanel } from '../../app/remote-settings-panel.tsx';
import { SkillsCatalogPanel } from '../../app/skills-catalog.tsx';
import type { useDashboardPanelProps } from '../../hooks/panels/use-dashboard-panel-props.ts';
import type { useMcpSettingsPanelProps } from '../../hooks/panels/use-mcp-settings-panel-props.ts';
import type { usePermissionRulesPanelProps } from '../../hooks/panels/use-permission-rules-panel-props.ts';
import type { useSkillsCatalogPanelProps } from '../../hooks/panels/use-skills-catalog-panel-props.ts';
import { SkinPanel } from '../skin/SkinPanel.tsx';

/** 设置弹窗 tab 之一 */
export type SettingsTab =
  | 'mcp'
  | 'permission'
  | 'skills'
  | 'usage'
  | 'memory'
  | 'models'
  | 'remote'
  | 'skin';

const TAB_LABELS: ReadonlyArray<{ key: SettingsTab; label: string; sub: string }> = [
  { key: 'mcp', label: 'MCP', sub: '服务器' },
  { key: 'permission', label: '权限', sub: '规则' },
  { key: 'skills', label: 'Skills', sub: '技能目录' },
  { key: 'usage', label: '用量', sub: '费用统计' },
  { key: 'memory', label: '记忆', sub: '设置与列表' },
  // §19 M5+ / v1.92+ Models-rescue：LLM 模型管理 tab
  { key: 'models', label: '模型', sub: 'LLM 配置' },
  // §remote-settings：飞书机器人 + 手机远程处理
  { key: 'remote', label: '飞书', sub: '远程控制' },
  { key: 'skin', label: '皮肤', sub: '配色管理' },
];

export interface SettingsDialogProps {
  /** 弹窗开关（由 App 顶层 useState 控制） */
  open: boolean;
  /** 当前激活的 tab */
  tab: SettingsTab;
  onTabChange(next: SettingsTab): void;
  /** 关闭回调（点 backdrop / × 按钮 / Esc 键） */
  onClose(): void;
  /** 四个 panel hook 产物 */
  mcpSettingsPanelProps: ReturnType<typeof useMcpSettingsPanelProps>;
  permissionPanelProps: ReturnType<typeof usePermissionRulesPanelProps>;
  skillsPanelProps: ReturnType<typeof useSkillsCatalogPanelProps>;
  /** §Dashboard-v2-relocate：dashboardV2 panel props（从右栏迁出到这里） */
  dashboardPanelProps: ReturnType<typeof useDashboardPanelProps>;
  /** §7.8 / v1.87：记忆设置面板 props（panel 自取 IPC bridge） */
  memorySettingsPanelProps?: { visible: boolean };
  /**
   * §19 M5+ / v1.92+ Models-rescue：模型设置面板 props
   *   - visible：是否展示
   *   - onModelsChanged：catalog 写盘后通知父组件（用于触发 chat 头部 ModelSwitcher
   *     重新拉 catalog —— 新增/删除/更新 后立即可见）
   */
  modelsSettingsPanelProps?: {
    visible: boolean;
    onModelsChanged?: () => void;
    /**
     * §Effort：catalog 变化 token —— 输入框里改「思考深度」后，
     *   面板重拉 catalog，两处看到的档位始终一致。
     */
    catalogVersion?: number;
  };
}

export function SettingsDialog(props: SettingsDialogProps): ReactNode {
  // 始终 mount，关闭时 display:none —— 保留四个 panel 的 IPC 订阅、状态、表单。
  //
  // §Settings-portal：整个 dialog（包括 scrim / backdrop 按钮 / card）通过
  //   React portal 挂到 document.body 下，逃离 .zh-app 的 stacking context。
  //   关键原因：Chromium / Electron Blink 在 backdrop-filter 元素的祖先若是
  //   position:fixed + z-index 创建的 stacking context（.zh-app z-index:1），
  //   backdrop 合成层会被切断，剩下"只剩暗化、blur 不再出现"的视觉异常。
  //   portal 之后 scrim 与 .zh-app 互为 body 的兄弟节点，backdrop-filter
  //   才能跨过 .zh-app 命中背后的页面像素。SSR 阶段无 document，renderToStaticMarkup
  //   看不到 portal 输出 —— 测试走 fallback 分支直接返回 dialogNode。
  const portalRoot = typeof document !== 'undefined' ? document.body : null;
  const dialogNode = (
    <div
      className="zh-settings-dialog"
      data-open={props.open}
      data-testid="zh-settings-dialog"
      aria-hidden={!props.open}
    >
      <div className="zh-settings-scrim" aria-hidden="true" />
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
          {/* 四个 panel 同时 mount，仅切换可见性（保留各自 IPC / 滚动位置 / 表单）。 */}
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
          {/* §Dashboard-v2-relocate：4 个聚合卡片 + refresh / scope 切换。
              全局视角数据（跨 session / role / model / time window），与"设置"语义自洽；
              与右栏的"per-session runtime 指标"职责正交分离。 */}
          <div
            className="zh-settings-pane"
            data-tab="usage"
            data-active={props.tab === 'usage'}
            hidden={props.tab !== 'usage'}
          >
            {props.dashboardPanelProps.visible ? (
              <UsagePane dashboardPanelProps={props.dashboardPanelProps} />
            ) : (
              <PaneEmpty domain="用量统计" />
            )}
          </div>
          {/* §7.8 / v1.87：记忆设置（开关 + 列表 + 清库存） */}
          <div
            className="zh-settings-pane"
            data-tab="memory"
            data-active={props.tab === 'memory'}
            hidden={props.tab !== 'memory'}
          >
            <MemorySettingsPanel visible={props.memorySettingsPanelProps?.visible ?? true} />
          </div>
          {/* §19 M5+ / v1.92+ Models-rescue：模型管理 tab（catalog CRUD + 默认） */}
          <div
            className="zh-settings-pane"
            data-tab="models"
            data-active={props.tab === 'models'}
            hidden={props.tab !== 'models'}
          >
            <ModelsSettingsPanel
              visible
              {...(props.modelsSettingsPanelProps?.onModelsChanged
                ? { onModelsChanged: props.modelsSettingsPanelProps.onModelsChanged }
                : {})}
              {...(props.modelsSettingsPanelProps?.catalogVersion !== undefined
                ? { catalogVersion: props.modelsSettingsPanelProps.catalogVersion }
                : {})}
            />
          </div>
          {/* §remote-settings：飞书机器人配置（启用 / 凭据 / 白名单 / 项目 / 超时） */}
          <div
            className="zh-settings-pane"
            data-tab="remote"
            data-active={props.tab === 'remote'}
            hidden={props.tab !== 'remote'}
          >
            <RemoteSettingsPanel visible />
          </div>
          {/* 皮肤系统：配色管理（色卡列表 + 手动保存） */}
          <div
            className="zh-settings-pane"
            data-tab="skin"
            data-active={props.tab === 'skin'}
            hidden={props.tab !== 'skin'}
          >
            <SkinPanel />
          </div>
        </div>
      </div>
    </div>
  );
  if (!portalRoot) return dialogNode;
  return createPortal(dialogNode, portalRoot);
}

/**
 * §Dashboard-v2-relocate：把 hook 产出的 panel props 包装成 DashboardV2 组件实例。
 *   组件 props 命名（onRefresh / onChangeScope）跟 hook 命名（onRefreshDashboardV2 /
 *   onChangeDashboardV2Scope）不一致 —— 这里做映射；之前在 main.tsx 的
 *   buildDashboardV2Node 搬到这里（hook 已经迁走，逻辑就近）。
 */
function UsagePane(props: {
  dashboardPanelProps: ReturnType<typeof useDashboardPanelProps>;
}): ReactNode {
  const panel = props.dashboardPanelProps;
  const d = panel.dashboardV2;
  if (!d) {
    // visible=true 但 store 还没数据 → 显示空态文案（与 DashboardV2 自身一致）
    return (
      <div data-testid="zh-settings-usage-pane-empty">
        <p className="empty">暂无用量数据（首次启动或数据库为空）</p>
      </div>
    );
  }
  return (
    <div data-testid="zh-settings-usage-pane">
      <DashboardV2
        scope={d.scope}
        cacheHitSeries={d.cacheHitSeries}
        budgetStatus={d.budgetStatus}
        busy={d.busy}
        error={d.error}
        onRefresh={panel.onRefreshDashboardV2}
        onChangeScope={panel.onChangeDashboardV2Scope}
      />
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
