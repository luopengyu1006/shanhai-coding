#!/usr/bin/env node
// 随包 ripgrep —— 下载官方发行版二进制（与 fetch-mingit.mjs 同构）
//
// 为什么需要：
//   · grep 工具优先走 rg；没有 rg 时退化为内置 Node 扫描（大仓库明显变慢）。
//   · 桌面端与随包 CLI 都需要它 —— CLI 走 ELECTRON_RUN_AS_NODE，不经过
//     Electron main 进程，拿不到 main.ts 的 SHANHAI_RG_PATH 映射。
//
// 落点：packages/desktop/resources/bin/rg/rg(.exe)
//   · electron-builder 已声明 asarUnpack: resources/bin/**（二进制不能压在 asar 里）
//   · 桌面端由 main.ts 的 ensureBundledRipgrepEnv 映射为 SHANHAI_RG_PATH
//   · 随包 CLI 由 CLI 侧的同名 helper 映射（同源逻辑）
//
// 与 copy-rg.mjs 的分工：
//   copy-rg.mjs —— 「本地已有二进制 → 复制」（离线/内网场景，优先）
//   fetch-rg.mjs —— 「本地没有 → 从官方源下载」（兜底）
//   两者都幂等；copy 优先，失败再 fetch。
//
// 幂等：目标已存在可执行则跳过（--force / SHANHAI_RG_FORCE=1 重下）。
// 失败：默认 warning + exit 0（§0.1 硬规则 10）；发布流水线设
//       SHANHAI_REQUIRE_RG=1 变致命。
//
// 环境变量：
//   SHANHAI_RG_URL        覆盖下载地址（内网镜像）
//   SHANHAI_RG_SHA256     覆盖校验值
//   SHANHAI_RG_FORCE      1 = 强制重新下载
//   SHANHAI_REQUIRE_RG    1 = 下载/校验失败时 exit 1
//
// 用法：node packages/desktop/scripts/fetch-rg.mjs [--force]

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const targetDir = join(desktopDir, 'resources', 'bin', 'rg');
const cacheDir = join(desktopDir, '.cache', 'ripgrep');
// 目标可执行文件名（与 copy-rg.mjs 同一约定：resources/bin/rg/rg.exe）
const targetExe = join(targetDir, process.platform === 'win32' ? 'rg.exe' : 'rg');

// 固定版本 + 官方 sha256（取自 upstream release 的 .sha256 资产，勿手改）。
// 升级方式：改这两处（tag / 每个平台的 sha256），跑一次脚本验证。
const RG_TAG = '16.0.0';
const RG_ASSETS = {
  'win32-x64': {
    name: 'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip',
    sha256: 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931',
    archive: 'zip',
  },
  'win32-arm64': {
    name: 'ripgrep-16.0.0-aarch64-pc-windows-msvc.zip',
    sha256: '3302ede09745d33ca2b287bf3c6434c54cb35c3b408a7d3a265939961add5a1a',
    archive: 'zip',
  },
  'darwin-x64': {
    name: 'ripgrep-16.0.0-x86_64-apple-darwin.tar.gz',
    sha256: 'aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa',
    archive: 'tar.gz',
  },
  'darwin-arm64': {
    name: 'ripgrep-16.0.0-aarch64-apple-darwin.tar.gz',
    sha256: '5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1',
    archive: 'tar.gz',
  },
  'linux-x64': {
    name: 'ripgrep-16.0.0-x86_64-unknown-linux-gnu.tar.gz',
    sha256: '165451eaf35f977c0bd6cff1fb93e4fcce0ebd87e90a4b5e976507baf50f4a03',
    archive: 'tar.gz',
  },
  'linux-arm64': {
    name: 'ripgrep-16.0.0-aarch64-unknown-linux-gnu.tar.gz',
    sha256: '0b0bddcfaf42be1f3c56bf929d70defd1a2d96f2577aecbd7029a3734ddb4740',
    archive: 'tar.gz',
  },
};

const force = process.argv.includes('--force') || process.env['SHANHAI_RG_FORCE'] === '1';
const requireRg = process.env['SHANHAI_REQUIRE_RG'] === '1';

const log = (msg) => process.stdout.write(`[shanhai:ripgrep] ${msg}\n`);
const warn = (msg) => process.stderr.write(`[shanhai:ripgrep] WARN ${msg}\n`);

function platformKey() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `win32-${arch}`;
  if (process.platform === 'darwin') return `darwin-${arch}`;
  if (process.platform === 'linux') return `linux-${arch}`;
  return null;
}

function exeName() {
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}

function findRgExe(dir) {
  if (!existsSync(dir)) return null;
  const exe = exeName();
  // tar.gz 解出来是 ripgrep-<ver>-<target>/rg；zip 是 ripgrep-<ver>-<target>/rg.exe
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(dir, entry.name, exe);
    if (existsSync(candidate)) return candidate;
  }
  const flat = join(dir, exe);
  return existsSync(flat) ? flat : null;
}

function dirSizeBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else total += statSync(p).size;
  }
  return total;
}

