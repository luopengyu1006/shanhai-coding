/**
 * SPEC §13 + §11.7：Electron 主进程
 *
 * 职责：
 *   1) §11.7 安全基线（contextIsolation / sandbox / CSP / 单实例锁 / 外链白名单）
 *   2) 启动 Runtime（runtime-bootstrap.ts）
 *   3) 装配 IPC 路由器（ipc-router.ts）并挂到 webContents
 *   4) 启动 Preload 注入（preload-api.ts）
 *   5) 控制应用生命周期（quit / second-instance / window-all-closed）
 *
 * electron 包未安装到 dependencies，因此本文件仅在编译期被 tsc
 *   检查（类型来自 electron-ambient.d.ts）；运行时由 Electron 二进制以
 *   shanhai 项目根为 cwd 启动本入口。electron 的全部值导入都在
 *   startDesktop / bootstrapElectronEntry 内部经动态 import() 惰性加载，
 *   顶层只有 import type（verbatimModuleSyntax 下运行时被完全擦除）——
 *   这保证 electron 不存在的环境（纯 Node 单测 / typecheck）也能安全
 *   import 本模块，兑现「仅导出函数而不自执行」的契约。
 */

import { join } from 'node:path';
import type { BrowserWindow, WebContents } from 'electron';
import { IpcRouter, type IpcRouterHandle } from '../ipc/ipc-router.ts';
import { bootstrapRuntime, type RuntimeHandle } from '../runtime/runtime-bootstrap.ts';
import {
  CONTENT_SECURITY_POLICY,
  DEFAULT_ALLOWED_EXTERNAL_DOMAINS,
  isAllowedExternalUrl,
  SECURITY_PRESET_WEB_PREFERENCES,
} from './window-security.ts';

export interface ShanhaiDesktopOptions {
  rendererEntry: string;
  preloadEntry: string;
  dataDir: string;
  devTools?: boolean;
  /** 允许的外部域名（覆盖默认 §11.7 白名单） */
  allowedExternalDomains?: readonly string[];
}

export interface ShanhaiDesktopHandle {
  ready: Promise<{ window: BrowserWindow; runtime: RuntimeHandle; ipc: IpcRouterHandle }>;
  shutdown: () => Promise<void>;
}

/**
 * 装配并启动 shanhai 桌面端。返回的 ready promise 解析后即可拿到窗口、Runtime、IPC。
 */
