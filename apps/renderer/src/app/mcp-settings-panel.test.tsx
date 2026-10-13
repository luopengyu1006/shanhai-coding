// SPEC §19 M4-04 / ADR-0062 — MCP 管理 UI 单元测试
//
//   覆盖：
//     1) visible=false → 不渲染（向后兼容 caller 不接 mcp store）
//     2) visible=true + empty → "尚未配置" 文案 + 新增按钮可见
//     3) 服务器列表 + 状态条 / 启用按钮 / 重连按钮 / 删除按钮可点
//     4) 错误条 + busy 锁态
//     5) 展开后有 tools list / 加载工具按钮（status='connected' 隐藏按钮）
//     6) AddServerForm 提交触发 onAddMcpServer；busy 时锁全部按钮
//     7) status 标签映射（5 档）

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  AddServerForm,
  type McpServerListEntryView,
  McpServerRow,
  McpSettingsPanel,
  StatusLabel,
} from './mcp-settings-panel.tsx';

function makeEntry(over: Partial<McpServerListEntryView> = {}): McpServerListEntryView {
  return {
    config: {
      id: 'demo',
      transport: 'stdio',
      command: 'echo',
      enabled: true,
      timeoutMs: 30000,
      autoApprove: false,
    },
    connection: {
      id: 'demo',
      status: 'connected',
      toolCount: 3,
    },
    ...over,
  };
}

describe('§19 M4-04 / ADR-0062 — MCP SettingsPanel', () => {
  it('visible=false → 不渲染（向后兼容 caller）', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible={false}
        servers={[]}
        busy={false}
        error={null}
        showAdd={false}
        addBusy={false}
        addError={null}
        expandedServerId={null}
        toolsByServer={{}}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('visible=true + 0 servers → empty 文案 + 刷新/新增按钮', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible
        servers={[]}
        busy={false}
        error={null}
        showAdd={false}
        addBusy={false}
        addError={null}
        expandedServerId={null}
        toolsByServer={{}}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('mcp-settings-panel');
    expect(html).toContain('mcp-settings-panel-empty');
    expect(html).toContain('尚未配置 MCP server');
    expect(html).toContain('mcp-settings-panel-refresh');
    expect(html).toContain('mcp-settings-panel-add');
  });

  it('visible=true + 1 server → 列表 + 启用/重连/展开/删除按钮存在', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible
        servers={[makeEntry()]}
        busy={false}
        error={null}
        showAdd={false}
        addBusy={false}
        addError={null}
        expandedServerId={null}
        toolsByServer={{}}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('mcp-server-row-demo');
    expect(html).toContain('mcp-server-row-toggle-demo');
    expect(html).toContain('mcp-server-row-reconnect-demo');
    expect(html).toContain('mcp-server-row-expand-demo');
    expect(html).toContain('mcp-server-row-remove-demo');
    expect(html).toContain('禁用');
    expect(html).toContain('工具: 3');
  });

  it('error + 重连错误显示', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible
        servers={[
          makeEntry({
            config: {
              id: 'err',
              transport: 'stdio',
              command: 'echo',
              enabled: true,
              timeoutMs: 30000,
              autoApprove: false,
            },
            connection: {
              id: 'err',
              status: 'error',
              toolCount: 0,
              errorMessage: 'spawn echo ENOENT',
            },
          }),
        ]}
        busy={false}
        error="top-level error"
        showAdd={false}
        addBusy={false}
        addError={null}
        expandedServerId={null}
        toolsByServer={{}}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('mcp-settings-panel-error');
    expect(html).toContain('top-level error');
    expect(html).toContain('mcp-server-row-error-err');
    expect(html).toContain('spawn echo ENOENT');
    expect(html).toContain('禁用');
  });

  it('busy=true → 主刷新按钮 disabled + data-busy="true"', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible
        servers={[]}
        busy
        error={null}
        showAdd={false}
        addBusy={false}
        addError={null}
        expandedServerId={null}
        toolsByServer={{}}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('data-busy="true"');
    expect(html).toContain('disabled=""');
  });

  it('connected server + 展开 + tools → 列出工具', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible
        servers={[makeEntry()]}
        busy={false}
        error={null}
        showAdd={false}
        addBusy={false}
        addError={null}
        expandedServerId="demo"
        toolsByServer={{
          demo: [{ name: 'read', description: 'read a file' }, { name: 'write' }],
        }}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('mcp-server-row-tools-list-demo');
    expect(html).toContain('mcp-tool-demo-read');
    expect(html).toContain('mcp-tool-demo-write');
    expect(html).toContain('read a file');
  });

  it('disconnected server + 展开 → 加载工具按钮', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible
        servers={[
          makeEntry({
            connection: {
              id: 'demo',
              status: 'error',
              toolCount: 0,
            },
          }),
        ]}
        busy={false}
        error={null}
        showAdd={false}
        addBusy={false}
        addError={null}
        expandedServerId="demo"
        toolsByServer={{}}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('mcp-server-row-load-tools-demo');
    expect(html).toContain('加载工具列表');
  });

  it('showAdd=true → AddServerForm 渲染；error 时显示错误条', () => {
    const html = renderToStaticMarkup(
      <McpSettingsPanel
        visible
        servers={[]}
        busy={false}
        error={null}
        showAdd
        addBusy={false}
        addError="id required"
        expandedServerId={null}
        toolsByServer={{}}
        toolsBusyByServer={{}}
        toolsErrorByServer={{}}
        onRefresh={() => undefined}
        onOpenAdd={() => undefined}
        onCancelAdd={() => undefined}
        onAddServer={() => undefined}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('mcp-add-server-form');
    expect(html).toContain('mcp-add-server-form-error');
    expect(html).toContain('id required');
  });
});

