// SPEC §13.1 + §11.7：contextBridge 暴露 §13 白名单方法，禁止暴露 ipcRenderer 原始对象。
// 仅暴露白名单方法 + 通道校验。
//
// §19 M5-16 / ADR-0045：白名单含 permission.rules.* 3 条；
//   preload bridge 走通用 invoke<TParams, TResult>(channel, params)，
//   无需为每条 channel 加独立 method 形态（向后兼容：invoke 接受任何 IpcChannel）。
//   （原 task.* 7 条已随 §10.6 v1 下线移除，白名单由 contracts 自动收敛。）

import type {
  BrowserPreviewEventPayload,
  IpcChannel,
  IpcEventEnvelope,
  IpcRequestEnvelope,
  IpcResponseEnvelope,
  MissionEventView,
  SessionId,
  TerminalEventPayload,
} from '@shanhai/contracts';
import { IPC_WHITELIST } from '@shanhai/contracts';

export interface PreloadBridge {
  invoke<TParams = unknown, TResult = unknown>(
    channel: IpcChannel,
    params: TParams,
  ): Promise<IpcResponseEnvelope<TResult>>;
  /**
   * 全局订阅（runtime 级事件 + 未过滤 sessionId 的全量流）。
   *   §13.3 / §19 M5-08：典型 caller 收到事件后按 `env.sessionId` 自行过滤。
   *   多 session 并行时一般用 `subscribeSession(sessionId, handler)` 拿已分组流。
   */
  subscribe<TPayload = unknown>(handler: (payload: TPayload) => void): () => void;
  /**
   * §19 M5-08 / ADR-0042 Step 1：按 sessionId 过滤的事件订阅。
   *   只有该 sessionId 的事件会传给 handler；其它 session 的事件不触发。
   *   切 tab = 切换 `subscribeSession` 的目标 sessionId，原订阅不清空。
   *   返回 unsubscribe 函数。测试可注入 `ipcSubscribe` 接 mock。
   */
  subscribeSession<TPayload = unknown>(
    sessionId: SessionId,
    handler: (payload: TPayload) => void,
  ): () => void;
  /**
   * v1.83+ 阶段 D — 自定义标题栏：订阅窗口状态变化。
   *   main 进程通过 webContents.send('shanhai.window.state', { isMaximized }) 推送，
   *   renderer 收到后切换 max 按钮图标。返回 unsubscribe 函数。
   */
  onWindowState(handler: (payload: { isMaximized: boolean }) => void): () => void;
  /**
   * 任务书（Mission）过程事件：main 进程通过 webContents.send('shanhai.mission.event', event)
   * 推送；返回 unsubscribe。
   */
  onMissionEvent(handler: (event: MissionEventView) => void): () => void;
  /**
   * 浏览器预览投屏（Wave 3c / ADR-0092）：main 进程通过
   * webContents.send('shanhai.browser.preview.event', payload) 推投屏帧 / 下载事件；
   * 返回 unsubscribe。
   */
  onBrowserPreviewEvent(handler: (payload: BrowserPreviewEventPayload) => void): () => void;
  /**
   * 终端镜像（ADR-0094）：main 进程通过 webContents.send('shanhai.terminal.event', payload)
   * 推终端原始输出流（含 ANSI）与状态变化；返回 unsubscribe。
   */
  onTerminalEvent(handler: (payload: TerminalEventPayload) => void): () => void;
  getWhitelistedChannels(): readonly IpcChannel[];
}

