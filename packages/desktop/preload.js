// SPEC §13.1 + §11.7：preload 脚本（§B.2 阶段：production-ready）。
//
//   1. 暴露 `window.shanhai` 给 renderer；
//   2. invoke → ipcRenderer.invoke(channel, envelope) → IpcResponseEnvelope；
//   3. onEvent / subscribe / subscribeSession → ipcRenderer.on('shanhai.event', wrapped) → unsubscribe。
//
//   §11.7 安全预设 webPreferences 含 sandbox: true。sandboxed preload 只允许
//   require 一个 polyfill 子集（electron / events / timers / url），不能直接
//   require('node:fs') / 'node:path' / 'node:module' —— 否则 Electron 报
//   "module not found: node:fs"。日志能力必须在 require 失败时优雅降级到
//   process.stderr.write。
//
//   §C.1 契约：window.shanhai.onEvent —— renderer store 按这个名字消费。
//   subscribe / onEvent 是双名同体（见 apps/renderer/src/ipc/bridge.ts）。
//
//   历史：本卡早期从 ./dist/preload/preload-api.js require 桥接实现，但 sandbox
//   下 CJS preload 不能 require ESM 编译产物 → require 抛错 → 走到 fallback →
//   fallback 漏掉 onEvent → renderer 报 `api.onEvent is not a function`。
//   修复：把 createPreloadBridge 的核心实现内联到本文件，不再 require ESM dist。
//   单测覆盖仍在 packages/desktop/src/preload/preload-api.test.ts。

// ── 日志通道：sandbox 下 node:fs 不可用 → 降级到 stderr ───────────────
let log = (_msg) => {};
try {
  // eslint-disable-next-line global-require
  const fs = require('node:fs');
  // eslint-disable-next-line global-require
  const path = require('node:path');
  const logPath = path.join(process.env.TEMP || process.env.TMP || '.', 'shanhai-preload.log');
  log = (msg) => {
    try {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
    } catch (_e) {
      /* swallow */
    }
  };
} catch (_e) {
  // sandbox: 拿不到 node:fs / node:path → 用 stderr 兜底
  log = (msg) => {
    try {
      process.stderr.write(`[shanhai-preload] ${msg}\n`);
    } catch (_e) {
      /* swallow */
    }
  };
}

log(`preload.js loaded, electron=${process.versions?.electron || 'none'}`);

