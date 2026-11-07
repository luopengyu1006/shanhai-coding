/**
 * useMcpSettingsPanelProps — 阶段 C+.3 / §P1 升级（ADR-0082）
 *
 *  阶段 C+.3：mcp 域（servers / showAdd / expandedServerId / toolsByServer / busy / error /
 *    addBusy / addError / toolsBusyByServer / toolsErrorByServer）走 mcp store 投影；
 *    actions 仍走 AppProps。
 *
 *  §P1 / ADR-0082 + Option C：
 *    - 数据只来自 mcp store；动作只来自当前 AppProps（不取 useAppContext ——
 *      其 seed 是静态 EMPTY_PROPS，会把 9 个 action 全部变成 noop）。
 *    - store=null 退化到 props-only 投影。
 *    - mcp 是最复杂的 panel：12 个 store 字段 + 9 个 action；本 hook 是 ADR-0082 范式的
 *      "压力测试"——所有字段都得正确透传。
 *
 *  投影字段：visible / servers / busy / error / showAdd / addBusy / addError /
 *    expandedServerId / toolsByServer / toolsBusyByServer / toolsErrorByServer
 *    + 9 个 action（onRefresh / onOpenAdd / onCancelAdd / onAddServer /
 *      onToggleEnabled / onReconnect / onRemove / onToggleExpand / onLoadTools）
 */
import { useSyncExternalStore } from 'react';
import type { McpTransport } from '../../app/mcp-settings-panel.tsx';
import type { AppProps } from '../../main.tsx';
import { useMcpStoreHandle } from '../../store/use-mcp-store.tsx';
import { selectMcp } from '../selectors.ts';

export function useMcpSettingsPanelProps(props: AppProps) {
  const store = useMcpStoreHandle();
  const state = useSyncExternalStore(
    (cb) => (store ? store.subscribe(cb) : () => undefined),
    () => (store ? store.getState() : null),
    () => (store ? store.getState() : null),
  );
  const { data, busy, addBusy, error, addError, toolsBusyByServer, toolsErrorByServer, actions } =
    selectMcp(props, state);
  return {
    visible: props.onRefreshMcp !== undefined,
    servers: data.servers,
    busy,
    error,
    showAdd: data.showAdd === true,
    addBusy,
    addError,
    expandedServerId: data.expandedServerId,
    toolsByServer: data.toolsByServer,
    toolsBusyByServer,
    toolsErrorByServer,
    onRefresh: () => actions.onRefresh?.(),
    onOpenAdd: () => actions.onOpenAdd?.(),
    onCancelAdd: () => actions.onCancelAdd?.(),
    onAddServer: (input: {
      id: string;
      transport: McpTransport;
      command: string;
      args: string;
      timeoutMs: number;
    }) => actions.onAddServer?.(input),
    onToggleEnabled: (serverId: string) => actions.onToggleEnabled?.(serverId),
    onReconnect: (serverId: string) => actions.onReconnect?.(serverId),
    onRemove: (serverId: string) => actions.onRemove?.(serverId),
    onToggleExpand: (serverId: string) => actions.onToggleExpand?.(serverId),
    onLoadTools: (serverId: string) => actions.onLoadTools?.(serverId),
  };
}
