// P5 — memoryd 客户端：超时降级 + 本地回退
//
//   约束（§10.3）：
//     * recall p95 < 50ms；超时 → 返回 null，调用方用本地 Pack / 跳过 Volatile
//     * 服务不可用 → 整个记忆模块静默关闭，不阻塞 run
//     * 每次调用独立连接（控制面低频；避免长连接状态机把失败模式复杂化）

import { connect, type Socket } from 'node:net';

export interface MemoryDaemonClientOptions {
  pipePath: string;
  token: string;
  timeoutMs?: number;
}

export class MemoryDaemonClient {
  private readonly options: Required<MemoryDaemonClientOptions>;
  private seq = 0;

  constructor(options: MemoryDaemonClientOptions) {
    this.options = {
      pipePath: options.pipePath,
      token: options.token,
      timeoutMs: options.timeoutMs ?? 50,
    };
  }

  /**
   * 调用远端方法。超时 / 连接失败 / 服务端错误 → null（调用方回退本地路径）。
   * 不抛出异常，保证记忆模块永远不会阻塞 run。
   */
  async call<T>(method: string, params?: unknown): Promise<T | null> {
    this.seq += 1;
    const id = String(this.seq);
    try {
      const line = await this.roundTrip(id, method, params);
      if (!line) return null;
      const response = JSON.parse(line) as {
        id?: string;
        ok?: boolean;
        result?: unknown;
        error?: { message?: string };
      };
      if (response.id !== id || response.ok !== true) return null;
      return (response.result ?? null) as T | null;
    } catch {
      return null;
    }
  }

  private roundTrip(id: string, method: string, params: unknown): Promise<string | null> {
    return new Promise((resolve) => {
      let settled = false;
      let buffer = '';
      const socket: Socket = connect(this.options.pipePath);
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), this.options.timeoutMs);

      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(`${JSON.stringify({ id, token: this.options.token, method, params })}\n`);
      });
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const index = buffer.indexOf('\n');
        if (index !== -1) finish(buffer.slice(0, index));
      });
      socket.on('error', () => finish(null));
      socket.on('close', () => finish(null));
    });
  }
}
