// §remote-v1 — 远程桥单实例租约。
//
//   desktop（托盘常驻）与 `shanhai daemon` 可能同时存在。飞书长连接同一 app 只应
//   有一个消费者，否则事件会被随机分配。用 <dataDir>/remote.lease.json 做跨进程
//   互斥：写入 pid + heartbeat，15s 心跳；60s 无心跳或 pid 已死视为残留可接管。

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const REMOTE_LEASE_FILE = 'remote.lease.json';
export const REMOTE_LEASE_STALE_MS = 60_000;
const HEARTBEAT_MS = 15_000;

export class RemoteLeaseError extends Error {
  readonly code = 'E_REMOTE_LEASE_HELD';

  constructor(pid: number) {
    super(`飞书远程桥已在另一进程运行（pid ${pid}）；请先停用另一端`);
    this.name = 'RemoteLeaseError';
  }
}

interface LeaseFile {
  pid: number;
  heartbeatAt: number;
  startedAt: string;
}

export class RemoteLease {
  private readonly filePath: string;
  private timer: NodeJS.Timeout | null = null;
  private owns = false;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, REMOTE_LEASE_FILE);
  }

  acquire(): void {
    const existing = this.read();
    if (existing !== null && existing.pid !== process.pid) {
      const stale = Date.now() - existing.heartbeatAt > REMOTE_LEASE_STALE_MS;
      if (!stale && isProcessAlive(existing.pid)) {
        throw new RemoteLeaseError(existing.pid);
      }
    }
    this.write();
    this.owns = true;
    this.timer = setInterval(() => {
      if (!this.owns) return;
      try {
        this.write();
      } catch {
        // §0.1 hard rule 10：心跳写失败不崩进程
      }
    }, HEARTBEAT_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  release(): void {
    this.owns = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (existsSync(this.filePath)) {
      try {
        unlinkSync(this.filePath);
      } catch {
        // ignore
      }
    }
  }

  private read(): LeaseFile | null {
    if (!existsSync(this.filePath)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf-8')) as Partial<LeaseFile>;
      if (typeof raw.pid !== 'number' || typeof raw.heartbeatAt !== 'number') return null;
      return {
        pid: raw.pid,
        heartbeatAt: raw.heartbeatAt,
        startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
      };
    } catch {
      return null;
    }
  }

  private write(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(
      this.filePath,
      JSON.stringify({
        pid: process.pid,
        heartbeatAt: Date.now(),
        startedAt: new Date().toISOString(),
      } satisfies LeaseFile),
      'utf-8',
    );
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
