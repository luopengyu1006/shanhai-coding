import { BrowserAgentError } from '../util/errors.ts';
import type { Logger } from '../util/logger.ts';

export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId: string | undefined;
}

export interface CdpSendOptions {
  sessionId?: string;
  timeoutMs?: number;
}

export interface CdpErrorPayload {
  code: number;
  message: string;
  data?: string;
}

export class CdpCommandError extends BrowserAgentError {
  readonly cdpCode: number;
  readonly method: string;

  constructor(method: string, payload: CdpErrorPayload) {
    super('CDP_ERROR', `${method} failed (${payload.code}): ${payload.message}`, {
      details: { method, cdpCode: payload.code, data: payload.data },
    });
    this.name = 'CdpCommandError';
    this.cdpCode = payload.code;
    this.method = method;
  }
}

interface WebSocketLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

type WebSocketCtor = new (url: string) => WebSocketLike;

interface PendingCommand {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: CdpErrorPayload;
}

const WS_OPEN = 1;

/**
 * 全局 WebSocket 缺失时的 ws 包兜底（ADR-0090 架构必需）：
 *   browser-host 以 `process.execPath + ELECTRON_RUN_AS_NODE=1` 运行（不依赖用户
 *   机器的全局 Node）——Electron 33 内嵌 Node 20.18，无全局 WebSocket（Node 22+ 才有）
 *   → 桌面 / 打包态 CDP 连接一律走此兜底（2026-11-17 真实会话实测：预览面板
 *   browser_preview 报 CDP_CONNECT_FAILED 才暴露）。ws 为纯 JS、无构建脚本，
 *   事件形状与既有 helpers 兼容（message.data Buffer / close.code+reason / error.message）。
 */
let wsFallback: WebSocketCtor | null | undefined;

