/**
 * 中栏快捷入口 —— 在当前工作根打开系统终端 / 资源管理器。
 *
 * 安全边界：
 *   1) 渲染进程只传 root，主进程用 workspaces.json 的登记列表做白名单校验，
 *      不信任任意路径；
 *   2) 终端启动不拼接命令行 —— 目录直接作为子进程 cwd 传入，避免路径里的
 *      & / ^ / " 被 shell 二次解释（命令注入）。
 */

import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export interface TerminalLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
}

/** 归一化路径用于比较：resolve + realpath（存在时）+ Windows 小写 */
export function canonicalPath(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const abs = resolve(target);
  const real = existsSync(abs) ? realpathSync(abs) : abs;
  return platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * 校验并返回可打开的项目根。
 *   - 必须是非空字符串
 *   - 必须是磁盘上真实存在的目录
 *   - 必须命中已登记的 workspace root
 */
export function resolveLaunchRoot(
  requested: unknown,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof requested !== 'string' || requested.trim() === '') {
    throw new Error('工作目录为空');
  }
  const abs = resolve(requested.trim());
  if (!isDirectory(abs)) {
    throw new Error(`工作目录不存在：${requested}`);
  }
  const canonical = canonicalPath(abs, platform);
  const allowed = allowedRoots.some((root) => canonicalPath(root, platform) === canonical);
  if (!allowed) {
    throw new Error('只能打开已登记的项目目录');
  }
  return abs;
}

/**
 * 终端启动参数。
 *   - Windows：必须经 `start` 显式创建新控制台窗口。
 *     直接 spawn('cmd.exe') 时 libuv 会带 DETACHED_PROCESS，进程不会分配控制台；
 *     Electron 主进程本身又没有 console，结果就是「点了没反应」。
 *   - macOS：Terminal.app 打开该目录
 *   - Linux：x-terminal-emulator（Debian/Ubuntu 默认终端）
 */
export function buildTerminalLaunchSpec(
  root: string,
  platform: NodeJS.Platform = process.platform,
): TerminalLaunchSpec {
  if (platform === 'win32') {
    // 空字符串是 start 的窗口标题占位；/k 保证交互窗口保持打开。
    // 目录通过 spawn 的 cwd 传入，不拼接进命令行（避免路径注入）。
    return { command: 'cmd.exe', args: ['/c', 'start', '', 'cmd.exe', '/k'], cwd: root };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: ['-a', 'Terminal', root], cwd: root };
  }
  return { command: 'x-terminal-emulator', args: [], cwd: root };
}

/**
 * 新开一个独立终端窗口；关掉山海烛龙后终端继续存活（unref）。
 *   返回 Promise：spawn 失败（终端不存在 / 权限不足）会 reject，让渲染层能提示，
 *   而不是静默什么都不发生。
 */
export function spawnWorkspaceTerminal(root: string): Promise<void> {
  const spec = buildTerminalLaunchSpec(root);
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.once('error', rejectPromise);
    child.once('spawn', () => {
      child.unref();
      resolvePromise();
    });
  });
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}