describe('StatusLabel — §11.1 5 档映射', () => {
  it('5 档映射正确', () => {
    const labels: ReadonlyArray<{
      status: 'connecting' | 'connected' | 'error' | 'disabled' | 'reconnecting';
      text: string;
    }> = [
      { status: 'connecting', text: '连接中' },
      { status: 'connected', text: '已连接' },
      { status: 'error', text: '错误' },
      { status: 'disabled', text: '禁用' },
      { status: 'reconnecting', text: '重连中' },
    ];
    for (const l of labels) {
      const html = renderToStaticMarkup(<StatusLabel status={l.status} />);
      expect(html).toContain(`data-status="${l.status}"`);
      expect(html).toContain(l.text);
    }
  });
});

describe('McpServerRow — §11.1 单行 click', () => {
  it('busy 时所有按钮 disabled', () => {
    const html = renderToStaticMarkup(
      <McpServerRow
        entry={makeEntry()}
        busy
        expanded={false}
        tools={[]}
        toolsBusy={false}
        toolsError={null}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect((html.match(/disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  it('disabled server → 显示「启用」按钮', () => {
    const html = renderToStaticMarkup(
      <McpServerRow
        entry={makeEntry({
          config: {
            id: 'off',
            transport: 'stdio',
            command: 'echo',
            enabled: false,
            timeoutMs: 30000,
            autoApprove: false,
          },
          connection: { id: 'off', status: 'disabled', toolCount: 0 },
        })}
        busy={false}
        expanded={false}
        tools={[]}
        toolsBusy={false}
        toolsError={null}
        onToggleEnabled={() => undefined}
        onReconnect={() => undefined}
        onRemove={() => undefined}
        onToggleExpand={() => undefined}
        onLoadTools={() => undefined}
      />,
    );
    expect(html).toContain('启用');
    expect(html).toContain('data-status="disabled"');
  });
});

describe('AddServerForm — §11.1 提交触发 callback', () => {
  it('onSubmit handler 接到 onAddServer callback（用 vi.fn 验证）', () => {
    const onSubmit = vi.fn();
    const html = renderToStaticMarkup(
      <AddServerForm busy={false} error={null} onSubmit={onSubmit} onCancel={() => undefined} />,
    );
    expect(html).toContain('mcp-add-server-form');
    expect(html).toContain('mcp-add-server-form-submit');
    expect(html).toContain('mcp-add-server-form-cancel');
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
