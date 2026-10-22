// CLI daemon 生命周期测试：常驻标记与优雅关闭只生效一次
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  markDaemonRunning,
  resetDaemonLifecycle,
  shouldKeepProcessAlive,
  shutdownDaemon,
} from './daemon-lifecycle.ts';

afterEach(() => resetDaemonLifecycle());

describe('daemon-lifecycle', () => {
  it('默认一次性命令：不常驻', () => {
    expect(shouldKeepProcessAlive()).toBe(false);
  });

  it('标记后常驻，shutdown 后恢复为一次性', async () => {
    const close = vi.fn(async () => undefined);
    markDaemonRunning(close);
    expect(shouldKeepProcessAlive()).toBe(true);

    await shutdownDaemon();
    expect(close).toHaveBeenCalledTimes(1);
    expect(shouldKeepProcessAlive()).toBe(false);
  });

  it('重复 shutdown 不会重复关闭', async () => {
    const close = vi.fn(async () => undefined);
    markDaemonRunning(close);
    await shutdownDaemon();
    await shutdownDaemon();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('无 daemon 时 shutdown 不抛错', async () => {
    await expect(shutdownDaemon()).resolves.toBeUndefined();
  });
});
