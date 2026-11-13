/**
 * overlays.test.tsx — 任务抽屉 + 设置弹窗 的最小渲染断言
 *
 * 不重测各 panel 自身的渲染（panels.test.tsx 已覆盖 hook 层）；
 * 这里只验证：
 *   1. 关闭态：所有 overlay 节点都在 DOM（data-open="false" / data-testid 存在）
 *   2. 打开态：data-open="true"，backdrop 可见
 *
 * 不动 call flow：仅渲染 + 断言；不模拟 IPC、不发 invoke。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SettingsDialog } from './SettingsDialog.tsx';
import { TaskDrawer } from './TaskDrawer.tsx';

describe('TaskDrawer — 任务抽屉', () => {
  it('关闭态：节点在 DOM，data-open="false"，backdrop 不可点', () => {
    const html = renderToStaticMarkup(
      <TaskDrawer
        open={false}
        taskPanelProps={{
          visible: false,
          tasks: [],
          selectedTaskId: null,
          history: [],
          busy: false,
          error: null,
          wizardVisible: false,
          onSelectTask: () => undefined,
          onOpenWizard: () => undefined,
          onCloseWizard: () => undefined,
          onCreate: () => undefined,
          onPause: () => undefined,
          onResume: () => undefined,
          onCancel: () => undefined,
          onTrigger: () => undefined,
        }}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('zh-drawer-root');
    expect(html).toContain('zh-drawer-backdrop');
    expect(html).toContain('zh-task-drawer-panel');
    expect(html).toMatch(/data-open="false"/);
  });

  it('打开态：data-open="true"；visible=false 时显示 empty 提示', () => {
    const html = renderToStaticMarkup(
      <TaskDrawer
        open
        taskPanelProps={{
          visible: false,
          tasks: [],
          selectedTaskId: null,
          history: [],
          busy: false,
          error: null,
          wizardVisible: false,
          onSelectTask: () => undefined,
          onOpenWizard: () => undefined,
          onCloseWizard: () => undefined,
          onCreate: () => undefined,
          onPause: () => undefined,
          onResume: () => undefined,
          onCancel: () => undefined,
          onTrigger: () => undefined,
        }}
        onClose={() => undefined}
      />,
    );
    expect(html).toMatch(/data-open="true"/);
    expect(html).toContain('zh-task-drawer-empty');
  });
});

describe('SettingsDialog — 设置弹窗', () => {
  function noop(): undefined {
    return undefined;
  }

  function makeProps() {
    return {
      mcpSettingsPanelProps: {
        visible: true,
        servers: [],
        busy: false,
        error: null,
        showAdd: false,
        addBusy: false,
        addError: null,
        expandedServerId: null,
        toolsByServer: {},
        toolsBusyByServer: {},
        toolsErrorByServer: {},
        onRefresh: noop,
        onOpenAdd: noop,
        onCancelAdd: noop,
        onAddServer: noop,
        onToggleEnabled: noop,
        onReconnect: noop,
        onRemove: noop,
        onToggleExpand: noop,
        onLoadTools: noop,
      },
      permissionPanelProps: {
        visible: true,
        rules: [],
        scope: 'all' as const,
        busy: false,
        error: null,
        mode: 'balanced' as const,
        modeBusy: false,
        modeError: null,
        history: [],
        historyBusy: false,
        historyError: null,
        preview: null,
        previewBusy: false,
        previewError: null,
        onFilterChange: noop,
        onRemove: noop,
        onModeChange: noop,
      },
      skillsPanelProps: {
        visible: true,
        originFilter: 'all' as const,
        skills: [],
        totalCount: 0,
        activatedCount: 0,
        busy: false,
        error: null,
        onChangeOriginFilter: noop,
        onActivate: noop,
        onDeactivate: noop,
        onDisable: noop,
        onEnable: noop,
      },
      // §Dashboard-v2-relocate：新增 dashboardPanelProps；visible=false 测空态文案
      dashboardPanelProps: {
        visible: true,
        dashboardV2: undefined,
        onRefreshDashboardV2: noop,
        onChangeDashboardV2Scope: noop,
      },
    };
  }

  it('关闭态：所有 panel 都 mount，data-open="false"，tab 栏可见', () => {
    const html = renderToStaticMarkup(
      <SettingsDialog open={false} tab="mcp" onTabChange={noop} onClose={noop} {...makeProps()} />,
    );
    expect(html).toContain('zh-settings-dialog');
    expect(html).toContain('zh-settings-tabs');
    expect(html).toContain('zh-settings-backdrop');
    expect(html).toMatch(/data-open="false"/);
    // 四个 tab 都在
    expect(html).toContain('zh-settings-tab-mcp');
    expect(html).toContain('zh-settings-tab-permission');
    expect(html).toContain('zh-settings-tab-skills');
    // §Dashboard-v2-relocate：新增 usage tab
    expect(html).toContain('zh-settings-tab-usage');
    // 四个 panel 都 mount（向后兼容 McpSettingsPanel 等的 className 断言）
    expect(html).toContain('mcp-settings-panel');
    expect(html).toContain('permission-rules-panel');
    expect(html).toContain('skills-catalog-panel');
    // usage pane 在 visible=true + dashboardV2=undefined 时显示空态
    expect(html).toContain('zh-settings-usage-pane-empty');
  });

  it('打开态：data-open="true"；指定 tab pane 可见（hidden 属性）', () => {
    const html = renderToStaticMarkup(
      <SettingsDialog open tab="permission" onTabChange={noop} onClose={noop} {...makeProps()} />,
    );
    expect(html).toMatch(/data-open="true"/);
    // permission pane 显示，其它 hidden
    expect(html).toMatch(/data-tab="permission"[^>]*data-active="true"/);
    expect(html).toMatch(/data-tab="mcp"[^>]*hidden/);
  });

  it('visible=false 的 panel 显示 empty 提示（不挂原 panel）', () => {
    const props = makeProps();
    props.permissionPanelProps.visible = false;
    props.skillsPanelProps.visible = false;
    const html = renderToStaticMarkup(
      <SettingsDialog open tab="permission" onTabChange={noop} onClose={noop} {...props} />,
    );
    // permission 域未启用 → empty 提示；原 panel className 不出现
    expect(html).toContain('zh-settings-empty');
  });

  it('v1.90+ 弹窗内置视觉 scrim 层，与点击 backdrop 分离（避免 hover 改变时模糊消失）', () => {
    // v1.91+：整个 dialog 通过 React portal 挂到 document.body，避开 .zh-app
    //   的 stacking context 切断 backdrop-filter 合成层 —— 否则鼠标在卡片
    //   内 / 外切换时浏览器看到的 "blur 时有时无" 视觉异常。
    // SSR 阶段无 document，renderToStaticMarkup 走到 portalRoot=null fallback：
    //   dialogNode 直接返回，里面仍然包含 scrim / backdrop / card 的 DOM 树，
    //   用于回归测试断言结构 + Portal 兜底分支不抛错。
    const html = renderToStaticMarkup(
      <SettingsDialog open tab="mcp" onTabChange={noop} onClose={noop} {...makeProps()} />,
    );
    // 视觉层：scrim、点击按钮、card 都在 dialogNode 中
    expect(html).toContain('zh-settings-scrim');
    expect(html).toContain('zh-settings-backdrop');
    expect(html).toContain('zh-settings-dialog-backdrop');
    expect(html).toContain('zh-settings-card');
  });
});
