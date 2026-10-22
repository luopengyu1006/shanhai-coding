// P5 — memoryd：记忆外置服务的进程内核心
//
//   目标：把「记忆读写」从桌面主进程里解耦，应用关闭后仍可固化 / 复盘。
//   传输：Windows 命名管道 / Unix domain socket（禁止监听公网端口）。
//   协议：NDJSON，一行一个请求 / 一行一个响应。
//     → {"id":"1","token":"...","method":"recall","params":{...}}
//     ← {"id":"1","ok":true,"result":{...}}
//
//   安全：
//     * 每次安装生成 token，常量时间比较
//     * 只接受本地 pipe / socket
//     * 失败只回错误包，不让异常打断服务
//
//   本模块只负责传输与鉴权；业务方法由调用方注入（见 createMemoryDaemonHandler）。

import { timingSafeEqual } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';

export interface MemoryDaemonRequest {
  id?: string;
  method: string;
  params?: unknown;
}

export interface MemoryDaemonOptions {
  pipePath: string;
  token: string;
  handle: (request: MemoryDaemonRequest) => Promise<unknown> | unknown;
  onError?: (err: Error) => void;
  // 单条响应上限（防止异常大对象把客户端拖死）
  maxLineBytes?: number;
}

export class MemoryDaemon {
  private readonly options: MemoryDaemonOptions;
  private server: Server | null = null;
  // 跟踪活跃连接：close() 时必须主动断开，否则 server.close 会一直等待长连接
  private readonly sockets = new Set<Socket>();

  constructor(options: MemoryDaemonOptions) {
    this.options = options;
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        server.on('error', (err) => this.options.onError?.(err));
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.options.pipePath);
    });
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    // 先断开客户端长连接，否则 server.close 回调不会触发
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // Unix domain socket 文件不会随进程退出自动删除；残留会导致下次 listen 报 EADDRINUSE
    if (process.platform !== 'win32') {
      try {
        unlinkSync(this.options.pipePath);
      } catch {
        // 文件不存在 / 已被清理 → 忽略
      }
    }
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    let buffer = '';
    const maxBytes = this.options.maxLineBytes ?? 4 * 1024 * 1024;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > maxBytes) {
        socket.destroy();
        return;
      }
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) void this.dispatch(socket, line);
        index = buffer.indexOf('\n');
      }
    });
    socket.on('error', () => undefined);
  }

  private async dispatch(socket: Socket, line: string): Promise<void> {
    let requestId: string | undefined;
    try {
      const parsed = JSON.parse(line) as {
        id?: unknown;
        token?: unknown;
        method?: unknown;
        params?: unknown;
      };
      requestId = typeof parsed.id === 'string' ? parsed.id : undefined;
      if (!this.tokenMatches(parsed.token)) {
        this.respond(socket, { id: requestId, ok: false, error: { message: 'unauthorized' } });
        return;
      }
      if (typeof parsed.method !== 'string' || parsed.method.length === 0) {
        this.respond(socket, {
          id: requestId,
          ok: false,
          error: { message: 'method required' },
        });
        return;
      }
      const result = await this.options.handle({
        ...(requestId ? { id: requestId } : {}),
        method: parsed.method,
        params: parsed.params,
      });
      this.respond(socket, { id: requestId, ok: true, result });
    } catch (e) {
      this.options.onError?.(e as Error);
      this.respond(socket, {
        id: requestId,
        ok: false,
        error: { message: e instanceof Error ? e.message : String(e) },
      });
    }
  }

  private tokenMatches(token: unknown): boolean {
    if (typeof token !== 'string') return false;
    const a = Buffer.from(token);
    const b = Buffer.from(this.options.token);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private respond(socket: Socket, payload: unknown): void {
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // 客户端已断开
    }
  }
}
