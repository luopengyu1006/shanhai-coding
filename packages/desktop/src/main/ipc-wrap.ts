/**
 * ipc-wrap.ts
 *
 * §Settings-redesign（v1.91+）：把 main.ts 里的内嵌 wrapHandler 抽出来
 * 单独成模块，加一个 §B.5 contract 的回归测试：handler 接收 sync / async
 * 两种函数都能正确 await，避免 "An object could not be cloned"。
 *
 * 出错原因是 memoryHandler.purgeAll 是 async（走 SQLite + markdown 双写），
 * 旧 wrapHandler 直接 `const result = fn(...)` 不 await，Promise 被塞进 envelope.result，
 * Electron IPC structured clone 抛错。
 */

import type {
  IpcChannel,
  IpcRequestEnvelope,
  IpcResponseEnvelope,
} from '@shanhai/contracts';

export function wrapHandler<TParams, TResult>(
  channel: IpcChannel,
  fn: (params: TParams) => TResult | Promise<TResult>,
): (
  event: unknown,
  envelope: IpcRequestEnvelope<TParams>,
) => Promise<IpcResponseEnvelope<TResult>> {
  return async (_event, envelope) => {
    const at = new Date().toISOString() as IpcResponseEnvelope['at'];
    try {
      // §Settings-redesign（v1.91+）：必须 await —— fn 是 async 时不 await 会把
      // raw Promise 塞进 result，Electron IPC structured clone 直接抛
      // "An object could not be cloned"。老 handler（list / setInjection / archiveStale）
      // 都是同步返回，await Promise.resolve(x) 对它们没影响；保持向后兼容。
      const result = await fn(envelope?.params as TParams);
      return {
        channel,
        requestId: envelope?.requestId as IpcResponseEnvelope['requestId'],
        ok: true,
        result,
        at,
      };
    } catch (e) {
      const err = e as Error;
      return {
        channel,
        requestId: envelope?.requestId as IpcResponseEnvelope['requestId'],
        ok: false,
        error: {
          code: 'E_INTERNAL',
          userMessage: err?.message ?? String(e),
          retryable: false,
        },
        at,
      };
    }
  };
}
