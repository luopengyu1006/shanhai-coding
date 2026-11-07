/**
 * 审批模式 action creators（Option C / store 方案）。
 *
 *   职责边界：
 *     - 数据：permission store 的 mode / modeBusy / modeError
 *     - 动作：本模块 invoke `shanhai.permission.mode.get / set`
 *
 *   失败语义（完整版）：
 *     1) 乐观更新：点击后立即 dispatch mode/set（按钮即时反馈）
 *     2) 主进程失败（env.ok=false、业务 { error }、Promise reject、api 缺失）
 *        → dispatch mode/set(previous) 回滚 + setModeError(userMessage)
 *     3) 成功 → 以主进程回包的 mode 为准（防止后端规范化）
 *     4) 全程 modeBusy=true，finally 复位（按钮禁用，防连点）
 *
 *   独立成模块而不是塞进 AppPropsBootstrap：
 *     - 可用「store + stub api」直接单测回滚 / 错误路径，不需要渲染 React 树
 *     - 未来接入「主进程 push 模式变更」时，只需再调 dispatch({type:'mode/set'})
 */
import type { PermissionMode } from '../app/permission-rules.tsx';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import type { PermissionAction } from './permission-store.ts';

export interface PermissionModeActionsDeps {
  api: ShanhaiApi | null;
  /** 当前模式（store 的唯一事实源） */
  getMode(): PermissionMode;
  dispatch(action: PermissionAction): void;
  /** 生成 IPC requestId（与 app 内其它域一致） */
  requestId(): string;
}

export interface PermissionModeActions {
  /** 启动 / 打开设置时从主进程读取当前模式；失败保持默认 balanced（fail-safe） */
  load(): Promise<void>;
  /** 切换模式；失败自动回滚并写 modeError */
  set(mode: PermissionMode): Promise<void>;
}

interface ModeGetResult {
  mode?: PermissionMode;
}

interface ModeSetResult {
  mode?: PermissionMode;
  error?: string;
}

export function createPermissionModeActions(
  deps: PermissionModeActionsDeps,
): PermissionModeActions {
  const { api, getMode, dispatch, requestId } = deps;

  return {
    async load(): Promise<void> {
      if (api === null) return;
      try {
        const env = await api.invoke('shanhai.permission.mode.get', {}, requestId());
        if (!env.ok) return;
        const result = env.result as ModeGetResult | undefined;
        if (result?.mode !== undefined) {
          dispatch({ type: 'mode/set', mode: result.mode });
        }
      } catch {
        // 读取失败保持默认 balanced（比默认 open 安全），不打断用户
      }
    },

    async set(mode: PermissionMode): Promise<void> {
      const previous = getMode();
      if (mode === previous) return;

      // ① 乐观更新：先切 UI，再等主进程确认
      dispatch({ type: 'mode/set', mode });
      dispatch({ type: 'setModeBusy', busy: true });
      dispatch({ type: 'setModeError', error: null });

      if (api === null) {
        dispatch({ type: 'mode/set', mode: previous });
        dispatch({ type: 'setModeBusy', busy: false });
        dispatch({ type: 'setModeError', error: '审批模式切换不可用（IPC 未就绪）' });
        return;
      }

      try {
        const env = await api.invoke('shanhai.permission.mode.set', { mode }, requestId());
        const result = env.result as ModeSetResult | undefined;
        // 主进程旧实现会把业务错误放在 ok:true 的 result.error 里 —— 两种都按失败处理
        const bizError = result?.error !== undefined && result.error !== '' ? result.error : null;
        if (!env.ok || bizError !== null) {
          dispatch({ type: 'mode/set', mode: previous });
          dispatch({
            type: 'setModeError',
            error: bizError ?? env.error?.userMessage ?? '切换审批模式失败',
          });
          return;
        }
        // ② 以后端回包为准（避免主进程把模式规范化后 UI 与 Guard 不一致）
        if (result?.mode !== undefined) {
          dispatch({ type: 'mode/set', mode: result.mode });
        }
      } catch (e) {
        // ③ 网络 / 通道异常 → 回滚 + 可读错误
        dispatch({ type: 'mode/set', mode: previous });
        dispatch({ type: 'setModeError', error: (e as Error).message });
      } finally {
        dispatch({ type: 'setModeBusy', busy: false });
      }
    },
  };
}
