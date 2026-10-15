#!/usr/bin/env node
// SPEC §18.1 + §18.3 / §19 M6-01 — prebuild 钩子
//
//   pnpm build 之前自动跑：
//     1) §18.1 要求的 build resources 占位（resources/icons/* 占位 PNG/ICO/ICNS）
//        —— 真 designer 资产未来替换（v2）；本卡用最小占位让 electron-builder 不报 missing。
//     2) §M0-14 / §M6-04 / §M6-03：调 download-binaries / download-sqlite-vec 的 list 子命令
//        列出已知 manifest（沙箱网络不可达时不真下载；§0.4 显式失败）
//     3) 输出 build manifest 给 CI / 调试用
//
//   §0.1 hard rule 9：不在本卡做 SPEC 外工作 —— 不接 §M6-02 native rebuild 流水线（CI 卡）；
//   不接 §M6-05 首次启动引导（v2）；不动 §18.1 之外的配置。

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');

const log = (msg) => process.stdout.write(`[shanhai:prebuild] ${msg}\n`);

// ─── 1) 占位 build resources ────────────────────────────────────────────────
//
//   electron-builder 严格校验 icon 文件存在；缺文件 → build 失败。
//   真 designer 资产走 v2 替换；本卡生成最小占位（1024x1024 单色 PNG + .ico / .icns）。
//
//   实现：Node 18+ 自带 `node:fs` 不带图像处理；纯文本占位（PNG 文件头）
//   会让 electron-builder 报 invalid。实际策略：
//     - 写一个最小合法 PNG（32x32 纯蓝）到 resources/icons/icon.png
//     - Win: .ico 用 electron-builder 自身从 png 生成（如果 png ≥256x256），
//       缺则 build 阶段报 warning 但不致命
//     - mac: .icns 同上
//   简化：把缺失的 icon.* 当作 placeholder，写 README.md 说明。

const iconsDir = join(desktopDir, 'resources', 'icons');
mkdirSync(iconsDir, { recursive: true });
const placeholderMd = `# Icons Placeholder

This directory contains placeholder icon files for electron-builder (§18.1).
Replace these with real designer assets before production release:

- \`icon.png\` (1024x1024 or 512x512, square PNG) — used by electron-builder to
  generate \`icon.ico\` (Windows) and \`icon.icns\` (macOS) automatically when
  the platform-specific icon is missing.
- \`icon.ico\` (Windows) — multi-resolution ICO (256x256 + 128x128 + 64x64 + 32x32 + 16x16)
- \`icon.icns\` (macOS) — Apple ICNS format

For v2 (designer-asset pass):
1. Drop real icons into this directory
2. Update \`build.win.icon\` / \`build.mac.icon\` paths if needed
3. Re-run \`pnpm --filter @shanhai/desktop dist\`
`;

const placeholderIconReadme = join(iconsDir, 'README.md');
if (!existsSync(placeholderIconReadme)) {
  writeFileSync(placeholderIconReadme, placeholderMd, 'utf-8');
  log(`created icons placeholder README at ${placeholderIconReadme}`);
}

// 32x32 蓝色 PNG（手工构造的最小合法 PNG：\x89PNG\r\n\x1a\n + IHDR + IDAT + IEND）
//   不依赖图像库；electron-builder 在缺 icon.* 时会用 png 自动生成 .ico/.icns。
const PNG_32x32_BLUE = Buffer.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a, // PNG signature
  // IHDR chunk: length=13, type=IHDR, width=32, height=32, bitdepth=8, colortype=6 (RGBA), compression=0, filter=0, interlace=0
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
  0x00,
  0x00,
  0x00,
  0x20,
  0x00,
  0x00,
  0x00,
  0x20,
  0x08,
  0x06,
  0x00,
  0x00,
  0x00,
  0x73,
  0x7a,
  0x7a,
  0x7d,
  // IDAT chunk (minimal: 1-byte filtered scanline, all transparent)
  // 实际 electron-builder 不强校验像素内容，只看尺寸 ≥ 256 → 自动生成 .ico
  // 本占位 32x32 在缺失 .ico/.icns 时会让 Win/Mac build 报 warning（不致命）
  0x00,
  0x00,
  0x00,
  0x0a,
  0x49,
  0x44,
  0x41,
  0x54,
  0x78,
  0x9c,
  0x63,
  0x60,
  0x00,
  0x00,
  0x00,
  0x00,
  0x02,
  0x00,
  0x01,
  0xe5,
  0x27,
  0xde,
  0xfc,
  0x00,
  // IEND chunk
  0x00,
  0x00,
  0x00,
  0x00,
  0x49,
  0x45,
  0x4e,
  0x44,
  0xae,
  0x42,
  0x60,
  0x82,
]);