// ── 通道白名单 ─────────────────────────────────────────────────────
//   与 packages/contracts IPC_WHITELIST 同步；preload 内联这份避免 ESM require。
//
//   v1.83 同步：renderer 端开始真正调 `shanhai.session.send / interrupt /
//   create / open` 等通道；preload 这里原旧版只白名单了一组类似但命名不同的
//   通道（.run / .attach / .release / .fork / .message.append / .history），
//   结果 renderer 一 invoke 就被 `forbidden channel` 阻断。本轮把白名单
//   对齐到 contracts IPC_WHITELIST（含 IpcChannel 联合里的全部通道名），
//   后续由 build 时自动从 contracts 同步，避免再次漂移。
const IPC_WHITELIST = Object.freeze([
  // § session 域（M5-08 / ADR-0042）
  'shanhai.session.list',
  'shanhai.session.create',
  'shanhai.session.open',
  'shanhai.session.send',
  'shanhai.session.interrupt',
  'shanhai.session.close',
  'shanhai.session.subscribe',
  'shanhai.session.unsubscribe',
  // P2-9 — 会话 todo 快照
  'shanhai.session.todos',
  'shanhai.pool.status',
  // § session 历史管理（M5-09 / ADR-0046）
  'shanhai.session.history.list',
  'shanhai.session.history.search',
  'shanhai.session.tags.set',
  'shanhai.session.archive',
  'shanhai.session.export',
  'shanhai.schedule.create',
  'shanhai.schedule.delete',
  'shanhai.schedule.history',
  'shanhai.schedule.list',
  'shanhai.schedule.pause',
  'shanhai.schedule.resume',
  'shanhai.schedule.trigger',
  'shanhai.schedule.update',

  'shanhai.skin.delete',
  'shanhai.skin.get',
  'shanhai.skin.list',
  'shanhai.skin.save',
  'shanhai.skin.setActive',
  'shanhai.skin.setDefault',
  'shanhai.skin.reset',

  'shanhai.remoteSettings.get',
  'shanhai.remoteSettings.restart',
  'shanhai.remoteSettings.set',
  'shanhai.remoteSettings.status',

  'shanhai.mission.approve',
  'shanhai.mission.batch',
  'shanhai.mission.pickDoc',
  'shanhai.mission.plan',
  'shanhai.mission.report',
  'shanhai.mission.run',
  'shanhai.mission.abort',
  'shanhai.mission.history',

  'shanhai.checkpoint.list',
  'shanhai.checkpoint.plan',
  'shanhai.checkpoint.rollback',
  'shanhai.workspace.list',
  'shanhai.workspace.open',
  'shanhai.workspace.pick',
  'shanhai.workspace.remove',
  'shanhai.workspace.openTerminal',
  'shanhai.workspace.reveal',
  'shanhai.resource.stat',
  'shanhai.resource.open',
  'shanhai.resource.reveal',

  'shanhai.humanInput.listPending',

  'shanhai.models.add',
  'shanhai.models.list',
  'shanhai.models.remove',
  'shanhai.models.setDefault',
  'shanhai.models.update',
  'shanhai.models.testValidity',

  'shanhai.memorySettings.archiveStale',
  'shanhai.memorySettings.list',
  'shanhai.memorySettings.setInjection',
  'shanhai.memorySettings.purgeAll',
  // P3：记忆价值闭环
  'shanhai.memorySettings.feedback',
  'shanhai.memorySettings.why',
  // P4：编辑 / 删除 / 待确认 / 固化 / 提案 / Pack
  'shanhai.memorySettings.update',
  'shanhai.memorySettings.remove',
  'shanhai.memorySettings.reviewQueue',
  'shanhai.memorySettings.resolveReview',
  'shanhai.memorySettings.consolidate',
  'shanhai.memorySettings.agentsProposal',
  'shanhai.memorySettings.packPreview',
  'shanhai.memorySettings.packRefresh',
  'shanhai.memorySettings.packVersions',
  'shanhai.memorySettings.packRollback',

  // §P2-AUTO — 自动同步补齐：以下通道在 contracts IPC_WHITELIST 已声明，但 preload 旧版漏注册
  'shanhai.session.title.generate',
  // §P2-C — 重启恢复 / 切到历史 session 时的按需加载：从 EventStore 全量拉 events
  'shanhai.session.history.load',
  // §P2-D — 单条 / 批量删除会话（点 sidebar 删除按钮触发）
  'shanhai.session.delete',
  'shanhai.session.getActiveModel',
  'shanhai.session.setActiveModel',
  'shanhai.session.history.appendUserChoice',
  'shanhai.session.setWorkspace',
  'shanhai.session.pending.cancel',
  'shanhai.session.pending.list',
  'shanhai.session.branch',
  'shanhai.session.run.process',

  // § permission / question
  'shanhai.permission.decide',
  'shanhai.permission.rules.list',
  'shanhai.permission.rules.add',
  'shanhai.permission.rules.remove',
  'shanhai.permission.rules.setEnabled',
  'shanhai.permission.rules.preview',
  'shanhai.permission.history.list',
  'shanhai.permission.mode.get',
  'shanhai.permission.mode.set',

  'shanhai.question.answer',
  'shanhai.question.cancel',

  // § config / memory / artifact / tool
  'shanhai.config.get',
  'shanhai.config.set',
  'shanhai.memory.list',
  'shanhai.memory.update',
  'shanhai.artifact.read',
  'shanhai.tool.invoke',
  // § task（M5-10 / ADR-0044）
  'shanhai.task.list',
  'shanhai.task.create',
  'shanhai.task.pause',
  'shanhai.task.resume',
  'shanhai.task.cancel',
  'shanhai.task.trigger',
  'shanhai.task.history',
  // § 仪表盘 v2（M5-18 / ADR-0048）
  'shanhai.usage.byRole',
  'shanhai.usage.byModel',
  'shanhai.usage.cacheHitSeries',
  'shanhai.usage.budgetStatus',
  // § §C-rightpane-session-agg：右栏「本会话」聚合（session 级 SQLite 真值）
  'shanhai.usage.sessionAggregate',
  'shanhai.usage.sessionCacheHit',
  'shanhai.usage.sessionCacheHitRequests',

  // § trace（M5-17 / ADR-0051）
  'shanhai.trace.query',
  'shanhai.trace.get',
  // § skills（M4-09 / ADR-0052）
  'shanhai.skills.catalog',
  'shanhai.skills.activate',
  'shanhai.skills.deactivate',
  'shanhai.skills.reload',
  'shanhai.skills.disable',
  'shanhai.skills.enable',

  // § slash 命令（M4-11 / ADR-0054）
  'shanhai.slash.invoke',
  // § channel 状态（M3-01 / ADR-0056）
  'shanhai.capabilities.status',
  // § API embedding 同意（M3-02 v2 / ADR-0060）
  'shanhai.embedding.consent.check',
  'shanhai.embedding.consent.grant',
  'shanhai.embedding.consent.revoke',
  // § MCP（M4-04 / ADR-0062）
  'shanhai.mcp.list',
  'shanhai.mcp.get',
  'shanhai.mcp.add',
  'shanhai.mcp.update',
  'shanhai.mcp.remove',
  'shanhai.mcp.setEnabled',
  'shanhai.mcp.reconnect',
  'shanhai.mcp.tools',
  // Wave 3c / ADR-0092 — 浏览器预览投屏控制（窄通道）
  'shanhai.browser.preview',
  // ADR-0094 — 终端镜像面板控制（窄通道：list/attach/detach/input/resize/kill/snapshot）
  'shanhai.terminal.control',
  // v1.83+ 阶段 D — 自定义标题栏：renderer 接管 OS 标题栏（titleBarStyle:'hidden'）
  'shanhai.window.minimize',
  'shanhai.window.unmaximize',
  'shanhai.window.maximize',
  'shanhai.window.toggleMaximize',
  'shanhai.window.close',
  'shanhai.window.isMaximized',
]);

