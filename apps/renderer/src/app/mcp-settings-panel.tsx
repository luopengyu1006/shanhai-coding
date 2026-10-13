// SPEC §19 M4-04 / ADR-0062 — MCP 管理 UI（renderer）
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 副作用走 caller 回调）：
//     1) McpSettingsPanel + McpServerRow + AddServerForm 全部纯函数式 React 组件
//     2) §13.1 IPC 通道：mcp.list / mcp.get / mcp.add / mcp.update / mcp.remove / mcp.setEnabled / mcp.reconnect / mcp.tools
//        —— preload bridge 端走通用 invoke<TParams, TResult>(channel, params)；
//        renderer 端调用方（store）负责 invoke，本组件仅 props + 回调
//     3) §11.1 验收口径"增删改 + 状态 + 重连 + 工具列表 + 启用开关"
//        —— 每次操作后立刻从 caller 拉的 servers 列表反映最新状态
//     4) §0.4 显式失败：所有错误以 userMessage 字段展示，不抛
//     5) §11.7 数据形态：envelope 类型与 contracts/types/ipc.ts 的 McpServerConfigForUi / McpServerStatusEntryForUi 字段一致

import type { ReactNode } from 'react';

// ───── 类型（与 contracts McpServerConfigForUi / McpServerStatusEntryForUi 一致；renderer 端不 brand）──

export type McpTransport = 'stdio' | 'sse' | 'streamable_http';

export type McpServerStatus = 'connecting' | 'connected' | 'error' | 'disabled' | 'reconnecting';

export interface McpServerConfigView {
  id: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  permissionTierOverride?: 'read' | 'write' | 'destructive' | 'network' | 'execute';
  timeoutMs: number;
  autoApprove: boolean;
}

export interface McpServerStatusView {
  id: string;
  status: McpServerStatus;
  toolCount: number;
  connectedAt?: string;
  errorMessage?: string;
}

export interface McpServerListEntryView {
  config: McpServerConfigView;
  connection: McpServerStatusView;
}

export interface McpToolView {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

// ───── StatusLabel — §11.1 状态展示 ─────────────────────────────────────────

const STATUS_LABELS: Readonly<Record<McpServerStatus, string>> = {
  connecting: '连接中',
  connected: '已连接',
  error: '错误',
  disabled: '禁用',
  reconnecting: '重连中',
};

export function StatusLabel({ status }: { status: McpServerStatus }): ReactNode {
  return (
    <span className={`mcp-server-status mcp-server-status-${status}`} data-status={status}>
      {STATUS_LABELS[status]}
    </span>
  );
}

// ───── AddServerForm — §11.1 新增 server（stdio 最小可用集；sse/streamable_http 留 §19 v2 续）────

export interface AddServerFormProps {
  busy: boolean;
  error: string | null;
  onSubmit(input: {
    id: string;
    transport: McpTransport;
    command: string;
    args: string;
    timeoutMs: number;
  }): void;
  onCancel(): void;
}

export function AddServerForm({ busy, error, onSubmit, onCancel }: AddServerFormProps): ReactNode {
  return (
    <form
      className="mcp-add-server-form"
      data-testid="mcp-add-server-form"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const id = String(fd.get('id') ?? '').trim();
        const command = String(fd.get('command') ?? '').trim();
        const args = String(fd.get('args') ?? '').trim();
        const timeoutStr = String(fd.get('timeoutMs') ?? '30000');
        const timeoutMs = Number.parseInt(timeoutStr, 10) || 30000;
        if (!id || !command) return;
        onSubmit({ id, transport: 'stdio', command, args, timeoutMs });
      }}
    >
      <label>
        <span>Server ID</span>
        <input name="id" type="text" required placeholder="filesystem" />
      </label>
      <label>
        <span>Command</span>
        <input
          name="command"
          type="text"
          required
          placeholder="npx -y @modelcontextprotocol/server-filesystem"
        />
      </label>
      <label>
        <span>Args（可选）</span>
        <input name="args" type="text" placeholder="/tmp" />
      </label>
      <label>
        <span>Timeout (ms)</span>
        <input name="timeoutMs" type="number" defaultValue="30000" min="100" />
      </label>
      {error !== null ? (
        <div
          className="mcp-add-server-form-error"
          data-testid="mcp-add-server-form-error"
          role="alert"
        >
          {error}
        </div>
      ) : null}
      <div className="mcp-add-server-form-actions">
        <button
          type="submit"
          disabled={busy}
          data-testid="mcp-add-server-form-submit"
          data-busy={busy}
        >
          {busy ? '保存中…' : '保存'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          data-testid="mcp-add-server-form-cancel"
        >
          取消
        </button>
      </div>
    </form>
  );
}