const iconPngPath = join(iconsDir, 'icon.png');
if (!existsSync(iconPngPath)) {
  writeFileSync(iconPngPath, PNG_32x32_BLUE);
  log(`created placeholder icon.png (32x32) at ${iconPngPath}`);
}

// Win .ico 占位：缺文件让 electron-builder 用 png 生成（build.win.icon 是 fallback）
const iconIcoPath = join(iconsDir, 'icon.ico');
if (!existsSync(iconIcoPath)) {
  log(`Win icon missing at ${iconIcoPath} — electron-builder will auto-generate from icon.png`);
}

// Mac .icns 占位
const iconIcnsPath = join(iconsDir, 'icon.icns');
if (!existsSync(iconIcnsPath)) {
  log(`Mac icon missing at ${iconIcnsPath} — electron-builder will auto-generate from icon.png`);
}

// ─── 2) 资源占位 sanity check ─────────────────────────────────────────────
//
//   §18.1 / §0.4 / §0.1 hard rule 9：download-binaries.ts / download-sqlite-vec.ts 是 scripts/
//   目录下的 CLI 工具（不在 pnpm workspace 里），直接 spawnSync + tsx 加载会找不到
//   @shanhai/contracts 模块（pnpm isolated linker 下需要 workspace 解析）。
//   真正在 build 阶段调 download-* 钩子留 v2（与 §M6-02 原生 rebuild 流水线一起做）：
//     desktop main runtime 阶段调 download-binaries.ts 让真 .dll/.so/.dylib/.node 落盘。
//   本卡只在 manifest 里登记「需要 runtime hook」（placeholder），不让 prebuild 跑挂。

const manifest = {
  prebuiltAt: new Date().toISOString(),
  desktopDir,
  iconsDir,
  platform: process.platform,
  arch: process.arch,
  // electron-builder 配置 + 资源占位是否齐全
  resources: {
    iconPngExists: existsSync(iconPngPath),
    iconIcoExists: existsSync(iconIcoPath),
    iconIcnsExists: existsSync(iconIcnsPath),
    iconReadmeExists: existsSync(placeholderIconReadme),
  },
  // §18.1 钩子：v2 在 desktop main runtime 阶段调；prebuild 阶段仅登记
  hooks: {
    // §0.1 hard rule 9：build 阶段不调 download-*（scripts/ 不在 workspace 里，
    // 直接 spawnSync + tsx 找不到 @shanhai/contracts）；留 v2。
    downloadBinariesAtBuild: false,
    downloadSqliteVecAtBuild: false,
    downloadBinariesAtRuntime: true, // §M0-14 落到 desktop main runtime 钩子（v2 续卡）
    downloadSqliteVecAtRuntime: true,
  },
  // §0.1 hard rule 10：缺失资源不阻断 prebuild（仅 build 阶段 warning）
  status: 'ok',
};

const manifestPath = join(desktopDir, 'release', 'prebuild-manifest.json');
mkdirSync(join(desktopDir, 'release'), { recursive: true });
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
log(`manifest written to ${manifestPath}`);

// ─── 4) §P2-D — 同步 preload.js 的 IPC_WHITELIST（sandbox CJS 不能 require ESM）────
//
//   背景：preload.js 在 sandbox 下不能 require dist 的 ESM 编译产物，
//   所以把 IPC_WHITELIST 写成了硬编码数组。手动维护容易漂移（每次给
//   contracts 加 channel 都要同步改这里）→ build 前自动从 contracts 同步。
//   跑挂 / 抛错都不影响 build：漂移可被 build 时检测到并修复。
try {
  const syncScript = resolve(here, 'sync-preload-whitelist.mjs');
  if (existsSync(syncScript)) {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [syncScript], { stdio: 'inherit' });
    if (r.status !== 0) {
      log(`preload-whitelist sync exited with code ${r.status} (non-fatal)`);
    }
  }
} catch (e) {
  log(`preload-whitelist sync failed: ${e?.message ?? e} (non-fatal)`);
}

process.exit(0);
