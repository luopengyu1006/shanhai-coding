/**
 * §B.3.c — Electron WebContents 适配的 RouterSink
 *
 * 桥接 ipc-sink.ts 的 RouterSink 抽象与 Electron webContents.send：
 *   - send：把 envelope 通过 webContents.send('shanhai.event', envelope) 推给 renderer
 *   - isConsumerHealthy：webContents 已销毁 / 不可写 → false；否则 true
 *   - pendingDeltaCount：总为 0（webContents.send 是同步 push，不在 main 侧缓存）
 *
 * 本文件薄壳在 ipc-sink.ts 之上；不引入新概念，只做平台适配。
 * 放在 src/ipc/ 而非 src/main/ 是因为：
 *   1) 它本身只依赖 webContents 的 send/isDestroyed 接口（duck-type），
 *      单元测试可以传 fake webContents 跑
 *   2) 同 §3.2：webContents 适配与 Router 抽象在同一 ipc 子模块
 */
import type { IpcEventEnvelope } from '@shanhai/contracts';
import type { RouterEventEnvelope, RouterSink } from './ipc-sink.ts';

/**
 * §B.3.c：webContents 适配的最小接口（duck-type，避免在 ipc-sink.ts 引入 electron 模块）
 *   - send(channel, payload)：把 envelope 推到 renderer
 *   - isDestroyed()：webContents 已销毁后 send 会抛，应被 sink 拦截
 *   - isCrashed()：可选；renderer 崩溃期间 send 也可能失败
 */
export interface MinimalWebContents {
  send: (channel: string, payload: unknown) => void;
  isDestroyed: () => boolean;
  isCrashed?: () => boolean;
}

/**
 * §B.3.c：把 webContents.send 包成 RouterSink。
 *
 * 行为：
 *   - isConsumerHealthy：webContents 销毁 / 崩溃 → false；否则 true
 *   - pendingDeltaCount：恒为 0（push 形态，不在 main 侧堆积）
 *   - send：try/catch 吞掉 send 抛错（避免破坏 Router forward 路径）
 *
 * 使用：
 *   const sink: RouterSink = webContentsSink(window.webContents);
 *   const ipc = new IpcRouter({ runtime, sink, ... });
 *   ipc.attachToIpcMain(ipcMain);  // 替代 webContents.on('ipc-message') 草稿
 */
export function webContentsSink(wc: MinimalWebContents): RouterSink {
  return {
    isConsumerHealthy: () => {
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (typeof wc.isCrashed === 'function' && wc.isCrashed()) return false;
      return true;
    },
    pendingDeltaCount: () => 0,
    send: (env: RouterEventEnvelope) => {
      // 销毁 / 崩溃期间 send 会抛；sink 必须吞掉，不能破坏 Router
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
      if (typeof wc.isCrashed === 'function' && wc.isCrashed()) return;
      try {
        // envelope 已经是 IpcEventEnvelope；直接透传（type 兼容即可）
        wc.send('shanhai.event', env as IpcEventEnvelope);
      } catch (_e) {
        /* sink 错误不应破坏 Router */
      }
    },
  };
}
