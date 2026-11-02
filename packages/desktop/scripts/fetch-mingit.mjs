#!/usr/bin/env node
// 随包 git —— MinGit（Git for Windows 便携版）下载 / 解压
//
// 为什么需要：桌面端的「一键回退到某次输入之前」依赖 git 影子仓库。
//   用户机器完全没装 git 时，由安装包自带的 MinGit 兜底（体积最小、只含命令行）。
//
// 落点：packages/desktop/resources/bin/git/
//   · electron-builder 已声明 asarUnpack: resources/bin/**（二进制不能压在 asar 里）
//   · 启动期由 main.ts 的 ensureBundledGitEnv 映射为 SHANHAI_GIT_PATH，
//     且仅在系统找不到 git 时才启用（已装 git 的用户继续用自己那份）
//
// 幂等：目标已存在可运行 git.exe 则直接跳过（--force / SHANHAI_MINGIT_FORCE=1 重下）。
// 失败：默认只 warning + exit 0（§0.1 硬规则 10：缺资源不阻断打包，
//       安装包退化为「仅提示词回退」）；发布流水线设 SHANHAI_REQUIRE_MINGIT=1 变致命。
//
// 环境变量：
//   SHANHAI_MINGIT_URL     覆盖下载地址（内网镜像）
//   SHANHAI_MINGIT_SHA256  覆盖校验值（配合 URL 覆盖使用；不设则跳过校验并告警）
//   SHANHAI_MINGIT_FORCE   1 = 强制重新下载
//   SHANHAI_REQUIRE_MINGIT 1 = 下载/校验失败时 exit 1（CI 发布用）
//
// 用法：
//   node packages/desktop/scripts/fetch-mingit.mjs [--force]

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const targetDir = join(desktopDir, 'resources', 'bin', 'git');
const cacheDir = join(desktopDir, '.cache', 'mingit');

// 固定版本 + 官方 sha256（GitHub release asset digest），避免上游漂移和供应链风险。
// 升级方式：改这三处（版本号 / tag / 每个 arch 的 sha256），跑一次脚本验证。
const MINGIT_VERSION = '2.56.0.4';
const MINGIT_TAG = 'v2.56.0.windows.4';
const MINGIT_ASSETS = {
  x64: {
    name: `MinGit-${MINGIT_VERSION}-64-bit.zip`,
    sha256: 'e3bf78351fe777fba47ddee5950082f8a98bb0f02604fdc7ba3ee2cb68ffa877',
  },
  arm64: {
    name: `MinGit-${MINGIT_VERSION}-arm64.zip`,
    sha256: '70f7649f78088c1db1d2f3571ca46a04d5bef06e4e9d56d8ed7f9829e8c6c4db',
  },
  ia32: {
    name: `MinGit-${MINGIT_VERSION}-32-bit.zip`,
    sha256: '6b3d71c7536d3c85baebaeb26d461e74c755895ccc1f4c817d0e289470419ccc',
  },
};

// 下载源：GitHub 官方 + 国内镜像（三者内容一致，都按下面的官方 sha256 校验）。
//   GitHub release 资产域（objects.githubusercontent.com）在部分内网/国内网络不可达，
//   因此默认按顺序回退；任一下载成功即校验后落盘。
const MINGIT_MIRRORS = [
  (name) => `https://github.com/git-for-windows/git/releases/download/${MINGIT_TAG}/${name}`,
  (name) => `https://registry.npmmirror.com/-/binary/git-for-windows/${MINGIT_TAG}/${name}`,
  (name) => `https://cdn.npmmirror.com/binaries/git-for-windows/${MINGIT_TAG}/${name}`,
];

const force = process.argv.includes('--force') || process.env['SHANHAI_MINGIT_FORCE'] === '1';
const requireMingit = process.env['SHANHAI_REQUIRE_MINGIT'] === '1';

const log = (msg) => process.stdout.write(`[shanhai:mingit] ${msg}\n`);
const warn = (msg) => process.stderr.write(`[shanhai:mingit] WARN ${msg}\n`);

/** 目标目录里可运行的 git 可执行文件；不存在返回 null */
function findGitExe(dir) {
  const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
  const candidates = names.flatMap((name) => [
    join(dir, 'cmd', name),
    join(dir, name),
    join(dir, 'mingw64', 'bin', name),
    join(dir, 'bin', name),
  ]);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function dirSizeBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) {
        try {
          total += statSync(abs).size;
        } catch {
          /* swallow */
        }
      }
    }
  }
  return total;
}

function resolveSources() {
  const overrideUrl = process.env['SHANHAI_MINGIT_URL'];
  if (overrideUrl !== undefined && overrideUrl !== '') {
    const overrideSha = process.env['SHANHAI_MINGIT_SHA256'];
    return {
      urls: [overrideUrl],
      sha256: overrideSha !== undefined && overrideSha !== '' ? overrideSha.toLowerCase() : null,
      name: overrideUrl.split('/').pop() ?? 'mingit.zip',
    };
  }
  const asset = MINGIT_ASSETS[process.arch] ?? MINGIT_ASSETS.x64;
  return {
    urls: MINGIT_MIRRORS.map((build) => build(asset.name)),
    sha256: asset.sha256,
    name: asset.name,
  };
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || res.body === null) {
    throw new Error(`下载失败 HTTP ${res.status} ${res.statusText}`);
  }
  mkdirSync(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
  return part;
}