export interface PreloadBridgeOptions {
  ipcInvoke: <TParams, TResult>(
    env: IpcRequestEnvelope<TParams>,
  ) => Promise<IpcResponseEnvelope<TResult>>;
  ipcSubscribe: <TPayload>(handler: (payload: TPayload) => void) => () => void;
  /** 任务书事件订阅（缺省 noop，保证旧装配 / 单测向后兼容） */
  ipcMissionSubscribe?: (handler: (payload: MissionEventView) => void) => () => void;
  /** 浏览器预览投屏事件订阅（缺省 noop，保证旧装配 / 单测向后兼容） */
  ipcBrowserPreviewSubscribe?: (
    handler: (payload: BrowserPreviewEventPayload) => void,
  ) => () => void;
  /** 终端镜像事件订阅（ADR-0094；缺省 noop，保证旧装配 / 单测向后兼容） */
  ipcTerminalSubscribe?: (handler: (payload: TerminalEventPayload) => void) => () => void;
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
    subscribeSession<TPayload = unknown>(
      sessionId: SessionId,
      handler: (payload: TPayload) => void,
    ) {
      const off = opts.ipcSubscribe<IpcEventEnvelope<TPayload>>((env) => {
        if (env && env.sessionId === sessionId) handler(env as TPayload);
      });
      return off;
    },
    onWindowState(handler) {
      // 与 preload.js 的 onWindowState 实现保持对称：
      //   单测 / dev mock 直接复用 ipcSubscribe（同 ipcRenderer.on 语义）。
      return opts.ipcSubscribe<{ isMaximized: boolean }>((payload) => {
        handler(payload);
      });
    },
    onMissionEvent(handler) {
      const subscribe = opts.ipcMissionSubscribe;
      if (subscribe === undefined) return () => undefined;
      return subscribe(handler);
    },
    onBrowserPreviewEvent(handler) {
      const subscribe = opts.ipcBrowserPreviewSubscribe;
      if (subscribe === undefined) return () => undefined;
      return subscribe(handler);
    },
    onTerminalEvent(handler) {
      const subscribe = opts.ipcTerminalSubscribe;
      if (subscribe === undefined) return () => undefined;
      return subscribe(handler);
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
  /**
   * @deprecated 历史名称；renderer 端 store 仍按 `onEvent` 消费（见 apps/renderer/src/ipc/bridge.ts）。
   *   保留为别名，避免破坏已经在用 `window.shanhai.subscribe` 的 caller。
   */
  subscribe: <TPayload = unknown>(handler: (payload: TPayload) => void) => () => void;
  /** §C.1 / apps/renderer/src/ipc/bridge.ts：renderer 端契约名 = onEvent。 */
  onEvent: (listener: (env: import('@shanhai/contracts').IpcEventEnvelope) => void) => () => void;
  // §19 M5-08 / ADR-0042 Step 1
  subscribeSession: <TPayload = unknown>(
    sessionId: SessionId,
    handler: (payload: TPayload) => void,
  ) => () => void;
  // v1.83+ 阶段 D — 自定义标题栏：订阅窗口状态变化
  onWindowState: (handler: (payload: { isMaximized: boolean }) => void) => () => void;
  /** 任务书（Mission）过程事件订阅 */
  onMissionEvent: (handler: (event: MissionEventView) => void) => () => void;
  /** 浏览器预览投屏事件订阅（Wave 3c / ADR-0092） */
  onBrowserPreviewEvent: (handler: (payload: BrowserPreviewEventPayload) => void) => () => void;
  /** 终端镜像事件订阅（ADR-0094） */
  onTerminalEvent: (handler: (payload: TerminalEventPayload) => void) => () => void;
  getWhitelistedChannels: () => readonly IpcChannel[];
}

export interface ElectronBridgeBindings {
  /** ipcRenderer.invoke(channel, envelope) → Promise<IpcResponseEnvelope> */
  invoke: (channel: string, envelope: IpcRequestEnvelope) => Promise<IpcResponseEnvelope>;
  /** ipcRenderer.on('shanhai.event', handler) → unsubscribe */
  onEvent: (handler: (env: IpcEventEnvelope) => void) => () => void;
  /** ipcRenderer.on('shanhai.mission.event', handler) → unsubscribe（可选） */
  onMissionEvent?: (handler: (event: MissionEventView) => void) => () => void;
  /** ipcRenderer.on('shanhai.browser.preview.event', handler) → unsubscribe（可选） */
  onBrowserPreviewEvent?: (handler: (payload: BrowserPreviewEventPayload) => void) => () => void;
  /** ipcRenderer.on('shanhai.terminal.event', handler) → unsubscribe（可选，ADR-0094） */
  onTerminalEvent?: (handler: (payload: TerminalEventPayload) => void) => () => void;
}

/**
 * §B.2 阶段：production-ready buildContextBridgeExpose。
 *   接受一个 ElectronBridgeBindings 绑定（由 .cjs preload 注入），
 *   不再走"抛 not bound"的 stub 路径。
 *
 * 用法（preload.cjs）：
 *   const { contextBridge, ipcRenderer } = require('electron');
 *   contextBridge.exposeInMainWorld('shanhai', buildContextBridgeExpose({
 *     invoke: (channel, envelope) => ipcRenderer.invoke(channel, envelope),
 *     onEvent: (handler) => {
 *       const wrapped = (_event, env) => handler(env);
 *       ipcRenderer.on('shanhai.event', wrapped);
 *       return () => ipcRenderer.removeListener('shanhai.event', wrapped);
 *     },
 *   }));
 */
export function buildContextBridgeExpose(bindings: ElectronBridgeBindings): WindowShanhaiApi {
  const bridge = createPreloadBridge({
    // bridge.invoke 内部已生成 requestId + envelope，再调 bindings.invoke(channel, envelope)
    ipcInvoke: ((env: import('@shanhai/contracts').IpcRequestEnvelope) =>
      bindings.invoke(env.channel, env)) as never,
    ipcSubscribe: (handler) => bindings.onEvent((env) => handler(env as never)),
    ...(bindings.onMissionEvent !== undefined
      ? {
          ipcMissionSubscribe: (handler: (payload: MissionEventView) => void) =>
            bindings.onMissionEvent?.(handler) ?? (() => undefined),
        }
      : {}),
    ...(bindings.onBrowserPreviewEvent !== undefined
      ? {
          ipcBrowserPreviewSubscribe: (handler: (payload: BrowserPreviewEventPayload) => void) =>
            bindings.onBrowserPreviewEvent?.(handler) ?? (() => undefined),
        }
      : {}),
    ...(bindings.onTerminalEvent !== undefined
      ? {
          ipcTerminalSubscribe: (handler: (payload: TerminalEventPayload) => void) =>
            bindings.onTerminalEvent?.(handler) ?? (() => undefined),
        }
      : {}),
  });
  return {
    invoke: bridge.invoke,
    // 双名同体：subscribe 是历史名称（§B.3.b 早期），onEvent 是 §C.1 renderer 契约名。
    subscribe: bridge.subscribe,
    onEvent: bridge.subscribe,
    subscribeSession: bridge.subscribeSession,
    onWindowState: bridge.onWindowState,
    onMissionEvent: bridge.onMissionEvent,
    onBrowserPreviewEvent: bridge.onBrowserPreviewEvent,
    onTerminalEvent: bridge.onTerminalEvent,
    getWhitelistedChannels: bridge.getWhitelistedChannels,
  };
}

/** 保留旧签名（不传 bindings 时返回 stub），用于 §A 阶段 fallback / 单测。 */
export function buildContextBridgeExposeStub(): WindowShanhaiApi {
  return buildContextBridgeExpose({
    invoke: async () => {
      throw new Error(
        'shanhai preload: ipc bridge not bound yet (use buildContextBridgeExpose with bindings)',
      );
    },
    onEvent: () => () => undefined,
  });
}

declare global {
  interface Window {
    shanhai?: WindowShanhaiApi;
  }
}
