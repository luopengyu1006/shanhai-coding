import { IPC_WHITELIST } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { assertWhitelisted, createPreloadBridge } from './preload-api.ts';

// §19 M5-08 / ADR-0042 Step 1：subscribeSession 的语义是「只有 envelope.sessionId ===
//   所订阅 sessionId 才转发」；不同 session 的事件互不影响。
//   关键边界：
//     1) 同 sessionId 多条 → 全部触达
//     2) 异 sessionId → 不触达
//     3) 缺 sessionId / 非对象 envelope → 跳过（不抛）
//     4) unsubscribe 函数仍由底层 ipcSubscribe 返回 → 调用方控制

// §19 M5-11 / ADR-0043：白名单新增 7 条 channel（task.*）后端 preload 仍走通用 invoke
//   —— 这里只需断言 IPC_WHITELIST 包含新 7 条 channel（向后兼容：invoke 接受任何 IpcChannel）。

describe('Preload bridge', () => {
  it('assertWhitelisted throws on unknown channel', () => {
    expect(() => assertWhitelisted('shanhai.session.listtt')).toThrow();
  });

  it('assertWhitelisted accepts every whitelisted channel', () => {
    for (const c of IPC_WHITELIST) {
      expect(() => assertWhitelisted(c)).not.toThrow();
    }
  });

  it('invoke forwards params and returns response envelope', async () => {
    const ipcInvoke = vi.fn(async (env: { channel: string; params: unknown }) => ({
      channel: env.channel,
      requestId: env['requestId' as keyof typeof env] as string,
      ok: true,
      result: env.params,
      at: new Date().toISOString(),
    }));
    const bridge = createPreloadBridge({
      ipcInvoke: ipcInvoke as never,
      ipcSubscribe: () => () => undefined,
    });
    const r = await bridge.invoke('shanhai.session.list', { foo: 1 });
    expect(r.ok).toBe(true);
    expect(ipcInvoke).toHaveBeenCalledTimes(1);
  });

  it('invoke refuses non-whitelisted channel', async () => {
    const bridge = createPreloadBridge({
      ipcInvoke: async () => {
        throw new Error('should not be called');
      },
      ipcSubscribe: () => () => undefined,
    });
    await expect(bridge.invoke('shanhai.forbidden' as never, {})).rejects.toThrow(
      /forbidden channel/,
    );
  });

  it('subscribe returns an unsubscribe function', () => {
    const bridge = createPreloadBridge({
      ipcInvoke: async () => ({}) as never,
      ipcSubscribe: () => () => undefined,
    });
    const off = bridge.subscribe(() => undefined);
    expect(typeof off).toBe('function');
  });

  it('getWhitelistedChannels returns the canonical list', () => {
    const bridge = createPreloadBridge({
      ipcInvoke: async () => ({}) as never,
      ipcSubscribe: () => () => undefined,
    });
    const list = bridge.getWhitelistedChannels();
    expect(list).toBe(IPC_WHITELIST);
  });

  it('onMissionEvent 转发任务书事件；未注入订阅时安全降级', () => {
    const received: unknown[] = [];
    const slot: { fn: ((event: unknown) => void) | null } = { fn: null };
    const bridge = createPreloadBridge({
      ipcInvoke: async () => ({}) as never,
      ipcSubscribe: () => () => undefined,
      ipcMissionSubscribe: (handler) => {
        slot.fn = handler as (event: unknown) => void;
        return () => undefined;
      },
    });
    bridge.onMissionEvent((event) => received.push(event));
    slot.fn?.({ kind: 'mission.attempt.finished', ts: '', taskId: 'T0.1', data: {} });
    expect(received).toHaveLength(1);

    const fallback = createPreloadBridge({
      ipcInvoke: async () => ({}) as never,
      ipcSubscribe: () => () => undefined,
    });
    expect(typeof fallback.onMissionEvent(() => undefined)).toBe('function');
  });
});

// §19 M5-08 / ADR-0042 Step 1：subscribeSession 行为
describe('Preload bridge — §19 M5-08 subscribeSession', () => {
  it('subscribeSession 只转发匹配 sessionId 的 envelope', () => {
    const received: unknown[] = [];
    const handler = (payload: unknown): void => {
      received.push(payload);
    };
    const captureHolder: { fn: ((env: unknown) => void) | null } = { fn: null };
    const off = (): void => undefined;
    const bridge = createPreloadBridge({
      ipcInvoke: async () => ({}) as never,
      ipcSubscribe: (cb) => {
        captureHolder.fn = cb as (env: unknown) => void;
        return off;
      },
    });
    const retOff = bridge.subscribeSession('sess-A' as never, handler);
    expect(typeof retOff).toBe('function');
    // push 几条：1 条匹配 + 1 条不匹配 + 1 条非对象
    captureHolder.fn?.({ sessionId: 'sess-A', event: { kind: 'text.delta', text: 'hi' }, at: '' });
    captureHolder.fn?.({ sessionId: 'sess-B', event: { kind: 'text.delta', text: 'no' }, at: '' });
    captureHolder.fn?.(null);
    expect(received.length).toBe(1);
    expect((received[0] as { sessionId: string }).sessionId).toBe('sess-A');
  });

  it('subscribeSession 返回的 unsubscribe 由底层 ipcSubscribe 提供', () => {
    let unsubCalled = 0;
    const bridge = createPreloadBridge({
      ipcInvoke: async () => ({}) as never,
      ipcSubscribe: () => () => {
        unsubCalled += 1;
        return () => undefined;
      },
    });
    const off = bridge.subscribeSession('sess-A' as never, () => undefined);
    off();
    expect(unsubCalled).toBe(1);
  });

  it('subscribeSession 与 subscribe（全局）独立，互不影响', () => {
    const aOnly: unknown[] = [];
    const everything: unknown[] = [];
    const filterSlot: { fn: ((env: unknown) => void) | null } = { fn: null };
    const globalSlot: { fn: ((env: unknown) => void) | null } = { fn: null };
    const bridge = createPreloadBridge({
      ipcInvoke: async () => ({}) as never,
      ipcSubscribe: (cb) => {
        // 第一个 subscribeSession 调一次；第二次 subscribe 调一次
        if (filterSlot.fn === null) {
          filterSlot.fn = cb as (env: unknown) => void;
        } else if (globalSlot.fn === null) {
          globalSlot.fn = cb as (env: unknown) => void;
        }
        return () => undefined;
      },
    });
    bridge.subscribeSession('sess-A' as never, (env) => aOnly.push(env));
    bridge.subscribe((env) => everything.push(env));
    filterSlot.fn?.({ sessionId: 'sess-A', event: { kind: 'r' }, at: '' });
    globalSlot.fn?.({ sessionId: 'sess-B', event: { kind: 'r' }, at: '' });
    // filter 只收到 A；global 都收到
    expect(aOnly.length).toBe(1);
    expect(everything.length).toBe(1);
    expect((everything[0] as { sessionId: string }).sessionId).toBe('sess-B');
  });
});