function resolveSources() {
  const key = platformKey();
  if (key === null) return null;
  const asset = RG_ASSETS[key];
  const overrideUrl = process.env['SHANHAI_RG_URL'];
  const overrideSha = process.env['SHANHAI_RG_SHA256'];
  return {
    name: asset.name,
    archive: asset.archive,
    sha256: overrideSha !== undefined && overrideSha !== '' ? overrideSha : asset.sha256,
    urls:
      overrideUrl !== undefined && overrideUrl !== ''
        ? [overrideUrl]
        : [
            `https://github.com/BurntSushi/ripgrep/releases/download/${RG_TAG}/${asset.name}`,
            `https://ghproxy.net/https://github.com/BurntSushi/ripgrep/releases/download/${RG_TAG}/${asset.name}`,
          ],
  };
}

async function download(url, dest) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'shanhai-build' },
  });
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

async function fetchArchive(urls, archivePath, expectedSha) {
  let lastError = null;
  for (const url of urls) {
    log(`下载 ${url}`);
    let part;
    try {
      part = await download(url, archivePath);
    } catch (e) {
      lastError = e;
      warn(`该源下载失败：${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const actual = await sha256File(part);
    if (expectedSha === null) {
      warn(`未配置校验值，未校验完整性（actual=${actual}）`);
    } else if (actual !== expectedSha) {
      rmSync(part, { force: true });
      throw new Error(
        `sha256 不匹配：期望 ${expectedSha}，实际 ${actual}（来源 ${url}，已拒绝使用）`,
      );
    }
    renameSync(part, archivePath);
    log(`校验通过 sha256=${actual}`);
    return;
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`所有下载源均失败：${reason}`);
}

function extractArchive(archivePath, outDir) {
  mkdirSync(outDir, { recursive: true });
  const tar = spawnSync('tar', ['-xf', archivePath, '-C', outDir], { stdio: 'inherit' });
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
        `Expand-Archive -Force -LiteralPath '${archivePath}' -DestinationPath '${outDir}'`,
      ],
      { stdio: 'inherit' },
    );
    if (ps.status === 0) return;
    throw new Error('解压失败：tar 与 Expand-Archive 都无法解开该文件（下载内容不是有效归档？）');
  }
  const unzip = spawnSync('unzip', ['-q', '-o', archivePath, '-d', outDir], { stdio: 'inherit' });
  if (unzip.status !== 0) {
    throw new Error('解压失败：tar 与 unzip 都无法解开该文件（下载内容不是有效归档？）');
  }
}

async function main() {
  const source = resolveSources();
  if (source === null) {
    log(`跳过：当前平台 ${process.platform}/${process.arch} 无随包 ripgrep 资产`);
    return;
  }

  const existing = findRgExe(targetDir);
  if (existing !== null && !force) {
    log(
      `已存在，跳过下载：${existing}（${(dirSizeBytes(targetDir) / 1024 / 1024).toFixed(1)} MB）`,
    );
    return;
  }

  const archivePath = join(cacheDir, source.name);
  if (!existsSync(archivePath) || force) {
    await fetchArchive(source.urls, archivePath, source.sha256);
  } else {
    log(`复用缓存 ${archivePath}`);
    const actual = await sha256File(archivePath);
    if (actual !== source.sha256) {
      rmSync(archivePath, { force: true });
      throw new Error(
        `缓存文件 sha256 不匹配：期望 ${source.sha256}，实际 ${actual}（已删除，请重跑）`,
      );
    }
  }

  const staging = join(cacheDir, 'staging');
  rmSync(staging, { recursive: true, force: true });
  extractArchive(archivePath, staging);

  const stagedExe = findRgExe(staging);
  if (stagedExe === null) {
    throw new Error('解压产物中找不到 rg 可执行文件（ripgrep 归档布局变了？）');
  }
  // 先验证再落盘：避免把半坏的二进制装进 resources/bin
  const version = spawnSync(stagedExe, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (version.status !== 0) {
    throw new Error(
      `随包 rg 无法运行：${(version.stderr ?? '').trim() || `exit ${version.status}`}`,
    );
  }

  // 落盘布局与 copy-rg.mjs 保持一致：resources/bin/rg/rg.exe（扁平单文件）。
  //   不能直接把解压目录 rename 过去 —— 归档里带版本号子目录
  //   （ripgrep-<ver>-<target>/rg.exe），与查找约定（bin/rg/rg.exe）对不上。
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(stagedExe, targetExe);
  // Windows 上 rg.exe 依赖同目录的 DLL —— 把解压目录里的伴生文件一并带上。
  const stagedDir = dirname(stagedExe);
  for (const entry of readdirSync(stagedDir)) {
    if (entry === basename(stagedExe)) continue;
    const src = join(stagedDir, entry);
    if (statSync(src).isDirectory()) {
      cpSync(src, join(targetDir, entry), { recursive: true, dereference: true });
    }
  }

  const exe = findRgExe(targetDir);
  if (exe === null) throw new Error('安装后找不到 rg 可执行文件');
  log(
    `${String(version.stdout).trim()} → ${exe}（${(dirSizeBytes(targetDir) / 1024 / 1024).toFixed(1)} MB）`,
  );
}

main().catch((e) => {
  const message = e instanceof Error ? e.message : String(e);
  rmSync(join(cacheDir, 'staging'), { recursive: true, force: true });
  if (requireRg) {
    process.stderr.write(`[shanhai:ripgrep] ERROR ${message}\n`);
    process.exit(1);
  }
  warn(message);
  warn('未随包 ripgrep：grep 工具将退化为内置扫描（大仓库明显变慢）');
  process.exit(0);
});
