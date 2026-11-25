// 随包二进制定位 —— CLI 侧对应桌面端 main.ts 的 ensureBundledRipgrepEnv /
// ensureBundledGitEnv（同一逻辑，两处实现）。
//
// 为什么 CLI 需要自己找：
//   桌面端由 Electron main 进程在启动期把 resources/bin/rg → SHANHAI_RG_PATH。
//   但随包 CLI 走 ELECTRON_RUN_AS_NODE=1，不经过 Electron main 进程，
//   拿不到那个映射 —— grep 工具会退化为内置扫描（大仓库明显变慢）。
//   所以 CLI 侧必须自己定位一次。
//
// 定位顺序（与桌面端一致）：
//   1) 用户显式设置的 SHANHAI_RG_PATH（不覆盖）
//   2) 随包 resources/bin/（两种布局：bin/rg.exe 与 bin/rg/rg.exe）
//   3) 随包 CLI 同级（resources/cli/../bin/）
//
// 同理处理 SHANHAI_GIT_PATH（随包 MinGit）。

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { locateGit } from '@shanhai/guard';

function executableName(base: string): string {
  return process.platform === 'win32' ? `${base}.exe` : base;
}

/**
 * 候选资源目录（与桌面端 main.ts 的 baseDirs 同构，去掉 Electron 专有项）。
 *   · <module>/../bin                      —— 安装布局：<resources>/cli/main.mjs → <resources>/bin
 *   · <module>/../../desktop/resources/bin —— 仓库布局：packages/cli/dist → packages/desktop/resources/bin
 *   · <module>/../../../resources/bin      —— 仓库布局变体
 */
function resourceBinDirs(metaUrl: string): string[] {
  const here = dirname(fileURLToPath(metaUrl));
  return [
    join(here, '..', 'bin'),
    join(here, '..', '..', 'desktop', 'resources', 'bin'),
    join(here, '..', '..', '..', 'resources', 'bin'),
  ];
}

/**
 * 在 baseDirs 下找 ripgrep 可执行文件。
 *   两种随包布局都支持：bin/rg.exe（单文件）与 bin/rg/rg.exe（目录）。
 */
function findBundledRipgrep(baseDirs: readonly string[]): string | null {
  const exe = executableName('rg');
  for (const dir of baseDirs) {
    for (const candidate of [join(dir, exe), join(dir, 'rg', exe)]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 在 baseDirs 下找 git 可执行文件。
 *   MinGit 解压后 git.exe 在 cmd/ 下（与 Git for Windows 安装目录一致），两种布局都试。
 */
function findBundledGit(baseDirs: readonly string[]): string | null {
  const exe = executableName('git');
  for (const dir of baseDirs) {
    for (const candidate of [join(dir, 'git', exe), join(dir, 'git', 'cmd', exe), join(dir, exe)]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 随包 ripgrep → SHANHAI_RG_PATH。
 *   用户显式设置的优先级更高，不覆盖（与桌面端同）。
 */
export function ensureBundledRipgrepEnv(metaUrl: string): string | null {
  const existing = process.env['SHANHAI_RG_PATH'];
  if (existing !== undefined && existing !== '') return existing;
  const found = findBundledRipgrep(resourceBinDirs(metaUrl));
  if (found !== null) {
    process.env['SHANHAI_RG_PATH'] = found;
    return found;
  }
  return null;
}

/**
 * 随包 MinGit → SHANHAI_GIT_PATH。
 *   关键（与桌面端同）：只有系统里「真找不到 git」时才启用随包版本 ——
 *   已装 git 的用户继续用自己那份（版本/凭据/配置都熟悉），行为不变。
 */
export function ensureBundledGitEnv(metaUrl: string): string | null {
  const existing = process.env['SHANHAI_GIT_PATH'];
  if (existing !== undefined && existing !== '') return existing;
  // 关键（与桌面端同）：只有系统里「真找不到 git」时才启用随包版本 ——
  // 已装 git 的用户继续用自己那份（版本/凭据/配置都熟悉），行为不变。
  if (systemGitAvailable()) return null;
  const found = findBundledGit(resourceBinDirs(metaUrl));
  if (found !== null) {
    process.env['SHANHAI_GIT_PATH'] = found;
    return found;
  }
  return null;
}

/**
 * CLI 启动时调用一次：把随包二进制映射到 env。
 *   · 桌面端 main.ts 有同型逻辑（ensureBundledRipgrepEnv / ensureBundledGitEnv）。
 *   · CLI（尤其是随包 CLI）必须自己调 —— 它不经过 Electron main 进程。
 *
 * 幂等：已设置则不动。找不到只提示一次，不阻塞启动（§0.1 hard rule 10）。
 */
export function ensureBundledToolEnv(metaUrl: string): void {
  const rg = ensureBundledRipgrepEnv(metaUrl);
  if (rg === null) {
    process.stderr.write(
      '[shanhai:grep] 未找到随包 ripgrep：grep 将退化为内置扫描（大仓库明显变慢）。可安装 rg 或设置 SHANHAI_RG_PATH\n',
    );
  }
  // git：仅当「系统与随包都没有」时才提示；
  //   系统已有 git 时 ensureBundledGitEnv 返回 null 但那是**故意不覆盖**（用用户自己那份）。
  const git = ensureBundledGitEnv(metaUrl);
  if (git === null && !systemGitAvailable()) {
    process.stderr.write(
      '[shanhai:git] 未找到随包 git：影子仓库回退将退化为「仅提示词回退」。可安装 git 或设置 SHANHAI_GIT_PATH\n',
    );
  }
}

/** 系统里是否已有可用 git（PATH / well-known）。 */
function systemGitAvailable(): boolean {
  try {
    return locateGit().ok;
  } catch {
    return false;
  }
}

/** 供测试与诊断：返回当前可定位到的随包二进制路径。 */
export function bundledToolPaths(metaUrl: string): { rg: string | null; git: string | null } {
  const dirs = resourceBinDirs(metaUrl);
  return {
    rg: findBundledRipgrep(dirs),
    git: findBundledGit(dirs),
  };
}

/** 规范化路径（诊断用）。 */
export function normalizeToolPath(path: string): string {
  return resolve(path);
}