export async function startDesktop(opts: ShanhaiDesktopOptions): Promise<ShanhaiDesktopHandle> {
  // 惰性加载 electron 值绑定：仅在真实 Electron 主进程内被调用（见文件头契约）
  const { app, BrowserWindow: BrowserWindowCtor, Menu, session, shell } = await import('electron');

  // §11.7：单实例锁
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    throw new Error('shanhai desktop: another instance is running');
  }

  // §11.7：第二实例事件
  app.on('second-instance', () => {
    focusMainWindow();
  });

  await app.whenReady();

  // §11.7：关闭所有窗口时退出（macOS 例外）
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // §11.7：拒绝新窗口导航到外链（默认 deny）；外链通过 shell.openExternal 白名单开启
  app.on('web-contents-created', (...args: unknown[]) => {
    const contents = args[1] as WebContents;
    contents.on('will-navigate', (...navArgs: unknown[]) => {
      const event = navArgs[0] as { url?: string; preventDefault?: () => void };
      const url = navArgs[1] as string;
      const allowed = opts.allowedExternalDomains ?? DEFAULT_ALLOWED_EXTERNAL_DOMAINS;
      if (!isAllowedExternalUrl({ url, allowedDomains: allowed })) {
        event.preventDefault?.();
      }
    });
    contents.setWindowOpenHandler((details: { url: string }) => {
      const allowed = opts.allowedExternalDomains ?? DEFAULT_ALLOWED_EXTERNAL_DOMAINS;
      if (isAllowedExternalUrl({ url: details.url, allowedDomains: allowed })) {
        void shell.openExternal(details.url);
      }
      return { action: 'deny' };
    });
  });

  // §11.7：CSP / 阻止 cleartext HTTP
  const webRequest = session.defaultSession.webRequest;
  webRequest.onBeforeRequest((details: { url: string }, cb: (resp: unknown) => void) => {
    if (details.url.startsWith('http://') && !details.url.startsWith('http://localhost')) {
      cb({ cancel: true });
      return;
    }
    cb({});
  });

  // 注入 CSP header
  webRequest.onHeadersReceived((details: { responseHeaders: Record<string, string[]> }, cb) => {
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CONTENT_SECURITY_POLICY],
      },
    });
  });

  // 隐藏默认菜单（简化 UI；M6-05 按 §14.4 完整）
  Menu.setApplicationMenu(null);

  // 启动 Runtime（utilityProcess 模式在 M5-05 切；先复用同进程 quick start）
  const runtime = await bootstrapRuntime({ dataDir: opts.dataDir });

  // IPC 路由
  const ipc = new IpcRouter({
    runtime,
    onRateLimit: (channel) => {
      console.warn(`[shanhai] ipc rate-limited: ${channel}`);
    },
  });

  // 主窗口
  const window = new BrowserWindowCtor({
    width: 1280,
    height: 800,
    show: false,
    webPreferences: {
      ...SECURITY_PRESET_WEB_PREFERENCES,
      preload: opts.preloadEntry,
    },
  });
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    void ipc.dispose();
  });

  // 接 IPC：把 webContents 的 ipc-message 转发给 router
  window.webContents.on('ipc-message', (...ipcArgs: unknown[]) => {
    const event = ipcArgs[0];
    const channel = ipcArgs[1] as string;
    const args = ipcArgs.slice(2);
    const [envelope] = args as [unknown];
    void ipc.handle(channel, envelope).then((response: unknown) => {
      const reply = (event as { reply?: (...a: unknown[]) => void }).reply;
      if (typeof reply === 'function') reply(response);
    });
  });

  // 加载 renderer 入口（M6-05 之前用 vite dev server；占位 index.html）
  await window.loadURL(opts.rendererEntry);

  if (opts.devTools) {
    window.webContents.openDevTools();
  }

  return {
    ready: Promise.resolve({
      window,
      runtime,
      ipc: { handle: ipc.handle.bind(ipc), dispose: ipc.dispose.bind(ipc) },
    }),
    async shutdown() {
      await ipc.dispose();
      await runtime.shutdown();
      window.close();
    },
  };
}

function focusMainWindow(): void {
  // 仅聚焦当前已开窗口；多窗口逻辑留待 M6
  // BrowserWindow.getAllWindows() 在 ambient 中未声明；此处省略
}

// ─── Electron 自执行入口检测 ─────────────────
export const IS_ELECTRON_ENTRY =
  typeof process !== 'undefined' &&
  typeof process.versions === 'object' &&
  Boolean(process.versions['electron']);

export async function bootstrapElectronEntry(): Promise<void> {
  if (!IS_ELECTRON_ENTRY) return;
  // 已确认运行在 Electron 主进程内，此时动态 import 才能取到真实 app 绑定
  const { app } = await import('electron');
  // 通过环境变量 / argv 拿到 renderer 与 preload 路径
  const rendererEntry = process.env['SHANHAI_RENDERER_URL'] ?? 'http://localhost:5173';
  const preloadEntry = process.env['SHANHAI_PRELOAD_ENTRY'] ?? join(process.cwd(), 'preload.js');

  try {
    await startDesktop({
      rendererEntry,
      preloadEntry,
      dataDir: process.env['SHANHAI_DATA_DIR'] ?? app.getPath('userData'),
      devTools: process.env['SHANHAI_DEVTOOLS'] === '1',
    });
  } catch (e) {
    console.error('[shanhai] desktop failed to start:', e);
    app.quit();
  }
}
