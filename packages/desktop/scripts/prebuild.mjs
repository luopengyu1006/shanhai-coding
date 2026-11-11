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

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');

// pnpm 二进制在 Windows PATH 里通常是 pnpm.cmd，spawn 需要显式区分
const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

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

// ─── 1.5) 随包 git（MinGit）─────────────────────────────────────────────────
//
//   「一键回退到某次输入之前」依赖 git；没装 git 的机器需要安装包自带的 MinGit 兜底。
//   下载到 resources/bin/git/（asarUnpack 已覆盖），启动期由 main.ts 映射为
//   SHANHAI_GIT_PATH，且仅在系统找不到 git 时才启用。
//
//   失败语义：默认不阻断打包（§0.1 hard rule 10），安装包退化为「仅提示词回退」；
//   发布流水线设 SHANHAI_REQUIRE_MINGIT=1 让缺失变成致命错误。
try {
  const fetchMingit = resolve(here, 'fetch-mingit.mjs');
  if (existsSync(fetchMingit)) {
    const r = spawnSync(process.execPath, [fetchMingit], { stdio: 'inherit' });
    if (r.status !== 0) {
      log(`ERROR: fetch-mingit exited with code ${r.status}（要求随包 git 时请检查网络/镜像）`);
      process.exit(1);
    }
  }
} catch (e) {
  log(`fetch-mingit failed: ${e?.message ?? e} (non-fatal)`);
}

// ─── 1.6) 随包 ripgrep ─────────────────────────────────────────────────────
//
//   grep 优先走 rg；没有 rg 时退化到内置异步扫描（大仓库明显更慢）。
//   这里只做「本地已有二进制 → resources/bin/rg/」的复制，不联网下载：
//   缺资源时 warning 并跳过（§0.1 hard rule 10），安装包仍可正常启动。
try {
  const copyRg = resolve(here, 'copy-rg.mjs');
  if (existsSync(copyRg)) {
    const r = spawnSync(process.execPath, [copyRg], { stdio: 'inherit' });
    if (r.status !== 0) log(`copy-rg exited with code ${r.status} (non-fatal)`);
  }
} catch (e) {
  log(`copy-rg failed: ${e?.message ?? e} (non-fatal)`);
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

// ─── 5) renderer 产物 → resources/renderer ────────────────────────────────
//
//   electron-builder 的 files 只收 desktop 包内的文件，apps/renderer/dist 在兄弟目录
//   → 必须拷进来才能进安装包。dev 链路完全不受影响（dev 仍用 vite dev server，
//   从不读 resources/renderer）。
//
//   打包后由 main.ts 的 isPackagedApp 分支以 file:// 加载
//   <app.getAppPath()>/resources/renderer/index.html。
//
//   §关键：必须保证打进去的是「最新」renderer，而不是上次构建留下的陈旧快照。
//     历史事故：apps/renderer/dist 停留在 10-20，而源码已提交到 10-23，
//     prebuild 忠实地复制了陈旧产物 → 安装包里没有新功能，dev 与打包表现不一致。
//     根因是 prebuild 只「复制」，从不「构建」，且 dist 脚本绕过了 build 链。
//
//   策略（自动重建）：
//     · 缺产物 → 调 renderer build
//     · 产物陈旧（任一输入文件 mtime > dist/index.html mtime）→ 调 renderer build
//     · 产物新鲜 → 直接复制
//   选自动重建而非 fail：dist 本就是发布命令，多花几秒换「不会悄悄打出旧包」。
const rendererDist = resolve(desktopDir, '..', '..', 'apps', 'renderer', 'dist');
const rendererIndex = join(rendererDist, 'index.html');
const rendererPkgDir = resolve(desktopDir, '..', '..', 'apps', 'renderer');
const rendererSrc = join(rendererPkgDir, 'src');
const rendererTarget = join(desktopDir, 'resources', 'renderer');

// 陈旧判定的输入集合：
//   · renderer/src/**            —— UI 源码
//   · renderer/index.html        —— vite 入口模板
//   · renderer/vite.config.ts    —— 构建配置
//   · packages/contracts/src/**  —— renderer 的 runtime dependency（类型 + 运行时常量）
//     漏掉 contracts 会导致：contracts 改了但 renderer 产物没重建 → 打包版行为与 dev 不一致。
const staleInputs = [
  rendererSrc,
  join(rendererPkgDir, 'index.html'),
  join(rendererPkgDir, 'vite.config.ts'),
  resolve(desktopDir, '..', 'contracts', 'src'),
];

// 收集上述输入的最新 mtime（用于陈旧判定）
function latestSourceMtime(paths) {
  let latest = 0;
  const visit = (p) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(p, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) visit(join(p, e.name));
    } else if (st.isFile()) {
      if (st.mtimeMs > latest) latest = st.mtimeMs;
    }
  };
  for (const p of paths) visit(p);
  return latest;
}

