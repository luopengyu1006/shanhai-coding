// 系统 git 定位（与 packages/retrieval/src/rg/ripgrep.ts 的 locateRipgrep 同构）
//
// 优先级：SHANHAI_GIT_PATH（显式覆盖）> PATH 扫描 > 平台 well-known 路径
//
// 为什么 PATH 排在随包之前：已经装过 git 的用户必须继续用自己那份（版本新、
// 凭据/配置熟悉），随包 MinGit 只是「完全没装 git 的机器」的兜底。桌面端启动期
// 先用 locateGit() 探测：命中就不动；只有探测失败时才把随包路径写进
// SHANHAI_GIT_PATH（见 packages/desktop/src/main/main.ts ensureBundledGitEnv）。
//
// 调用方一律用 value.binaryPath spawn（绝对路径，带空格也安全：不走 shell）。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Result } from '@shanhai/contracts';

export type GitLocationSource = 'env' | 'path' | 'well-known';

export interface GitLocation {
  binaryPath: string;
  source: GitLocationSource;
}

export interface GitLocatorOptions {
  env?: NodeJS.ProcessEnv;
  envVar?: string;
  platform?: NodeJS.Platform;
  /** 显式注入 PATH 目录列表（测试用；缺省按 env.PATH 切分） */
  pathDirs?: readonly string[];
  /** 显式注入 well-known 候选（测试用） */
  wellKnownPaths?: readonly string[];
}

export function gitBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'git.exe' : 'git';
}

export function gitPathSearchDirs(opts: GitLocatorOptions = {}): string[] {
  if (opts.pathDirs !== undefined) return [...opts.pathDirs];
  const raw = (opts.env ?? process.env)['PATH'];
  if (raw === undefined || raw === '') return [];
  const platform = opts.platform ?? process.platform;
  // Windows 的 PATH 条目可能带引号（含空格路径的老式写法），扫描前先剥掉
  return raw
    .split(platform === 'win32' ? ';' : ':')
    .map((dir) => dir.trim().replace(/^"+|"+$/g, ''))
    .filter((dir) => dir !== '');
}

export function defaultGitWellKnownPaths(opts: GitLocatorOptions = {}): string[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env['LOCALAPPDATA'];
    return [
      join(programFiles, 'Git', 'cmd', 'git.exe'),
      join(programFilesX86, 'Git', 'cmd', 'git.exe'),
      ...(localAppData !== undefined && localAppData !== ''
        ? [join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe')]
        : []),
      // 部分安装器只提供 bin/git.exe（cmd 目录缺失时的兜底）
      join(programFiles, 'Git', 'bin', 'git.exe'),
    ];
  }
  if (platform === 'darwin') {
    return ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  }
  return ['/usr/bin/git', '/usr/local/bin/git', '/snap/bin/git'];
}

export function locateGit(opts: GitLocatorOptions = {}): Result<GitLocation, Error> {
  const env = opts.env ?? process.env;
  const envVar = opts.envVar ?? 'SHANHAI_GIT_PATH';
  const fromEnv = env[envVar];
  if (fromEnv !== undefined && fromEnv !== '' && existsSync(fromEnv)) {
    return ok({ binaryPath: fromEnv, source: 'env' });
  }
  const name = gitBinaryName(opts.platform ?? process.platform);
  for (const dir of gitPathSearchDirs(opts)) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return ok({ binaryPath: candidate, source: 'path' });
  }
  for (const candidate of opts.wellKnownPaths ?? defaultGitWellKnownPaths(opts)) {
    if (existsSync(candidate)) return ok({ binaryPath: candidate, source: 'well-known' });
  }
  return err(new Error(`git not found: ${envVar} unset, not on PATH, no well-known path exists`));
}

/**
 * spawn 用的 git 路径。定位失败时退回裸 `'git'`：保持改造前的失败形态
 * （spawn ENOENT），让上层统一的「git 不可用」判定接管降级。
 */
export function resolveGitBinary(opts: GitLocatorOptions = {}): string {
  const located = locateGit(opts);
  return located.ok ? located.value.binaryPath : 'git';
}