// ───── McpServerRow — §11.1 单 server 增删改状态联动 ──────────────────────

export interface McpServerRowProps {
  entry: McpServerListEntryView;
  busy: boolean;
  expanded: boolean;
  tools: readonly McpToolView[];
  toolsBusy: boolean;
  toolsError: string | null;
  onToggleEnabled(): void;
  onReconnect(): void;
  onRemove(): void;
  onToggleExpand(): void;
  onLoadTools(): void;
}

export function McpServerRow({
  entry,
  busy,
  expanded,
  tools,
  toolsBusy,
  toolsError,
  onToggleEnabled,
  onReconnect,
  onRemove,
  onToggleExpand,
  onLoadTools,
}: McpServerRowProps): ReactNode {
  const { config, connection } = entry;
  return (
    <li
      className="mcp-server-row"
      data-testid={`mcp-server-row-${config.id}`}
      data-server-id={config.id}
      data-status={connection.status}
    >
      <div className="mcp-server-row-head">
        <McpServerRowMeta config={config} connection={connection} />
        <McpServerRowActions
          serverId={config.id}
          enabled={config.enabled}
          expanded={expanded}
          busy={busy}
          onToggleEnabled={onToggleEnabled}
          onReconnect={onReconnect}
          onToggleExpand={onToggleExpand}
          onRemove={onRemove}
        />
      </div>
      <McpServerRowError serverId={config.id} errorMessage={connection.errorMessage} />
      <McpServerRowCmd config={config} />
      {expanded ? (
        <McpServerRowTools
          serverId={config.id}
          connected={connection.status === 'connected'}
          busy={busy}
          toolsBusy={toolsBusy}
          toolsError={toolsError}
          tools={tools}
          onLoadTools={onLoadTools}
        />
      ) : null}
    </li>
  );
}

interface McpServerRowMetaProps {
  config: McpServerConfigView;
  connection: McpServerStatusView;
}

function McpServerRowMeta({ config, connection }: McpServerRowMetaProps): ReactNode {
  return (
    <div className="mcp-server-row-meta">
      <span className="mcp-server-row-name">{config.id}</span>
      <span className="mcp-server-row-transport">{config.transport}</span>
      <StatusLabel status={connection.status} />
      {connection.status === 'connected' ? (
        <span className="mcp-server-row-tool-count">工具: {connection.toolCount}</span>
      ) : null}
    </div>
  );
}

interface McpServerRowActionsProps {
  serverId: string;
  enabled: boolean;
  expanded: boolean;
  busy: boolean;
  onToggleEnabled(): void;
  onReconnect(): void;
  onToggleExpand(): void;
  onRemove(): void;
}

function McpServerRowActions({
  serverId,
  enabled,
  expanded,
  busy,
  onToggleEnabled,
  onReconnect,
  onToggleExpand,
  onRemove,
}: McpServerRowActionsProps): ReactNode {
  return (
    <div className="mcp-server-row-actions">
      <button
        type="button"
        disabled={busy}
        onClick={onToggleEnabled}
        data-testid={`mcp-server-row-toggle-${serverId}`}
        data-action="toggle"
      >
        {enabled ? '禁用' : '启用'}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onReconnect}
        data-testid={`mcp-server-row-reconnect-${serverId}`}
        data-action="reconnect"
      >
        重连
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onToggleExpand}
        data-testid={`mcp-server-row-expand-${serverId}`}
        data-expanded={expanded}
      >
        {expanded ? '收起' : '展开'}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onRemove}
        data-testid={`mcp-server-row-remove-${serverId}`}
        data-action="remove"
      >
        删除
      </button>
    </div>
  );
}

