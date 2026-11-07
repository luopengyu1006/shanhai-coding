/**
 * 权限规则 / 审批历史 action creators（Option C / store 方案）。
 *
 *   与 permission-mode-actions 同型：数据写 permission store，动作在本模块 invoke IPC。
 *   独立成模块的理由：
 *     1) 装配层（AppPropsBootstrap）只负责接线，逻辑可被「stub api + store」直接单测；
 *     2) 规则列表 / 审批历史 / 启停 / 试算共用同一套 busy / error 语义；
 *     3) `shanhai.permission.changed` 的刷新策略集中在一处，避免多处漂移。
 */
import type {
  PermissionHistoryEntry,
  PermissionRule,
  PermissionRulePreviewResult,
} from '@shanhai/contracts';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import { type PermissionAction, permissionRuleToView } from './permission-store.ts';

export interface PermissionActionsDeps {
  api: ShanhaiApi | null;
  dispatch(action: PermissionAction): void;
  /** 生成 IPC requestId（与 app 内其它域一致） */
  requestId(): string;
  /** 规则试算的会话上下文（缺省为空，仅按全局 / 项目无关规则匹配） */
  getSessionContext?(): { sessionId?: string; workspaceRoot?: string };
}

export interface PermissionActions {
  loadRules(): Promise<void>;
  loadHistory(): Promise<void>;
  removeRule(id: string): Promise<void>;
  /** 乐观切换启用状态；失败回滚并写 error */
  setEnabled(id: string, enabled: boolean): Promise<void>;
  /** 规则试算；argsText 的 JSON 解析在本层做 */
  preview(input: { toolName: string; argsText: string }): Promise<void>;
  /** 订阅主进程 permission.changed（返回 unsub；api 缺失时为 no-op） */
  subscribe(): () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createPermissionActions(deps: PermissionActionsDeps): PermissionActions {
  const { api, dispatch, requestId } = deps;

  const loadRules = async (): Promise<void> => {
    if (api === null) return;
    dispatch({ type: 'setBusy', busy: true });
    try {
      const env = await api.invoke('shanhai.permission.rules.list', {}, requestId());
      if (!env.ok) {
        dispatch({
          type: 'setError',
          error: env.error?.userMessage ?? '权限规则加载失败',
        });
        return;
      }
      const result = env.result as { rules?: readonly PermissionRule[] } | undefined;
      dispatch({
        type: 'list/set',
        rules: (result?.rules ?? []).map(permissionRuleToView),
      });
      dispatch({ type: 'setError', error: null });
    } catch (e) {
      dispatch({ type: 'setError', error: (e as Error).message });
    } finally {
      dispatch({ type: 'setBusy', busy: false });
    }
  };

  const loadHistory = async (): Promise<void> => {
    if (api === null) return;
    dispatch({ type: 'setHistoryBusy', busy: true });
    try {
      const env = await api.invoke('shanhai.permission.history.list', { limit: 20 }, requestId());
      if (!env.ok) {
        dispatch({
          type: 'setHistoryError',
          error: env.error?.userMessage ?? '审批历史加载失败',
        });
        return;
      }
      const result = env.result as { entries?: readonly PermissionHistoryEntry[] } | undefined;
      dispatch({ type: 'history/set', entries: result?.entries ?? [] });
      dispatch({ type: 'setHistoryError', error: null });
    } catch (e) {
      dispatch({ type: 'setHistoryError', error: (e as Error).message });
    } finally {
      dispatch({ type: 'setHistoryBusy', busy: false });
    }
  };

  const removeRule = async (id: string): Promise<void> => {
    if (api === null) return;
    dispatch({ type: 'setBusy', busy: true });
    try {
      const env = await api.invoke('shanhai.permission.rules.remove', { id }, requestId());
      if (!env.ok) {
        dispatch({
          type: 'setError',
          error: env.error?.userMessage ?? '撤销权限规则失败',
        });
        return;
      }
      // 撤销后立即生效：Guard 已同步删内存 Map，UI 同步移除该行（§11.1）
      dispatch({ type: 'remove', id });
      dispatch({ type: 'setError', error: null });
    } catch (e) {
      dispatch({ type: 'setError', error: (e as Error).message });
    } finally {
      dispatch({ type: 'setBusy', busy: false });
    }
  };

  const setEnabled = async (id: string, enabled: boolean): Promise<void> => {
    if (api === null) return;
    // 乐观更新：点击后立即切换；失败回滚
    dispatch({ type: 'setEnabled', id, enabled });
    dispatch({ type: 'setError', error: null });
    try {
      const env = await api.invoke(
        'shanhai.permission.rules.setEnabled',
        { id, enabled },
        requestId(),
      );
      if (!env.ok) {
        dispatch({ type: 'setEnabled', id, enabled: !enabled });
        dispatch({
          type: 'setError',
          error: env.error?.userMessage ?? '切换规则状态失败',
        });
        return;
      }
      const result = env.result as { found?: boolean } | undefined;
      // 规则已被其它窗口撤销 → 重新拉取，避免 UI 留下幽灵行
      if (result?.found === false) await loadRules();
    } catch (e) {
      dispatch({ type: 'setEnabled', id, enabled: !enabled });
      dispatch({ type: 'setError', error: (e as Error).message });
    }
  };

  const preview = async (input: { toolName: string; argsText: string }): Promise<void> => {
    if (api === null) return;
    const trimmed = input.argsText.trim();
    let args: Record<string, unknown> | undefined;
    if (trimmed !== '') {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (!isPlainObject(parsed)) {
          dispatch({ type: 'setPreviewError', error: '参数必须是 JSON 对象' });
          return;
        }
        args = parsed;
      } catch {
        dispatch({ type: 'setPreviewError', error: '参数不是合法 JSON' });
        return;
      }
    }
    const ctx = deps.getSessionContext?.() ?? {};
    dispatch({ type: 'setPreviewBusy', busy: true });
    dispatch({ type: 'setPreviewError', error: null });
    try {
      const env = await api.invoke(
        'shanhai.permission.rules.preview',
        {
          toolName: input.toolName,
          ...(args !== undefined ? { args } : {}),
          ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
          ...(ctx.workspaceRoot !== undefined ? { workspaceRoot: ctx.workspaceRoot } : {}),
        },
        requestId(),
      );
      if (!env.ok) {
        dispatch({
          type: 'setPreviewError',
          error: env.error?.userMessage ?? '规则试算失败',
        });
        return;
      }
      const result = env.result as PermissionRulePreviewResult | undefined;
      if (result !== undefined) {
        dispatch({ type: 'preview/set', preview: result });
      }
    } catch (e) {
      dispatch({ type: 'setPreviewError', error: (e as Error).message });
    } finally {
      dispatch({ type: 'setPreviewBusy', busy: false });
    }
  };

  const subscribe = (): (() => void) => {
    if (api?.onPermissionChanged === undefined) return () => undefined;
    return api.onPermissionChanged(() => {
      void loadRules();
      void loadHistory();
    });
  };

  return { loadRules, loadHistory, removeRule, setEnabled, preview, subscribe };
}