function sha256File(path) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', rejectHash)
      .on('end', () => resolveHash(hash.digest('hex')));
  });
}

/**
 * 按顺序尝试各下载源；网络失败换下一个源，但「下载成功但 sha256 不符」视为硬错误
 * （不换源重试，避免把内容异常掩盖成网络抖动）。
 */
async function fetchArchive(urls, zipPath, expectedSha) {
  let lastError = null;
  for (const url of urls) {
    log(`下载 ${url}`);
    let part;
    try {
      part = await download(url, zipPath);
    } catch (e) {
      lastError = e;
      warn(`该源下载失败：${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const actual = await sha256File(part);
    if (expectedSha === null) {
      warn(`未配置 SHANHAI_MINGIT_SHA256，未校验完整性（actual=${actual}）`);
    } else if (actual !== expectedSha) {
      rmSync(part, { force: true });
      throw new Error(
        `sha256 不匹配：期望 ${expectedSha}，实际 ${actual}（来源 ${url}，已拒绝使用）`,
      );
    }
    renameSync(part, zipPath);
    log(`校验通过 sha256=${actual}`);
    return;
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`所有下载源均失败：${reason}`);
}

function extractZip(zipPath, outDir) {
  mkdirSync(outDir, { recursive: true });
  // Windows 10 1803+ / macOS 自带 bsdtar，支持直接解 zip，且比 Expand-Archive 快一个数量级
  const tar = spawnSync('tar', ['-xf', zipPath, '-C', outDir], { stdio: 'inherit' });
  if (tar.status === 0) return;
  if (process.platform === 'win32') {
    log('tar 解压失败，回退到 PowerShell Expand-Archive（较慢）');
    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -Force -LiteralPath '${zipPath}' -DestinationPath '${outDir}'`,
      ],
      { stdio: 'inherit' },
    );
    if (ps.status === 0) return;
    throw new Error('解压失败：tar 与 Expand-Archive 都无法解开该文件（下载内容不是有效 zip？）');
  }
  const unzip = spawnSync('unzip', ['-q', '-o', zipPath, '-d', outDir], { stdio: 'inherit' });
  if (unzip.status !== 0) {
    throw new Error('解压失败：tar 与 unzip 都无法解开该文件（下载内容不是有效 zip？）');
  }
}

async function main() {
  if (process.platform !== 'win32') {
    // macOS/Linux 发行版自带 /usr/bin/git，且没有官方便携包 → 不随包，直接跳过
    log(`跳过：当前平台 ${process.platform} 不随包 git（系统 git 由 locateGit 从 PATH 获取）`);
    return;
  }

  const existing = findGitExe(targetDir);
  if (existing !== null && !force) {
    log(
      `已存在，跳过下载：${existing}（${(dirSizeBytes(targetDir) / 1024 / 1024).toFixed(1)} MB）`,
    );
    return;
  }

  const source = resolveSources();
  const zipPath = join(cacheDir, source.name);
  if (!existsSync(zipPath) || force) {
    await fetchArchive(source.urls, zipPath, source.sha256);
  } else {
    log(`复用缓存 ${zipPath}`);
    if (source.sha256 !== null) {
      const actual = await sha256File(zipPath);
      if (actual !== source.sha256) {
        rmSync(zipPath, { force: true });
        throw new Error(
          `缓存文件 sha256 不匹配：期望 ${source.sha256}，实际 ${actual}（已删除，请重跑）`,
        );
      }
    }
  }

  const staging = join(cacheDir, 'staging');
  rmSync(staging, { recursive: true, force: true });
  extractZip(zipPath, staging);
  const stagedExe = findGitExe(staging);
  if (stagedExe === null) {
    throw new Error('解压产物中找不到 git 可执行文件（MinGit 布局变了？）');
  }
  // 先验证再落盘：避免把半坏的目录装进 resources/bin（否则下次会误判为「已存在」而跳过）
  const version = spawnSync(stagedExe, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (version.status !== 0) {
    throw new Error(
      `随包 git 无法运行：${(version.stderr ?? '').trim() || `exit ${version.status}`}`,
    );
  }

  // 原子替换：先删旧目录再 rename，避免新旧文件混在一起
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(dirname(targetDir), { recursive: true });
  renameSync(staging, targetDir);

  const exe = findGitExe(targetDir);
  if (exe === null) throw new Error('安装后找不到 git 可执行文件');
  log(
    `${String(version.stdout).trim()} → ${exe}（${(dirSizeBytes(targetDir) / 1024 / 1024).toFixed(1)} MB）`,
  );
}

main().catch((e) => {
  const message = e instanceof Error ? e.message : String(e);
  rmSync(join(cacheDir, 'staging'), { recursive: true, force: true });
  if (requireMingit) {
    process.stderr.write(`[shanhai:mingit] ERROR ${message}\n`);
    process.exit(1);
  }
  warn(message);
  warn(
    '未随包 git：安装包将退化为「仅提示词回退」；发布流水线设 SHANHAI_REQUIRE_MINGIT=1 可让缺失变成致命错误',
  );
  process.exit(0);
});
