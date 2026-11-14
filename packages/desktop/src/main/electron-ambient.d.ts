// ambient 模块声明：electron 未在 workspace dependencies 中（依赖 devDeps）。
// 这里声明最小 API 表面让 main.ts 编译通过；真实运行时由 electron 加载。
declare module 'electron' {
  export interface App {
    on(event: string, listener: (...args: unknown[]) => void): void;
    quit(): void;
    whenReady(): Promise<void>;
    getPath(name: string): string;
    setPath(name: string, value: string): void;
    isReady(): boolean;
    requestSingleInstanceLock(): boolean;
    getAppPath(): string;
  }
  export interface IpcMessageEvent {
    reply(...args: unknown[]): void;
  }
  export interface WebContents {
    on(event: string, listener: (...args: unknown[]) => void): void;
    send(channel: string, payload: unknown): void;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }): void;
    openDevTools(): void;
  }
  export interface BrowserWindow {
    loadURL(url: string): Promise<void>;
    loadFile(path: string): Promise<void>;
    on(event: string, listener: (...args: unknown[]) => void): void;
    webContents: WebContents;
    close(): void;
    once(event: string, listener: (...args: unknown[]) => void): void;
    show(): void;
    hide(): void;
    focus(): void;
    isDestroyed?(): boolean;
  }
  export interface BrowserWindowOptions {
    width: number;
    height: number;
    webPreferences: {
      preload?: string;
      contextIsolation: boolean;
      sandbox: boolean;
      webSecurity: boolean;
      nodeIntegration: boolean;
    };
    show?: boolean;
  }
  export interface ContentSecurityPolicy {
    'default-src'?: string[];
    'script-src'?: string[];
    'style-src'?: string[];
    'img-src'?: string[];
    'connect-src'?: string[];
  }
  export class WebContents implements WebContents {}
  export const app: App;
  export const BrowserWindow: new (options: BrowserWindowOptions) => BrowserWindow;
  export const Menu: {
    setApplicationMenu(menu: unknown): void;
    buildFromTemplate(template: Array<Record<string, unknown>>): unknown;
  };
  // §remote-v1：托盘常驻（飞书远程桥需要应用在关窗后继续存活）
  export interface Tray {
    setToolTip(text: string): void;
    setContextMenu(menu: unknown): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    destroy(): void;
  }
  export const Tray: new (image: string) => Tray;
  // §B.3.c：IpcMain 用于 IpcRouter.attachToIpcMain(ipcMain) 装配
  export interface IpcMain {
    handle(
      channel: string,
      listener: (event: unknown, payload: unknown) => Promise<unknown> | unknown,
    ): void;
  }
  export const ipcMain: IpcMain;
  export const session: {
    defaultSession: {
      webRequest: {
        onBeforeRequest(
          listener: (
            details: { url: string },
            cb: (response: { cancel?: boolean } | Record) => void,
          ) => void,
        ): void;
        onHeadersReceived(
          listener: (
            details: { responseHeaders: Record<string, string[]> },
            cb: (response: { responseHeaders: Record<string, string[]> }) => void,
          ) => void,
        ): void;
      };
    };
  };
  export const shell: {
    openExternal(url: string): Promise<void>;
    openPath(path: string): Promise<string>;
    showItemInFolder(path: string): void;
  };
  export const protocol: {
    handle(
      scheme: string,
      handler: (request: {
        url: string;
        method: string;
        headers: { get(name: string): string | null };
      }) => Promise<Response>,
    ): void;
  };
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string;
  /** 真实返回 URL 对象；这里只声明本仓库用到的 href 字段 */
  export function pathToFileURL(path: string): { href: string };
}

declare const __dirname: string;
declare const __filename: string;
