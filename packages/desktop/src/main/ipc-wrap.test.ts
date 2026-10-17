/**
 * ipc-wrap.test.ts
 *
 * §Settings-redesign（v1.91+）回归：wrapHandler 必须 await 异步 fn 的 Promise。
 * 之前的 bug：memoryHandler.purgeAll 是 async，旧 wrapHandler 直接
 *   const result = fn(...)
 * 不 await，把 raw Promise 塞进 envelope.result，Electron IPC structured clone
 * 抛 "An object could not be cloned"。该测试锁住"async 路径必须 await"。
 */

import { describe, expect, it } from 'vitest';
import type { IpcRequestEnvelope } from '@shanhai/contracts';
import { wrapHandler } from './ipc-wrap.ts';

function fakeEnvelope<T>(params: T, requestId = 'req-test-1'): IpcRequestEnvelope<T> {
  return {
    channel: 'shanhai.memorySettings.list',
    requestId: requestId as IpcRequestEnvelope<T>['requestId'],
    params,
    at: new Date().toISOString(),
  };
}

describe('wrapHandler — sync fn（向后兼容）', () => {
  it('同步返回值：直接包进 result', async () => {
    const fn = wrapHandler<unknown, { archived: number }>(
      'shanhai.memorySettings.list',
      () => ({ archived: 3 }),
    );
    const env = await fn({}, fakeEnvelope({}));
    expect(env.ok).toBe(true);
    if (env.ok) {
      expect(env.result).toEqual({ archived: 3 });
    }
  });

  it('参数 envelope.params 正确传给 fn', async () => {
    const seen: unknown[] = [];
    const fn = wrapHandler<{ id: string }, { id: string }>(
      'shanhai.memorySettings.list',
      (p) => {
        seen.push(p);
        return p;
      },
    );
    await fn({}, fakeEnvelope({ id: 'm1' }));
    expect(seen).toEqual([{ id: 'm1' }]);
  });
});

describe('wrapHandler — async fn（v1.91+ 关键回归）', () => {
  it('async fn 返回 Promise：必须 await 出真值，不能把 Promise 塞进 result', async () => {
    // 模拟 memoryHandler.purgeAll() 的形态
    const fn = wrapHandler<unknown, { removed: number }>(
      'shanhai.memorySettings.purgeAll',
      async () => {
        // 模拟走 SQLite + markdown 双写
        await new Promise((r) => setTimeout(r, 5));
        return { removed: 17 };
      },
    );
    const env = await fn({}, fakeEnvelope({}));
    expect(env.ok).toBe(true);
    if (env.ok) {
      // 关键：result 必须是 { removed: 17 }，不能是 Promise<{removed: 17}>
      expect(env.result).toEqual({ removed: 17 });
      // 防御：result 上不能挂着 .then（Promise 的标志）
      expect((env.result as unknown as { then?: unknown }).then).toBeUndefined();
    }
  });

  it('async fn 抛错：包成 ok=false + error envelope', async () => {
    const fn = wrapHandler<unknown, { ok: true }>('shanhai.memorySettings.list', async () => {
      throw new Error('SQLite busy');
    });
    const env = await fn({}, fakeEnvelope({}));
    expect(env.ok).toBe(false);
    if (!env.ok && env.error) {
      expect(env.error.code).toBe('E_INTERNAL');
      expect(env.error.userMessage).toBe('SQLite busy');
      expect(env.error.retryable).toBe(false);
    }
  });
});

describe('wrapHandler — envelope 字段', () => {
  it('回包带原 requestId', async () => {
    const fn = wrapHandler<unknown, { ok: true }>(
      'shanhai.memorySettings.list',
      () => ({ ok: true }),
    );
    const env = await fn({}, fakeEnvelope({}, 'req-abc-123'));
    expect(env.requestId).toBe('req-abc-123');
    expect(env.channel).toBe('shanhai.memorySettings.list');
  });
});
