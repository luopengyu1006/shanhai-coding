// SPEC §13.1 + §11.7：preload 脚本最小 stub。
//
// 本文件为 SPEC 外补全（renderer Vite 骨架卡 / M5-23 后续）：
//   * 暴露 `window.shanhai` 给 renderer 端做存在性探测；
//   * `invoke` / `subscribe` 抛 'not bound' ——renderer 端 entry.tsx 当前用
//     console.warn 兜底，不调用 IPC，所以不会触发；接真 IPC 时改用
//     packages/desktop/src/preload/preload-api.ts 的 buildContextBridgeExpose
//     并把 webContents.ipc-message / send 接进 ipc.handle()。
//
// sandbox: true 下可用 contextBridge + ipcRenderer；本 stub 只做存在性，
// 不注入 ipcRenderer 避免误暴露。

const fs = require('node:fs');
const path = require('node:path');
const logPath = path.join(process.env.TEMP || process.env.TMP || '.', 'shanhai-preload.log');
try {
  fs.appendFileSync(
    logPath,
    `[${new Date().toISOString()}] preload.js loaded, electron=${process.versions.electron || 'none'}\n`,
  );
} catch (_e) {
  /* ignore */
}

try {
  const { contextBridge } = require('electron');
  const stub = () => {
    throw new Error('shanhai preload: ipc bridge not bound yet (SPEC 外补全 stub)');
  };
  contextBridge.exposeInMainWorld('shanhai', {
    invoke: stub,
    subscribe: () => () => undefined,
    subscribeSession: () => () => undefined,
    getWhitelistedChannels: () => [],
  });
  try {
    fs.appendFileSync(
      logPath,
      `[${new Date().toISOString()}] contextBridge.exposeInMainWorld OK\n`,
    );
  } catch (_e) {
    /* ignore */
  }
} catch (err) {
  try {
    fs.appendFileSync(
      logPath,
      `[${new Date().toISOString()}] contextBridge failed: ${err?.message ?? String(err)}\n`,
    );
  } catch (_e) {
    /* ignore */
  }
}
