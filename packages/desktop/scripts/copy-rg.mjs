#!/usr/bin/env node
// 随包 ripgrep —— 从本地已有二进制复制（不联网下载）
//
// 为什么需要：grep 工具优先走 rg；没有 rg 时只能退化到内置 Node 扫描
//   （异步、有字节预算，但在大仓库上明显更慢、磁盘读更多）。
//
// 落点：packages/desktop/resources/bin/rg/rg(.exe)
//   · electron-builder 已声明 asarUnpack: resources/bin/**（二进制不能压在 asar 里）
//   · 启动期由 main.ts 的 ensureBundledRipgrepEnv 映射为 SHANHAI_RG_PATH
//
// 来源（按顺序，命中即停）：
//   1) SHANHAI_RG_SRC（显式指定，CI / 内网镜像用）
//   2) node_modules/@vscode/ripgrep/bin/rg
//   3) node_modules/ripgrep/bin/rg
//   4) fetch-rg.mjs（本地没有 → 从官方源下载；见下）
//
// 失败语义：缺资源不阻断打包（§0.1 hard rule 10），只 warning + exit 0；
//   安装包退化为「grep 内置扫描」。发布流水线可自行把二进制放进 resources/bin/rg/。
//
// 与 fetch-rg.mjs 的分工：copy 优先（离线可用），本地没有再 fetch（联网兜底）。
//
// 用法：node packages/desktop/scripts/copy-rg.mjs [--force]

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const repoRoot = resolve(desktopDir, '..', '..');
const exeName = process.platform === 'win32' ? 'rg.exe' : 'rg';
const targetDir = join(desktopDir, 'resources', 'bin', 'rg');
const target = join(targetDir, exeName);
const force = process.argv.includes('--force');

const log = (msg) => process.stdout.write(`[shanhai:ripgrep] ${msg}\n`);
const warn = (msg) => process.stderr.write(`[shanhai:ripgrep] WARN ${msg}\n`);

function findSource() {
  const explicit = process.env['SHANHAI_RG_SRC'];
  const candidates = [
    explicit !== undefined && explicit !== '' ? explicit : null,
    join(repoRoot, 'node_modules', '@vscode', 'ripgrep', 'bin', exeName),
    join(repoRoot, 'node_modules', 'ripgrep', 'bin', exeName),
    join(desktopDir, 'node_modules', '@vscode', 'ripgrep', 'bin', exeName),
  ].filter((p) => p !== null);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function main() {
  if (existsSync(target) && !force) {
    log(`已存在，跳过复制：${target}`);
    return;
  }
  const source = findSource();
  if (source === null) {
    // 本地没有可复制的二进制 → 回退到官方源下载（fetch-rg.mjs）。
    log('本地无可复制的 rg，回退到 fetch-rg.mjs（官方源下载）');
    const fetchScript = join(here, 'fetch-rg.mjs');
    if (existsSync(fetchScript)) {
      const r = spawnSync(process.execPath, [fetchScript, ...(force ? ['--force'] : [])], {
        stdio: 'inherit',
      });
      if (r.status === 0) return;
      warn(`fetch-rg.mjs exited with code ${r.status}`);
    }
    warn('未找到可复制的 rg（可设 SHANHAI_RG_SRC 指向二进制）。安装包将退化为 grep 内置扫描。');
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  log(`copied ${source} -> ${target}（${(statSync(target).size / 1024 / 1024).toFixed(1)} MB）`);
}

try {
  main();
} catch (e) {
  warn(`复制失败（non-fatal）：${e?.message ?? e}`);
}