async function resolveWebSocketCtor(): Promise<WebSocketCtor> {
  const globalCtor = (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
  if (globalCtor !== undefined) return globalCtor;
  if (wsFallback === undefined) {
    try {
      // ESM（dist 编译产物）与 CJS 互操作都要兼容：ws 是 CJS，ESM 导入挂 default
      const mod = (await import('ws')) as unknown as {
        default?: WebSocketCtor;
        WebSocket?: WebSocketCtor;
      };
      wsFallback = mod.default ?? mod.WebSocket ?? null;
    } catch {
      wsFallback = null;
    }
  }
  if (wsFallback === null) {
    throw new BrowserAgentError(
      'CDP_CONNECT_FAILED',
      '当前运行时无全局 WebSocket（Node < 22，如 Electron-as-node）且 ws 兜底包不可用，CDP 无法连接',
    );
  }
  return wsFallback;
}

/**
 * raw CDP over WebSocket。
 *
 * 设计要点（对应方案 C-01/C-02/§5.2）：
 *  - 串行命令队列：本地单用户下不追求并发吞吐，换取确定性的错误归因；
 *  - flatten session 路由：所有 attached target 共用一条 WebSocket，用消息级 sessionId 分发；
 *  - 超时与断线：任何 pending 命令在断线时立即 reject，避免上层永久挂起。
 */
export class CdpClient {
  private readonly logger: Logger;
  private socket: WebSocketLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventHandlers = new Set<(event: CdpEvent) => void>();
  private readonly methodHandlers = new Map<string, Set<(event: CdpEvent) => void>>();
  private readonly closeHandlers = new Set<(reason: string) => void>();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private closeReason: string | null = null;

  constructor(logger: Logger) {
    this.logger = logger.child('cdp');
  }

  get connected(): boolean {
    return !this.closed && this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  get disconnectReason(): string | null {
    return this.closeReason;
  }

  async connect(wsUrl: string, timeoutMs = 15_000): Promise<void> {
    if (this.socket !== null && !this.closed) {
      throw new BrowserAgentError('CDP_CONNECT_FAILED', 'CDP client already connected');
    }
    this.socket = null;
    const Ctor = await resolveWebSocketCtor();

    const socket = new Ctor(wsUrl);
    this.socket = socket;
    this.closed = false;
    this.closeReason = null;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.failClose('connect timeout');
        reject(new BrowserAgentError('CDP_CONNECT_FAILED', `连接 CDP 超时：${wsUrl}`));
      }, timeoutMs);

      const onOpen = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const onError = (event: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const message = extractSocketErrorMessage(event);
        this.failClose(message);
        reject(new BrowserAgentError('CDP_CONNECT_FAILED', `连接 CDP 失败：${message}`));
      };

      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
    });

    socket.addEventListener('message', (event) => {
      void this.handleSocketMessage(event);
    });
    socket.addEventListener('close', (event) => {
      const reason = extractCloseReason(event);
      this.handleSocketClose(reason);
    });
    this.logger.debug('CDP connected', { wsUrl });
  }

  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: CdpSendOptions = {},
  ): Promise<T> {
    const task = this.tail.then(async () => this.sendNow<T>(method, params, options));
    // 无论成功失败都推进队列，避免一次失败卡死后续命令。
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async sendNow<T>(
    method: string,
    params: Record<string, unknown>,
    options: CdpSendOptions,
  ): Promise<T> {
    const socket = this.socket;
    if (socket === null || this.closed || socket.readyState !== WS_OPEN) {
      throw new BrowserAgentError(
        'CDP_DISCONNECTED',
        `CDP 连接不可用（${this.closeReason ?? 'unknown'}），命令 ${method} 未发送`,
      );
    }

    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const message: Record<string, unknown> = { id, method, params };
    if (options.sessionId !== undefined) message['sessionId'] = options.sessionId;

    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BrowserAgentError('CDP_TIMEOUT', `CDP 命令超时（${timeoutMs}ms）：${method}`, {
            details: { method, timeoutMs, sessionId: options.sessionId ?? null },
          }),
        );
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });

    try {
      socket.send(JSON.stringify(message));
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
      }
      throw new BrowserAgentError('CDP_DISCONNECTED', `发送 CDP 命令失败：${method}`, {
        cause: error,
      });
    }

    return result;
  }

  onEvent(handler: (event: CdpEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onMethod(method: string, handler: (event: CdpEvent) => void): () => void {
    const set = this.methodHandlers.get(method) ?? new Set<(event: CdpEvent) => void>();
    set.add(handler);
    this.methodHandlers.set(method, set);
    return () => {
      const current = this.methodHandlers.get(method);
      if (current === undefined) return;
      current.delete(handler);
      if (current.size === 0) this.methodHandlers.delete(method);
    };
  }

  onClose(handler: (reason: string) => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  /** 注册监听并等待首个匹配事件；调用方应在触发动作前调用本方法。 */
  waitFor<T = Record<string, unknown>>(
    method: string,
    predicate: (event: CdpEvent) => boolean = () => true,
    timeoutMs = 10_000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const cleanup = this.onMethod(method, (event) => {
        if (done || !predicate(event)) return;
        done = true;
        clearTimeout(timer);
        cleanup();
        resolve(event.params as T);
      });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(
          new BrowserAgentError('CDP_TIMEOUT', `等待事件超时（${timeoutMs}ms）：${method}`, {
            details: { method, timeoutMs },
          }),
        );
      }, timeoutMs);
    });
  }

  async close(): Promise<void> {
    const socket = this.socket;
    if (socket === null) return;
    this.handleSocketClose('client close');
    this.socket = null;
    try {
      socket.close(1000, 'client close');
    } catch {
      // ignore
    }
  }

  private async handleSocketMessage(event: unknown): Promise<void> {
    let text: string;
    try {
      text = await socketDataToText(event);
    } catch (error) {
      this.logger.warn('无法读取 CDP 消息', { error: (error as Error).message });
      return;
    }
    let message: CdpMessage;
    try {
      message = JSON.parse(text) as CdpMessage;
    } catch {
      this.logger.warn('收到非法 CDP JSON', { length: text.length });
      return;
    }

    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error !== undefined) {
        pending.reject(new CdpCommandError(pending.method, message.error));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method !== 'string') return;
    const cdpEvent: CdpEvent = {
      method: message.method,
      params: message.params ?? {},
      sessionId: message.sessionId,
    };
    for (const handler of this.eventHandlers) {
      try {
        handler(cdpEvent);
      } catch (error) {
        this.logger.warn('CDP 事件处理器抛错', {
          method: cdpEvent.method,
          error: (error as Error).message,
        });
      }
    }
    const handlers = this.methodHandlers.get(cdpEvent.method);
    if (handlers !== undefined) {
      for (const handler of [...handlers]) {
        try {
          handler(cdpEvent);
        } catch (error) {
          this.logger.warn('CDP 方法处理器抛错', {
            method: cdpEvent.method,
            error: (error as Error).message,
          });
        }
      }
    }
  }

  private handleSocketClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        new BrowserAgentError('CDP_DISCONNECTED', `CDP 连接断开：${reason}`, {
          details: { method: pending.method, id },
          recoverable: true,
        }),
      );
    }
    this.pending.clear();
    for (const handler of this.closeHandlers) {
      try {
        handler(reason);
      } catch {
        // ignore
      }
    }
    this.logger.warn('CDP disconnected', { reason });
  }

  private failClose(reason: string): void {
    this.handleSocketClose(reason);
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // ignore
    }
  }
}

async function socketDataToText(event: unknown): Promise<string> {
  const data = (event as { data?: unknown }).data;
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  const maybeBlob = data as { text?: () => Promise<string> } | null;
  if (maybeBlob !== null && typeof maybeBlob.text === 'function') return maybeBlob.text();
  return String(data);
}

function extractCloseReason(event: unknown): string {
  const e = event as { reason?: unknown; code?: unknown };
  const reason = typeof e.reason === 'string' && e.reason.length > 0 ? e.reason : 'socket closed';
  return typeof e.code === 'number' ? `${reason} (code ${e.code})` : reason;
}

function extractSocketErrorMessage(event: unknown): string {
  const e = event as { message?: unknown; error?: { message?: unknown } };
  if (typeof e.error?.message === 'string') return e.error.message;
  if (typeof e.message === 'string') return e.message;
  return 'websocket error';
}
