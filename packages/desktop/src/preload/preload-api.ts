// SPEC §13.1 + §11.7：contextBridge 暴露 §13 白名单方法，禁止暴露 ipcRenderer 原始对象。
// 仅暴露白名单方法 + 通道校验。

import type { IpcChannel, IpcRequestEnvelope, IpcResponseEnvelope } from '@shanhai/contracts';
import { IPC_WHITELIST } from '@shanhai/contracts';

export interface PreloadBridge {
  invoke<TParams = unknown, TResult = unknown>(
    channel: IpcChannel,
    params: TParams,
  ): Promise<IpcResponseEnvelope<TResult>>;
  subscribe<TPayload = unknown>(handler: (payload: TPayload) => void): () => void;
  getWhitelistedChannels(): readonly IpcChannel[];
}

export interface PreloadBridgeOptions {
  ipcInvoke: <TParams, TResult>(
    env: IpcRequestEnvelope<TParams>,
  ) => Promise<IpcResponseEnvelope<TResult>>;
  ipcSubscribe: <TPayload>(handler: (payload: TPayload) => void) => () => void;
}

export function createPreloadBridge(opts: PreloadBridgeOptions): PreloadBridge {
  return {
    async invoke<TParams = unknown, TResult = unknown>(channel: IpcChannel, params: TParams) {
      assertWhitelisted(channel);
      const env: IpcRequestEnvelope<TParams> = {
        channel,
        requestId: cryptoRandomId() as IpcRequestEnvelope['requestId'],
        params,
        at: new Date().toISOString(),
      };
      return opts.ipcInvoke<TParams, TResult>(env);
    },
    subscribe<TPayload = unknown>(handler: (payload: TPayload) => void) {
      return opts.ipcSubscribe<TPayload>(handler);
    },
    getWhitelistedChannels() {
      return IPC_WHITELIST;
    },
  };
}

export function assertWhitelisted(channel: string): asserts channel is IpcChannel {
  if (!IPC_WHITELIST.includes(channel as IpcChannel)) {
    throw new Error(`forbidden channel: ${channel}`);
  }
}

function cryptoRandomId(): string {
  const buf = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i += 1) buf[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface WindowShanhaiApi {
  invoke: <TParams = unknown, TResult = unknown>(
    channel: IpcChannel,
    params: TParams,
  ) => Promise<IpcResponseEnvelope<TResult>>;
  subscribe: <TPayload = unknown>(handler: (payload: TPayload) => void) => () => void;
  getWhitelistedChannels: () => readonly IpcChannel[];
}

export function buildContextBridgeExpose(): WindowShanhaiApi {
  const bridge = createPreloadBridge({
    ipcInvoke: async () => {
      throw new Error('ipcInvoke not bound');
    },
    ipcSubscribe: () => () => undefined,
  });
  return {
    invoke: bridge.invoke,
    subscribe: bridge.subscribe,
    getWhitelistedChannels: bridge.getWhitelistedChannels,
  };
}

declare global {
  interface Window {
    shanhai?: WindowShanhaiApi;
  }
}