interface McpServerRowErrorProps {
  serverId: string;
  errorMessage: string | undefined;
}

function McpServerRowError({ serverId, errorMessage }: McpServerRowErrorProps): ReactNode {
  if (errorMessage === undefined) return null;
  return (
    <div
      className="mcp-server-row-error"
      data-testid={`mcp-server-row-error-${serverId}`}
      role="alert"
    >
      {errorMessage}
    </div>
  );
}

interface McpServerRowCmdProps {
  config: McpServerConfigView;
}

function McpServerRowCmd({ config }: McpServerRowCmdProps): ReactNode {
  if (config.transport === 'stdio') {
    return (
      <pre className="mcp-server-row-cmd" data-testid={`mcp-server-row-cmd-${config.id}`}>
        {config.command}
        {config.args !== undefined && config.args.length > 0 ? ` ${config.args.join(' ')}` : ''}
      </pre>
    );
  }
  return (
    <pre className="mcp-server-row-cmd" data-testid={`mcp-server-row-cmd-${config.id}`}>
      {config.url ?? '(no url)'}
    </pre>
  );
}

interface McpServerRowToolsProps {
  serverId: string;
  connected: boolean;
  busy: boolean;
  toolsBusy: boolean;
  toolsError: string | null;
  tools: readonly McpToolView[];
  onLoadTools(): void;
}

