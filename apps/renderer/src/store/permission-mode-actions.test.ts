/**
 * 审批模式 action creators — store 方案的回滚 / 错误提示回归测试。
 *
 *   覆盖：
 *     - load：主进程返回 mode → 写 store；失败保持 balanced
 *     - set 成功：乐观更新 → 以回包为准 → 清错
 *     - set 失败：env.ok=false / 旧式 result.error / Promise reject / api=null
 *       → mode 回滚到切换前 + modeError 可读 + modeBusy 复位
 */
import type { IpcResponseEnvelope } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { PermissionMode } from '../app/permission-rules.tsx';
import type { ShanhaiApi } from '../ipc/bridge.ts';
import {
  createPermissionModeActions,
  type PermissionModeActionsDeps,
} from './permission-mode-actions.ts';
import { createPermissionStore } from './permission-store.ts';

type PermissionStore = ReturnType<typeof createPermissionStore>;

type InvokeFn = (
  channel: string,
  params: unknown,
) => Promise<IpcResponseEnvelope<unknown, unknown>>;

function makeApi(invoke: InvokeFn): ShanhaiApi {
  return {
    invoke: (channel, params) => invoke(channel, params),
    onEvent: () => () => undefined,
  } as ShanhaiApi;
}

function ok(channel: string, result: unknown): IpcResponseEnvelope<unknown, unknown> {
  return {
    channel,
    requestId: 'rid',
    ok: true,
    result,
    at: '2026-10-01T00:00:00.000Z',
  } as IpcResponseEnvelope<unknown, unknown>;
}

function fail(channel: string, userMessage: string): IpcResponseEnvelope<unknown, unknown> {
  return {
    channel,
    requestId: 'rid',
    ok: false,
    error: { code: 'E_INTERNAL', userMessage, retryable: false },
    at: '2026-10-01T00:00:00.000Z',
  } as IpcResponseEnvelope<unknown, unknown>;
}

interface Setup {
  store: PermissionStore;
  actions: ReturnType<typeof createPermissionModeActions>;
  calls: Array<{ channel: string; params: unknown }>;
}

function setup(invoke?: InvokeFn, mode: PermissionMode = 'balanced'): Setup {
  const store = createPermissionStore();
  if (mode !== 'balanced') store.dispatch({ type: 'mode/set', mode });
  const calls: Array<{ channel: string; params: unknown }> = [];
  let seq = 0;
  const deps: PermissionModeActionsDeps = {
    api: invoke
      ? makeApi((channel, params) => {
          calls.push({ channel, params });
          return invoke(channel, params);
        })
      : null,
    getMode: () => store.getState().mode,
    dispatch: (action) => store.dispatch(action),
    requestId: () => {
      seq += 1;
      return `rid-${seq}`;
    },
  };
  return { store, actions: createPermissionModeActions(deps), calls };
}

describe('permission-mode-actions.load', () => {
  it('主进程返回 mode → 写 store', async () => {
    const { store, actions, calls } = setup(async (channel) => ok(channel, { mode: 'strict' }));
    await actions.load();
    expect(calls[0]?.channel).toBe('shanhai.permission.mode.get');
    expect(store.getState().mode).toBe('strict');
  });

  it('读取失败 → 保持默认 balanced（不抛）', async () => {
    const { store, actions } = setup(async (channel) => fail(channel, 'boom'));
    await actions.load();
    expect(store.getState().mode).toBe('balanced');
    expect(store.getState().modeError).toBeNull();
  });
});

describe('permission-mode-actions.set — 成功路径', () => {
  it('乐观更新 → 回包确认 → 清错 / 复位 busy', async () => {
    let optimisticMode: PermissionMode | null = null;
    let optimisticBusy = false;
    const { store, actions, calls } = setup(async (channel) => {
      optimisticMode = store.getState().mode;
      optimisticBusy = store.getState().modeBusy;
      return ok(channel, { mode: 'open' });
    });

    await actions.set('open');

    expect(optimisticMode).toBe('open');
    expect(optimisticBusy).toBe(true);
    expect(calls[0]?.channel).toBe('shanhai.permission.mode.set');
    expect(calls[0]?.params).toEqual({ mode: 'open' });
    expect(store.getState().mode).toBe('open');
    expect(store.getState().modeBusy).toBe(false);
    expect(store.getState().modeError).toBeNull();
  });

  it('以主进程回包模式为准（后端规范化不丢）', async () => {
    const { store, actions } = setup(async (channel) => ok(channel, { mode: 'balanced' }));
    await actions.set('open');
    expect(store.getState().mode).toBe('balanced');
  });

  it('点击当前模式 → no-op，不发请求', async () => {
    const { store, actions, calls } = setup(async (channel) => ok(channel, { mode: 'open' }));
    await actions.set('balanced');
    expect(calls).toEqual([]);
    expect(store.getState().mode).toBe('balanced');
  });
});

describe('permission-mode-actions.set — 失败回滚 + 错误提示', () => {
  it('env.ok=false → 回滚 + userMessage', async () => {
    const { store, actions } = setup(async (channel) => fail(channel, '磁盘只读'));
    await actions.set('open');
    expect(store.getState().mode).toBe('balanced');
    expect(store.getState().modeError).toBe('磁盘只读');
    expect(store.getState().modeBusy).toBe(false);
  });

  it('旧式 ok:true + result.error → 仍按失败回滚', async () => {
    const { store, actions } = setup(async (channel) =>
      ok(channel, { error: 'permission.mode.set: invalid mode' }),
    );
    await actions.set('strict');
    expect(store.getState().mode).toBe('balanced');
    expect(store.getState().modeError).toBe('permission.mode.set: invalid mode');
  });

  it('Promise reject → 回滚 + 异常信息', async () => {
    const { store, actions } = setup(async () => {
      throw new Error('ipc channel closed');
    });
    await actions.set('open');
    expect(store.getState().mode).toBe('balanced');
    expect(store.getState().modeError).toBe('ipc channel closed');
    expect(store.getState().modeBusy).toBe(false);
  });

  it('api=null → 回滚 + 可读错误', async () => {
    const { store, actions } = setup(undefined);
    await actions.set('open');
    expect(store.getState().mode).toBe('balanced');
    expect(store.getState().modeError).toContain('IPC 未就绪');
    expect(store.getState().modeBusy).toBe(false);
  });

  it('回滚目标是切换前的模式（不是默认值）', async () => {
    const { store, actions } = setup(async (channel) => fail(channel, 'nope'), 'strict');
    await actions.set('open');
    expect(store.getState().mode).toBe('strict');
  });
});