function assertWhitelisted(channel) {
  if (!IPC_WHITELIST.includes(channel)) {
    throw new Error(`forbidden channel: ${channel}`);
  }
}

function cryptoRandomId() {
  const buf = new Uint8Array(16);
  if (typeof globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i += 1) buf[i] = Math.floor(Math.random() * 256);
  }
  let hex = '';
  for (let i = 0; i < buf.length; i += 1) {
    hex += (buf[i] >>> 0).toString(16).padStart(2, '0');
  }
  return hex;
}

// ── 主路径 ─────────────────────────────────────────────────────────
try {
  // eslint-disable-next-line global-require
  const { contextBridge, ipcRenderer, webUtils } = require('electron');

  // 通用 invoke：包 envelope + 调 ipcRenderer.invoke
  async function invoke(channel, params) {
    assertWhitelisted(channel);
    const env = {
      channel,
      requestId: cryptoRandomId(),
      params,
      at: new Date().toISOString(),
    };
    return ipcRenderer.invoke(channel, env);
  }

  // 事件订阅：包成 unsubscribe
  function onEventRaw(handler) {
    const wrapped = (_event, env) => handler(env);
    ipcRenderer.on('shanhai.event', wrapped);
    return () => ipcRenderer.removeListener('shanhai.event', wrapped);
  }

  // v1.83+ 阶段 D — 自定义标题栏：订阅窗口状态变化（maximize / unmaximize / fullscreen）
  //   main 进程通过 webContents.send('shanhai.window.state', { isMaximized }) 推；
  //   renderer 收到后切换 max 按钮图标 / 决定拖拽热区。
  function onWindowState(handler) {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('shanhai.window.state', wrapped);
    return () => ipcRenderer.removeListener('shanhai.window.state', wrapped);
  }

  // 任务书（Mission）：main 进程通过 webContents.send('shanhai.mission.event', event) 推过程事件。
  function onMissionEvent(handler) {
    const wrapped = (_event, event) => handler(event);
    ipcRenderer.on('shanhai.mission.event', wrapped);
    return () => ipcRenderer.removeListener('shanhai.mission.event', wrapped);
  }

  // 权限规则变化：main 在 Guard.addRule/removeRule 后推 `shanhai.permission.changed`。
  //   设置页据此实时重拉规则 / 审批历史，无需重新打开面板。
  function onPermissionChanged(handler) {
    const wrapped = () => handler();
    ipcRenderer.on('shanhai.permission.changed', wrapped);
    return () => ipcRenderer.removeListener('shanhai.permission.changed', wrapped);
  }

  // 浏览器预览投屏（Wave 3c / ADR-0092）：main 进程通过
  //   webContents.send('shanhai.browser.preview.event', payload) 推投屏帧 / 下载事件。
  //   帧是高频流，不走 shanhai.event 信封；与 onMissionEvent 同型专用推送通道。
  function onBrowserPreviewEvent(handler) {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('shanhai.browser.preview.event', wrapped);
    return () => ipcRenderer.removeListener('shanhai.browser.preview.event', wrapped);
  }

  // 终端镜像（ADR-0094）：main 进程通过 webContents.send('shanhai.terminal.event', payload)
  //   推终端原始输出流（含 ANSI，xterm.js 直吃）与状态变化。
  //   与 onBrowserPreviewEvent 同型专用推送通道，不走 shanhai.event 信封。
  function onTerminalEvent(handler) {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('shanhai.terminal.event', wrapped);
    return () => ipcRenderer.removeListener('shanhai.terminal.event', wrapped);
  }

  // 双名同体：subscribe 是历史名，onEvent 是 §C.1 renderer 契约名
  const subscribe = (handler) => onEventRaw(handler);
  const subscribeSession = (sessionId, handler) =>
    onEventRaw((env) => {
      if (env && env.sessionId === sessionId) handler(env);
    });

  // Electron 33 起 File.path 已移除，附件必须通过 webUtils 取本地路径。
  const getFilePath = (file) => {
    try {
      return webUtils?.getPathForFile?.(file) ?? '';
    } catch {
      return '';
    }
  };

  const api = {
    invoke,
    subscribe,
    onEvent: onEventRaw,
    subscribeSession,
    onWindowState,
    onMissionEvent,
    onPermissionChanged,
    onBrowserPreviewEvent,
    onTerminalEvent,
    getWhitelistedChannels: () => IPC_WHITELIST,
    getFilePath,
  };

  contextBridge.exposeInMainWorld('shanhai', api);
  log('contextBridge.exposeInMainWorld OK (inline bridge)');
} catch (err) {
  log(`preload failed: ${err?.message ? err.message : String(err)}`);
  // 兜底：仍暴露一个 stub 让 renderer 不崩 —— 仍包含 onEvent 避免 renderer 报错
  try {
    // eslint-disable-next-line global-require
    const { contextBridge } = require('electron');
    const noopUnsubscribe = () => () => undefined;
    contextBridge.exposeInMainWorld('shanhai', {
      invoke: async () => {
        throw new Error(
          `shanhai preload bridge unavailable: ${err?.message ? err.message : String(err)}`,
        );
      },
      subscribe: noopUnsubscribe,
      onEvent: noopUnsubscribe,
      subscribeSession: noopUnsubscribe,
      onWindowState: noopUnsubscribe,
      onMissionEvent: noopUnsubscribe,
      onPermissionChanged: noopUnsubscribe,
      onBrowserPreviewEvent: noopUnsubscribe,
      onTerminalEvent: noopUnsubscribe,
      getWhitelistedChannels: () => [],
      getFilePath: () => '',
    });
  } catch (_e) {
    /* swallow */
  }
}
