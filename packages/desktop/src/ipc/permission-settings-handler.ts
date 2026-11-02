/**
 * 审批模式设置（desktop 主进程）。
 *
 *   shanhai.permission.mode.get → 读取当前模式
 *   shanhai.permission.mode.set → 持久化并热切换 Guard 模式
 *
 *   持久化文件：<dataDir>/permission-settings.json
 *   优先级：文件 > process.env.SHANHAI_PERMISSION_MODE > 'balanced'
 *
 *   与 memory-settings-handler 同型：ipcMain.handle 直挂、显式 envelope。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PermissionMode } from '@shanhai/contracts';

const SETTINGS_FILENAME = 'permission-settings.json';

export interface PermissionSettingsFile {
  mode?: PermissionMode;
}

function isMode(value: unknown): value is PermissionMode {
  return value === 'strict' || value === 'balanced' || value === 'open';
}

function settingsPath(dataDir: string): string {
  return join(dataDir, SETTINGS_FILENAME);
}

/**
 * 同步读取模式。供 main.ts 启动 runtime 之前调。
 */
export function readPermissionMode(dataDir: string): PermissionMode {
  try {
    const path = settingsPath(dataDir);
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as PermissionSettingsFile;
      if (isMode(parsed.mode)) return parsed.mode;
    }
  } catch {
    // 文件损坏 → 回落 env / 默认值
  }
  const env = process.env['SHANHAI_PERMISSION_MODE'];
  if (isMode(env)) return env;
  return 'balanced';
}

export function writePermissionMode(dataDir: string, mode: PermissionMode): void {
  const path = settingsPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ mode }, null, 2), 'utf-8');
}

export interface PermissionSettingsHandlerDeps {
  dataDir: string;
  /** 当前进程内的模式（runtime 就绪后指向 guard.getMode） */
  getMode: () => PermissionMode;
  /** 模式变更回调：main.ts 里调 guard.setMode，立即生效 */
  onModeChange: (mode: PermissionMode) => void;
}

export function attachPermissionSettingsIpc(deps: PermissionSettingsHandlerDeps): {
  getMode: () => { mode: PermissionMode };
  setMode: (mode: unknown) => { mode: PermissionMode } | { error: string };
} {
  return {
    getMode(): { mode: PermissionMode } {
      return { mode: deps.getMode() };
    },
    setMode(mode: unknown): { mode: PermissionMode } | { error: string } {
      if (!isMode(mode)) return { error: 'permission.mode.set: invalid mode' };
      writePermissionMode(deps.dataDir, mode);
      deps.onModeChange(mode);
      return { mode };
    },
  };
}
