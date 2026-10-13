// SPEC §13.1 + §11.7：preload 脚本（§B.2 阶段：production-ready）。
//
//  1. 暴露 `window.shanhai` 给 renderer；
//  2. invoke → ipcRenderer.invoke(channel, envelope) → IpcResponseEnvelope；
//  3. subscribe → ipcRenderer.on('shanhai.event', wrapped) → unsubscribe。
//
// 桥接逻辑委托给 packages/desktop/src/preload/preload-api.ts 的
// buildContextBridgeExpose；本文件只做"绑 Electron API"这一层。

const fs = require('node:fs');
const path = require('node:path');
const logPath = path.join(process.env.TEMP || process.env.TMP || '.', 'shanhai-preload.log');

function log(msg) {
  try {
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (_e) {
    /* ignore */
  }
}

log(`preload.js loaded, electron=${process.versions.electron || 'none'}`);

try {
  const { contextBridge, ipcRenderer } = require('electron');

  // 解析编译产物（tsc → dist/preload/preload-api.js）
  //   * 生产：cwd 跑 electron 时 dist/ 已在 package 同级；
  //   * 测试：require.resolve 显式定位
  let buildContextBridgeExpose;
  try {
    ({ buildContextBridgeExpose } = require('./dist/preload/preload-api.js'));
  } catch (e) {
    log(`failed to require preload-api.js: ${e?.message ?? String(e)}`);
    throw e;
  }

  const api = buildContextBridgeExpose({
    invoke: (channel, envelope) => ipcRenderer.invoke(channel, envelope),
    onEvent: (handler) => {
      const wrapped = (_event, env) => handler(env);
      ipcRenderer.on('shanhai.event', wrapped);
      return () => ipcRenderer.removeListener('shanhai.event', wrapped);
    },
  });

  contextBridge.exposeInMainWorld('shanhai', api);
  log('contextBridge.exposeInMainWorld OK (production bridge)');
} catch (err) {
  log(`preload failed: ${err?.message ?? String(err)}`);
  // 兜底：仍暴露一个 stub 让 renderer 不崩
  try {
    const { contextBridge } = require('electron');
    contextBridge.exposeInMainWorld('shanhai', {
      invoke: async () => {
        throw new Error(`shanhai preload bridge unavailable: ${err?.message ?? String(err)}`);
      },
      subscribe: () => () => undefined,
      subscribeSession: () => () => undefined,
      getWhitelistedChannels: () => [],
    });
  } catch (_e) {
    /* ignore */
  }
}
