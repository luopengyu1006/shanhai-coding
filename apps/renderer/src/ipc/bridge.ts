/**
 * §C.1 — IPC bridge 类型（renderer 端对 window.shanhai 的契约）
 *
 *  与 packages/desktop/src/preload/preload-api.ts 同步：
 *    - invoke<TReq, TRes>(channel, req) → Promise<IpcResponseEnvelope<TRes>>
 *    - onEvent(env) → () => void  （unsub）
 *
 *  本文件只放类型 + 工厂；运行时由 entry.tsx 调 createIpcBridge(window.shanhai) 构造。
 *  测试用 createStubBridge() 注入 fake 实现。
 */
import type {
  BrowserPreviewEventPayload,
  IpcChannel,
  IpcEventEnvelope,
  IpcRequestEnvelope,
  IpcResponseEnvelope,
  MissionEventView,
  RendererEvent,
  SessionId,
  TerminalEventPayload,
} from '@shanhai/contracts';

export interface ShanhaiApi {
  /**
   * §B.1 + §B.5：renderer → main invoke。
   *   preload 端把 channel + params 包成 IpcRequestEnvelope，main 端 ipcMain.handle 解析。
   *   返完整 IpcResponseEnvelope（含 requestId / at / ok / result | error）。
   *   TResult 用 unknown 形态；caller 在调用处通过 `as IpcResponseEnvelope<TResult>` 强转。
   *   （契约层不引 generic — generic 在 renderer 端会因 stub / preload 形态差异触发 TS 协变问题）
   */
  invoke: (
    channel: IpcChannel,
    params: unknown,
    requestId: string,
  ) => Promise<IpcResponseEnvelope<unknown, unknown>>;
  /**
   * §B.3.b + §B.3.c：main → renderer 事件订阅。
   *   preload 端 ipcRenderer.on('shanhai.event', listener) → 收到 IpcEventEnvelope。
   *   返 unsub 函数；store 在 unmount 时调。
   */
  onEvent: (listener: (env: IpcEventEnvelope) => void) => () => void;
  /**
   * v1.83+ 阶段 D — 自定义标题栏：订阅窗口状态变化（maximize / unmaximize / fullscreen）。
   *   payload 是 { isMaximized: boolean }；返回 unsub。
   *   preload 端 ipcRenderer.on('shanhai.window.state', listener)。
   */
  onWindowState?: (handler: (payload: { isMaximized: boolean }) => void) => () => void;
  /**
   * 任务书（Mission）过程事件订阅；preload 端监听 shanhai.mission.event。
   *   旧装配 / 单测未实现时缺省 → 不订阅（面板仍可通过最终结果刷新）。
   */
  onMissionEvent?: (handler: (event: MissionEventView) => void) => () => void;
  /**
   * 浏览器预览投屏事件订阅（Wave 3c / ADR-0092）；preload 端监听
   * shanhai.browser.preview.event（投屏帧 / 下载事件）。
   *   旧装配 / 单测未实现时缺省 → 面板显示「预览未开启」。
   */
  onBrowserPreviewEvent?: (handler: (payload: BrowserPreviewEventPayload) => void) => () => void;
  /**
   * 终端镜像事件订阅（ADR-0094）；preload 端监听 shanhai.terminal.event
   * （终端原始输出流 / 状态变化）。旧装配 / 单测未实现时缺省 → 面板显示「镜像不可用」。
   */
  onTerminalEvent?: (handler: (payload: TerminalEventPayload) => void) => () => void;
  /**
   * 权限规则变化订阅（Guard addRule/removeRule 后由 main 推 shanhai.permission.changed）。
   *   旧装配缺失时缺省 → 仅依赖「打开设置时刷新」。
   */
  onPermissionChanged?: (handler: () => void) => () => void;
  /**
   * Electron 33 起 File.path 已移除；附件通过 preload 的 webUtils.getPathForFile
   * 取本地绝对路径，交给主进程 ingest。浏览器 / 单测环境可缺省。
   */
  getFilePath?: (file: File) => string;
}

export interface ShanhaiApiWindow {
  readonly shanhai: ShanhaiApi;
}

declare global {
  // §C.1：window.shanhai 由 preload 注入；类型在 entry.tsx 通过 ShanhaiApiWindow 强校验
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions, vars-on-top, no-var
  var shanhai: ShanhaiApi | undefined;
}

/**
 * §C.1：构造 IpcRequestEnvelope（preload 端做的事搬到这里，方便单测 mock）。
 *   requestId 由 caller（hook）生成；时间戳统一 ISO。
 */
export function makeRequestEnvelope<TParams>(
  channel: IpcChannel,
  params: TParams,
  requestId: string,
): IpcRequestEnvelope<TParams> {
  return {
    channel,
    requestId: requestId as IpcRequestEnvelope<TParams>['requestId'],
    params,
    at: new Date().toISOString() as IpcRequestEnvelope<TParams>['at'],
  };
}

