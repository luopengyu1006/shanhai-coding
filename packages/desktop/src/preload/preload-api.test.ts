import { IPC_WHITELIST } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { assertWhitelisted, createPreloadBridge } from './preload-api.ts';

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
});
