/**
 * overlays.test.tsx — 任务抽屉 + 设置弹窗 + 会话合并栏 的最小渲染断言
 *
 * 不重测各 panel 自身的渲染（panels.test.tsx 已覆盖 hook 层）；
 * 这里只验证：
 *   1. 关闭态：所有 overlay 节点都在 DOM（data-open="false" / data-testid 存在）
 *   2. 打开态：data-open="true"，backdrop 可见
 *   3. SessionWithHistory 包含活跃段 + 历史折叠按钮
 *
 * 不动 call flow：仅渲染 + 断言；不模拟 IPC、不发 invoke。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionWithHistory } from '../session/SessionWithHistory.tsx';
import { SettingsDialog } from './SettingsDialog.tsx';
import { TaskDrawer } from './TaskDrawer.tsx';

describe('SessionWithHistory — 左栏活跃 + 历史合并', () => {
  it('默认 wide 密度：历史段展开，含折叠按钮 + 活跃段 + 新建按钮', () => {
    const html = renderToStaticMarkup(
      <SessionWithHistory
        sessions={[
          { id: 's1', title: '会话一', updatedAt: '2026-10-13T10:00:00.000Z' },
          { id: 's2', title: '会话二', updatedAt: '2026-10-12T22:30:00.000Z' },
        ]}
        activeSessionId="s1"
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
        historyPanelProps={{
          visible: false,
          sessions: [],
          selectedId: null,
          busy: false,
          error: null,
          searchQuery: '',
          caseInsensitive: false,
          searching: false,
          showArchived: false,
          searchResult: null,
          onToggleShowArchived: () => undefined,
          onRefresh: () => undefined,
          onSelect: () => undefined,
          onExport: () => undefined,
          onArchiveToggle: () => undefined,
          onSetTags: () => undefined,
          onSearchQuery: () => undefined,
          onToggleCaseInsensitive: () => undefined,
          onSearchSubmit: () => undefined,
          onSearchClear: () => undefined,
        }}
      />,
    );
    // 关键 DOM 节点
    expect(html).toContain('zh-session-with-history');
    expect(html).toContain('zh-session-active');
    expect(html).toContain('zh-session-history-section');
    // SessionList 内部 className 保持（向后兼容 test "session-list"）
    expect(html).toContain('session-list');
    // 新建按钮 + 历史折叠按钮都在
    expect(html).toContain('zh-session-create');
    expect(html).toContain('zh-session-history-toggle');
    // 没传 history 回调时显示 empty 提示
    expect(html).toContain('zh-session-history-empty');
  });

  it('compact 密度：历史段默认折叠（data-open="false"）', () => {
    const html = renderToStaticMarkup(
      <SessionWithHistory
        sessions={[]}
        activeSessionId={null}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
        historyPanelProps={{
          visible: true,
          sessions: [],
          selectedId: null,
          busy: false,
          error: null,
          searchQuery: '',
          caseInsensitive: false,
          searching: false,
          showArchived: false,
          searchResult: null,
          onToggleShowArchived: () => undefined,
          onRefresh: () => undefined,
          onSelect: () => undefined,
          onExport: () => undefined,
          onArchiveToggle: () => undefined,
          onSetTags: () => undefined,
          onSearchQuery: () => undefined,
          onToggleCaseInsensitive: () => undefined,
          onSearchSubmit: () => undefined,
          onSearchClear: () => undefined,
        }}
        density="compact"
      />,
    );
    expect(html).toContain('data-density="compact"');
    // defaultOpen=false → 折叠态 data-open="false"
    expect(html).toMatch(/data-open="false"/);
  });
});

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
        onFilterChange: noop,
        onRemove: noop,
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
    // 三个 tab 都在
    expect(html).toContain('zh-settings-tab-mcp');
    expect(html).toContain('zh-settings-tab-permission');
    expect(html).toContain('zh-settings-tab-skills');
    // 三个 panel 都 mount（向后兼容 McpSettingsPanel 等的 className 断言）
    expect(html).toContain('mcp-settings-panel');
    expect(html).toContain('permission-rules-panel');
    expect(html).toContain('skills-catalog-panel');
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
});