function McpServerRowTools({
  serverId,
  connected,
  busy,
  toolsBusy,
  toolsError,
  tools,
  onLoadTools,
}: McpServerRowToolsProps): ReactNode {
  return (
    <div className="mcp-server-row-tools">
      {!connected ? (
        <button
          type="button"
          disabled={busy || toolsBusy}
          onClick={onLoadTools}
          data-testid={`mcp-server-row-load-tools-${serverId}`}
        >
          {toolsBusy ? '加载中…' : '加载工具列表'}
        </button>
      ) : null}
      {toolsError !== null ? (
        <div role="alert" data-testid={`mcp-server-row-tools-error-${serverId}`}>
          {toolsError}
        </div>
      ) : null}
      {connected && tools.length > 0 ? (
        <ul data-testid={`mcp-server-row-tools-list-${serverId}`}>
          {tools.map((t) => (
            <li key={t.name} data-testid={`mcp-tool-${serverId}-${t.name}`}>
              <code>{t.name}</code>
              {t.description !== undefined ? <span> — {t.description}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ───── McpSettingsPanel — §11.1 主面板 ─────────────────────────────────────────

export interface McpSettingsPanelProps {
  visible: boolean;
  servers: readonly McpServerListEntryView[];
  busy: boolean;
  error: string | null;
  showAdd: boolean;
  addBusy: boolean;
  addError: string | null;
  expandedServerId: string | null;
  toolsByServer: Readonly<Record<string, readonly McpToolView[]>>;
  toolsBusyByServer: Readonly<Record<string, boolean>>;
  toolsErrorByServer: Readonly<Record<string, string | null>>;
  onRefresh(): void;
  onOpenAdd(): void;
  onCancelAdd(): void;
  onAddServer(input: {
    id: string;
    transport: McpTransport;
    command: string;
    args: string;
    timeoutMs: number;
  }): void;
  onToggleEnabled(serverId: string): void;
  onReconnect(serverId: string): void;
  onRemove(serverId: string): void;
  onToggleExpand(serverId: string): void;
  onLoadTools(serverId: string): void;
}

export function McpSettingsPanel({
  visible,
  servers,
  busy,
  error,
  showAdd,
  addBusy,
  addError,
  expandedServerId,
  toolsByServer,
  toolsBusyByServer,
  toolsErrorByServer,
  onRefresh,
  onOpenAdd,
  onCancelAdd,
  onAddServer,
  onToggleEnabled,
  onReconnect,
  onRemove,
  onToggleExpand,
  onLoadTools,
}: McpSettingsPanelProps): ReactNode | null {
  if (!visible) return null;
  return (
    <section
      className="mcp-settings-panel"
      data-testid="mcp-settings-panel"
      aria-label="MCP settings"
    >
      <McpSettingsHeader busy={busy} onRefresh={onRefresh} onOpenAdd={onOpenAdd} />
      {error !== null ? (
        <div
          className="mcp-settings-panel-error"
          data-testid="mcp-settings-panel-error"
          role="alert"
        >
          {error}
        </div>
      ) : null}
      {showAdd ? (
        <AddServerForm
          busy={addBusy}
          error={addError}
          onSubmit={onAddServer}
          onCancel={onCancelAdd}
        />
      ) : null}
      <McpSettingsList
        servers={servers}
        busy={busy}
        expandedServerId={expandedServerId}
        toolsByServer={toolsByServer}
        toolsBusyByServer={toolsBusyByServer}
        toolsErrorByServer={toolsErrorByServer}
        onToggleEnabled={onToggleEnabled}
        onReconnect={onReconnect}
        onRemove={onRemove}
        onToggleExpand={onToggleExpand}
        onLoadTools={onLoadTools}
      />
    </section>
  );
}

interface McpSettingsHeaderProps {
  busy: boolean;
  onRefresh(): void;
  onOpenAdd(): void;
}

function McpSettingsHeader({ busy, onRefresh, onOpenAdd }: McpSettingsHeaderProps): ReactNode {
  return (
    <header className="mcp-settings-panel-header">
      <h2>MCP Servers</h2>
      <div className="mcp-settings-panel-header-actions">
        <button
          type="button"
          disabled={busy}
          onClick={onRefresh}
          data-testid="mcp-settings-panel-refresh"
          data-busy={busy}
        >
          {busy ? '刷新中…' : '刷新'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onOpenAdd}
          data-testid="mcp-settings-panel-add"
        >
          新增
        </button>
      </div>
    </header>
  );
}

interface McpSettingsListProps {
  servers: readonly McpServerListEntryView[];
  busy: boolean;
  expandedServerId: string | null;
  toolsByServer: Readonly<Record<string, readonly McpToolView[]>>;
  toolsBusyByServer: Readonly<Record<string, boolean>>;
  toolsErrorByServer: Readonly<Record<string, string | null>>;
  onToggleEnabled(serverId: string): void;
  onReconnect(serverId: string): void;
  onRemove(serverId: string): void;
  onToggleExpand(serverId: string): void;
  onLoadTools(serverId: string): void;
}

function McpSettingsList({
  servers,
  busy,
  expandedServerId,
  toolsByServer,
  toolsBusyByServer,
  toolsErrorByServer,
  onToggleEnabled,
  onReconnect,
  onRemove,
  onToggleExpand,
  onLoadTools,
}: McpSettingsListProps): ReactNode {
  if (servers.length === 0) {
    return (
      <p className="mcp-settings-panel-empty" data-testid="mcp-settings-panel-empty">
        尚未配置 MCP server。点击「新增」添加。
      </p>
    );
  }
  return (
    <ul className="mcp-settings-panel-list" data-testid="mcp-settings-panel-list">
      {servers.map((entry) => (
        <McpServerRow
          key={entry.config.id}
          entry={entry}
          busy={busy}
          expanded={expandedServerId === entry.config.id}
          tools={toolsByServer[entry.config.id] ?? []}
          toolsBusy={toolsBusyByServer[entry.config.id] === true}
          toolsError={toolsErrorByServer[entry.config.id] ?? null}
          onToggleEnabled={() => onToggleEnabled(entry.config.id)}
          onReconnect={() => onReconnect(entry.config.id)}
          onRemove={() => onRemove(entry.config.id)}
          onToggleExpand={() => onToggleExpand(entry.config.id)}
          onLoadTools={() => onLoadTools(entry.config.id)}
        />
      ))}
    </ul>
  );
}
