export const VERSION = '0.0.0';

export * from './ipc/ipc-router.ts';
export {
  bootstrapElectronEntry,
  IS_ELECTRON_ENTRY,
  type ShanhaiDesktopHandle,
  type ShanhaiDesktopOptions,
  startDesktop,
} from './main/main.ts';
export * from './main/window-security.ts';
export * from './preload/preload-api.ts';
export * from './runtime/runtime-bootstrap.ts';