// 触发 renderer 构建（从 desktop 目录执行，pnpm --filter 会向上定位 workspace root）
//
//   顺序要点：必须先确保 @shanhai/contracts 的 dist 是新的，再构建 renderer。
//     renderer 的 vite build 会把 contracts 内联进 bundle（它走 packages/contracts/dist），
//     而 prebuild 跑在 desktop 的 `tsc -b` 之前 —— 若 contracts 源码比 dist 新，
//     重建出的 renderer 会内联旧 contracts，打包版与 dev 再次不一致。
function runPnpm(args, label) {
  const r = spawnSync(pnpmBin, args, {
    cwd: desktopDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) {
    log(`ERROR: ${label} failed (exit ${r.status})`);
    return false;
  }
  return true;
}

function buildRenderer() {
  // 先补齐 contracts（renderer 的 runtime dependency）
  const contractsSrc = resolve(desktopDir, '..', 'contracts', 'src');
  const contractsDist = resolve(desktopDir, '..', 'contracts', 'dist');
  const contractsDistIndex = join(contractsDist, 'index.js');
  const contractsStale =
    !existsSync(contractsDistIndex) ||
    latestSourceMtime([contractsSrc]) > statSync(contractsDistIndex).mtimeMs;
  if (contractsStale) {
    log('contracts dist missing or stale -> running `pnpm --filter @shanhai/contracts build`');
    if (!runPnpm(['--filter', '@shanhai/contracts', 'build'], 'contracts build')) {
      return false;
    }
  }

  log('renderer dist missing or stale -> running `pnpm --filter renderer build`');
  if (!runPnpm(['--filter', 'renderer', 'build'], 'renderer build')) {
    return false;
  }
  return existsSync(rendererIndex);
}

let needsBuild = !existsSync(rendererIndex);
let reason = 'missing';
if (!needsBuild) {
  const distMtime = statSync(rendererIndex).mtimeMs;
  const srcMtime = latestSourceMtime(staleInputs);
  if (srcMtime > distMtime) {
    needsBuild = true;
    reason = 'stale';
  }
}

if (needsBuild) {
  log(`renderer dist ${reason} (dist=${existsSync(rendererIndex) ? 'exists' : 'absent'})`);
  if (!buildRenderer()) {
    log('ERROR: renderer build did not produce index.html.');
    log('  -> packaged app will have NO UI. Fix the renderer build, then retry.');
    process.exit(1);
  }
}

rmSync(rendererTarget, { recursive: true, force: true });
cpSync(rendererDist, rendererTarget, {
  recursive: true,
  filter: (src) => !src.endsWith('.map'),
});
log(`copied renderer dist -> ${rendererTarget}`);

// ─── 4) §P2-D — 同步 preload.js 的 IPC_WHITELIST（sandbox CJS 不能 require ESM）────
//
//   背景：preload.js 在 sandbox 下不能 require dist 的 ESM 编译产物，
//   所以把 IPC_WHITELIST 写成了硬编码数组。手动维护容易漂移（每次给
//   contracts 加 channel 都要同步改这里）→ build 前自动从 contracts 同步。
//   跑挂 / 抛错都不影响 build：漂移可被 build 时检测到并修复。
try {
  const syncScript = resolve(here, 'sync-preload-whitelist.mjs');
  if (existsSync(syncScript)) {
    const r = spawnSync(process.execPath, [syncScript], { stdio: 'inherit' });
    if (r.status !== 0) {
      log(`preload-whitelist sync exited with code ${r.status} (non-fatal)`);
    }
  }
} catch (e) {
  log(`preload-whitelist sync failed: ${e?.message ?? e} (non-fatal)`);
}

process.exit(0);