/**
 * §C.1：从 window.shanhai 取真 bridge。
 *   缺 shanhai（dev mode / 没接 preload）时返回 null；caller 决定降级（fallback noop）还是抛错。
 */
export function createWindowBridge(): ShanhaiApi | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as ShanhaiApiWindow;
  return w.shanhai ?? null;
}

/**
 * §C.1：单测 / dev mode 用的 stub bridge。
 *   invoke 走 userInvokes / onEvent 走 userEvents 队列；caller 控制返回值。
 */
export function createStubBridge(): ShanhaiApi & {
  /** 替换 invoke 行为（用于模拟 E_NOT_IMPLEMENTED 等） */
  setInvokeHandler: (
    fn: (channel: IpcChannel, params: unknown, requestId: string) => Promise<IpcResponseEnvelope>,
  ) => void;
  /** 手动派发一条事件（测试用） */
  emitEvent: (sessionId: SessionId, event: RendererEvent) => void;
  /** 手动派发一条 mission 过程事件（测试用） */
  emitMissionEvent: (event: MissionEventView) => void;
  /** 手动派发一次窗口状态变化（测试用） */
  __emitWindowState: (payload: { isMaximized: boolean }) => void;
  /** 手动派发一次 permission.changed（测试用） */
  __emitPermissionChanged: () => void;
  /** 测试断言：累计 invoke 调用 */
  invocations: Array<{ channel: IpcChannel; params: unknown; requestId: string }>;
} {
  let invokeHandler: (
    channel: IpcChannel,
    params: unknown,
    requestId: string,
  ) => Promise<IpcResponseEnvelope> = async (channel, _params, requestId) => ({
    channel,
    requestId: requestId as IpcResponseEnvelope['requestId'],
    ok: true,
    result: { stub: true, channel } as never,
    at: new Date().toISOString() as IpcResponseEnvelope['at'],
  });
  const invocations: Array<{ channel: IpcChannel; params: unknown; requestId: string }> = [];
  const eventListeners = new Set<(env: IpcEventEnvelope) => void>();
  const windowStateListeners = new Set<(payload: { isMaximized: boolean }) => void>();
  const missionListeners = new Set<(event: MissionEventView) => void>();
  const browserPreviewListeners = new Set<(payload: BrowserPreviewEventPayload) => void>();
  const terminalListeners = new Set<(payload: TerminalEventPayload) => void>();
  const permissionChangedListeners = new Set<() => void>();
  return {
    invocations,
    setInvokeHandler(fn) {
      invokeHandler = fn;
    },
    emitEvent(sessionId, event) {
      const env: IpcEventEnvelope = {
        channel: 'shanhai.event',
        sessionId,
        event,
        at: new Date().toISOString() as IpcEventEnvelope['at'],
      };
      for (const l of eventListeners) l(env);
    },
    emitMissionEvent(event) {
      for (const l of missionListeners) l(event);
    },
    async invoke(channel, params, requestId) {
      invocations.push({ channel, params, requestId });
      return invokeHandler(channel, params, requestId);
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onWindowState(handler) {
      windowStateListeners.add(handler);
      return () => {
        windowStateListeners.delete(handler);
      };
    },
    onPermissionChanged(handler) {
      permissionChangedListeners.add(handler);
      return () => {
        permissionChangedListeners.delete(handler);
      };
    },
    onMissionEvent(handler) {
      missionListeners.add(handler);
      return () => {
        missionListeners.delete(handler);
      };
    },
    onBrowserPreviewEvent(handler) {
      browserPreviewListeners.add(handler);
      return () => {
        browserPreviewListeners.delete(handler);
      };
    },
    onTerminalEvent(handler) {
      terminalListeners.add(handler);
      return () => {
        terminalListeners.delete(handler);
      };
    },
    // §P2-AUTO 测试用：手动派发一次窗口状态变化
    __emitWindowState(payload) {
      for (const l of windowStateListeners) l(payload);
    },
    __emitPermissionChanged() {
      for (const l of permissionChangedListeners) l();
    },
    __emitBrowserPreviewEvent(payload) {
      for (const l of browserPreviewListeners) l(payload);
    },
    __emitTerminalEvent(payload) {
      for (const l of terminalListeners) l(payload);
    },
  } as ShanhaiApi & {
    setInvokeHandler: (
      fn: (channel: IpcChannel, params: unknown, requestId: string) => Promise<IpcResponseEnvelope>,
    ) => void;
    emitEvent: (sessionId: SessionId, event: RendererEvent) => void;
    emitMissionEvent: (event: MissionEventView) => void;
    invocations: Array<{ channel: IpcChannel; params: unknown; requestId: string }>;
    __emitWindowState: (payload: { isMaximized: boolean }) => void;
    __emitPermissionChanged: () => void;
    __emitBrowserPreviewEvent: (payload: BrowserPreviewEventPayload) => void;
    __emitTerminalEvent: (payload: TerminalEventPayload) => void;
  };
}
