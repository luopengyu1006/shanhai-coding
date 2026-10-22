// P5 测试 —— memoryd 传输 / 鉴权 / 超时降级
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryDaemon } from './memory-daemon.ts';
import { MemoryDaemonClient } from './memory-daemon-client.ts';

function pipePath(name: string): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\shanhai-test-${name}-${process.pid}`
    : `/tmp/shanhai-test-${name}-${process.pid}.sock`;
}

const running: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of running.splice(0)) await close();
});

describe('memoryd daemon/client', () => {
  it('token 正确时返回结果，错误时拒绝', async () => {
    const token = randomBytes(8).toString('hex');
    const path = pipePath('auth');
    const daemon = new MemoryDaemon({
      pipePath: path,
      token,
      handle: (req) => (req.method === 'health' ? { ok: true } : null),
    });
    await daemon.start();
    running.push(() => daemon.close());

    const client = new MemoryDaemonClient({ pipePath: path, token });
    const health = await client.call<{ ok: boolean }>('health');
    expect(health?.ok).toBe(true);

    const bad = new MemoryDaemonClient({ pipePath: path, token: 'wrong-token' });
    expect(await bad.call('health')).toBeNull();
  });

  it('服务不可用 / 超时 → 返回 null（调用方回退本地）', async () => {
    const client = new MemoryDaemonClient({
      pipePath: pipePath('missing'),
      token: 'x',
      timeoutMs: 30,
    });
    const started = Date.now();
    expect(await client.call('health')).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('close 后有活跃连接也不会挂起', async () => {
    const token = randomBytes(8).toString('hex');
    const path = pipePath('close-busy');
    const daemon = new MemoryDaemon({
      pipePath: path,
      token,
      handle: () => ({ ok: true }),
    });
    await daemon.start();

    const socket = connect(path);
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));

    const started = Date.now();
    await daemon.close();
    expect(Date.now() - started).toBeLessThan(2000);
    socket.destroy();
  });

  it('close 后可在同一路径重新启动', async () => {
    const token = randomBytes(8).toString('hex');
    const path = pipePath('restart');
    const daemon = new MemoryDaemon({
      pipePath: path,
      token,
      handle: () => ({ ok: true }),
    });
    await daemon.start();
    await daemon.close();

    // 同路径再启动：Unix 下验证 socket 文件已清理，Windows 下验证 pipe 已释放
    await daemon.start();
    running.push(() => daemon.close());
    const client = new MemoryDaemonClient({ pipePath: path, token });
    const result = await client.call<{ ok: boolean }>('health');
    expect(result?.ok).toBe(true);
  });
});
