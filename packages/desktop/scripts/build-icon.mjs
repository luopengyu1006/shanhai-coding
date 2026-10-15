#!/usr/bin/env node
// 生成山海烛龙 · shanhai-coding 程序图标
//
// 设计的核心意图：
//   * 与 renderer 的 .zh-brand-mark / .zh-empty-stage-mark 一脉相承：
//       玄夜底 + 朱砂方印 + 篆体「烛」字 + 铜金描边 + 轻微旋转
//   * 与 SPEC §14.4 调色板严格对齐（玄夜 / 烛瞳 / 山气 / 铜金 / 素宣）
//   * 1024x1024 主 PNG 喂给 electron-builder 自动生成 .ico / .icns；
//     这里再额外手搓一个多尺寸 PNG-in-ICO 直接落盘 icon.ico，
//     避免 dev mode 启动时缺 .ico 导致 Windows 标题栏图标缺失。
//
// 依赖：sharp（已在 .pnpm 缓存中；如不可用会清晰报错）。
//
// 用法：
//   pnpm --filter @shanhai/desktop run build:icon
//   node packages/desktop/scripts/build-icon.mjs

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const iconsDir = join(desktopDir, 'resources', 'icons');

mkdirSync(iconsDir, { recursive: true });

const log = (m) => process.stdout.write(`[shanhai:build-icon] ${m}\n`);
const err = (m) => process.stderr.write(`[shanhai:build-icon] ERROR: ${m}\n`);

// ─── 调色板（与 apps/renderer/src/styles/tokens.css 镜像） ───────────────────
const PALETTE = {
  // 玄夜 · 背景
  bg: '#0b0c10',
  bgCanvas: '#0e1015',
  // 烛瞳 · 朱砂
  vermilionStrong: '#ff4d36',
  vermilion: '#e23b2b',
  vermilionDeep: '#a8291d',
  // 铜金 · 描边
  bronze: '#b08a55',
  bronzeStrong: '#d4af7a',
  bronzeSoft: 'rgba(176, 138, 85, 0.32)',
  // 素宣 · 文字
  ink: '#ece4d2',
  inkWarm: '#fff5e8',
};

/**
 * 构造 1024x1024 主图标 SVG（朱砂方印 + 烛字 + 铜金回纹框）。
 * 严格 1:1 viewBox，便于 sharp 直接 rasterize 而不失真。
 */
function buildMasterSvg() {
  // 回纹角饰（描金 L 形回纹，4 个角各一份）
  const cornerOrnament = (x, y, sx, sy) => `
    <g transform="translate(${x},${y}) scale(${sx},${sy})" fill="none" stroke="${PALETTE.bronze}" stroke-width="6" stroke-linecap="square">
      <path d="M0 18 L0 0 L18 0" />
      <path d="M6 30 L6 6 L30 6" stroke-width="3" opacity="0.6"/>
      <circle cx="0" cy="0" r="3.5" fill="${PALETTE.bronze}" stroke="none"/>
    </g>
  `;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <!-- 玄夜径向微光（中心略亮，模拟烛瞳余光） -->
    <radialGradient id="bgGrad" cx="50%" cy="42%" r="65%">
      <stop offset="0%" stop-color="#161924"/>
      <stop offset="60%" stop-color="${PALETTE.bg}"/>
      <stop offset="100%" stop-color="#07080b"/>
    </radialGradient>
    <!-- 朱砂方印径向高光 -->
    <radialGradient id="sealGrad" cx="30%" cy="20%" r="120%">
      <stop offset="0%" stop-color="${PALETTE.vermilionStrong}"/>
      <stop offset="55%" stop-color="${PALETTE.vermilion}"/>
      <stop offset="100%" stop-color="${PALETTE.vermilionDeep}"/>
    </radialGradient>
    <!-- 方印内层微纹理（叠在朱砂上） -->
    <pattern id="sealDots" x="0" y="0" width="14" height="14" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="0.9" fill="rgba(255, 220, 200, 0.06)"/>
    </pattern>
    <!-- 烛字高光 -->
    <linearGradient id="charGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fffaf0"/>
      <stop offset="100%" stop-color="${PALETTE.inkWarm}"/>
    </linearGradient>
    <!-- 烛光晕（朱砂辐射） -->
    <radialGradient id="candleGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${PALETTE.vermilionStrong}" stop-opacity="0.55"/>
      <stop offset="60%" stop-color="${PALETTE.vermilion}" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="${PALETTE.vermilion}" stop-opacity="0"/>
    </radialGradient>
    <!-- 软阴影 -->
    <filter id="sealShadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="10" stdDeviation="22" flood-color="${PALETTE.vermilion}" flood-opacity="0.55"/>
    </filter>
  </defs>

  <!-- 玄夜底 -->
  <rect width="1024" height="1024" fill="url(#bgGrad)"/>

  <!-- 烛光晕：方印周围一圈朱砂微光 -->
  <circle cx="512" cy="512" r="430" fill="url(#candleGlow)"/>

  <!-- 外铜金回纹框 -->
  <rect x="56" y="56" width="912" height="912" rx="28" ry="28"
        fill="none" stroke="${PALETTE.bronze}" stroke-width="4" opacity="0.85"/>
  <rect x="78" y="78" width="868" height="868" rx="22" ry="22"
        fill="none" stroke="${PALETTE.bronze}" stroke-width="1.5" opacity="0.45"/>

  <!-- 四角回纹 -->
  ${cornerOrnament(96, 96, 1, 1)}
  ${cornerOrnament(928, 96, -1, 1)}
  ${cornerOrnament(96, 928, 1, -1)}
  ${cornerOrnament(928, 928, -1, -1)}

  <!-- 中心朱砂方印（轻微旋转，呼应 .zh-brand-mark 的 rotate(-4deg)） -->
  <g transform="translate(512 512) rotate(-4)">
    <!-- 印章主体 -->
    <g filter="url(#sealShadow)">
      <rect x="-280" y="-280" width="560" height="560" rx="18" ry="18" fill="${PALETTE.vermilionDeep}"/>
      <rect x="-266" y="-266" width="532" height="532" rx="14" ry="14" fill="url(#sealGrad)"/>
      <rect x="-266" y="-266" width="532" height="532" rx="14" ry="14" fill="url(#sealDots)"/>
      <!-- 内描素宣细线（呼应回纹框） -->
      <rect x="-238" y="-238" width="476" height="476" rx="10" ry="10"
            fill="none" stroke="${PALETTE.inkWarm}" stroke-width="2.5" opacity="0.55"/>
    </g>

    <!-- 烛字（篆体；用 Noto Serif CJK / Songti 栈，rendering 时降级到 system serif） -->
    <text x="0" y="78"
          font-family="'Source Han Serif SC','Noto Serif CJK SC','Songti SC','STSong','SimSun',serif"
          font-size="430"
          font-weight="500"
          fill="url(#charGrad)"
          text-anchor="middle"
          stroke="${PALETTE.vermilionDeep}"
          stroke-width="3"
          paint-order="stroke fill"
          style="letter-spacing:0;">烛</text>

    <!-- 烛字左上角一道极淡素宣高光（呼应「印章亮面」） -->
    <rect x="-266" y="-266" width="532" height="120" rx="14" ry="14"
          fill="rgba(255, 220, 200, 0.08)"/>
  </g>

  <!-- 顶部铜金细线（古器口沿亮线） -->
  <line x1="120" y1="56" x2="904" y2="56" stroke="${PALETTE.bronzeStrong}" stroke-width="2" opacity="0.6"/>
</svg>
`;
}

/**
 * 把 PNG Buffer + 尺寸组装成 ICO（PNG-in-ICO 容器）。
 * 现代 Windows（Vista+）原生支持 PNG-encoded ICO entry。
 */
function composeIco(pngEntries) {
  // pngEntries: [{ size: number, png: Buffer }]
  const count = pngEntries.length;
  // ICONDIR header (6 bytes)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type=1 (ICO)
  header.writeUInt16LE(count, 4); // image count

  // 每个 entry 头部 (16 bytes) + PNG 数据
  const entrySize = 16;
  const headerTotal = 6 + entrySize * count;
  let offset = headerTotal;

  const entries = [];
  for (const { size, png } of pngEntries) {
    const e = Buffer.alloc(entrySize);
    e.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 = 256)
    e.writeUInt8(size >= 256 ? 0 : size, 1); // height (0 = 256)
    e.writeUInt8(0, 2); // color count
    e.writeUInt8(0, 3); // reserved
    e.writeUInt16LE(1, 4); // color planes
    e.writeUInt16LE(32, 6); // bits per pixel
    e.writeUInt32LE(png.length, 8); // image size
    e.writeUInt32LE(offset, 12); // offset
    entries.push(e);
    offset += png.length;
  }

  return Buffer.concat([header, ...entries, ...pngEntries.map((x) => x.png)]);
}

async function main() {
  // 1) 加载 sharp（pnpm 工作区已在 .pnpm 缓存）
  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch (e) {
    err(`无法加载 sharp: ${e?.message ?? e}`);
    err(`请先运行：pnpm install（让 sharp 进入 node_modules）`);
    process.exit(1);
  }

  const masterSvg = buildMasterSvg();

  // 2) 主 PNG：1024x1024
  const png1024 = await sharp(Buffer.from(masterSvg))
    .resize(1024, 1024, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const iconPngPath = join(iconsDir, 'icon.png');
  writeFileSync(iconPngPath, png1024);
  log(`wrote ${iconPngPath} (${png1024.length} bytes)`);

  // 3) 多尺寸 PNG-in-ICO：256 / 128 / 64 / 48 / 32 / 16
  const sizes = [256, 128, 64, 48, 32, 16];
  const entries = [];
  for (const size of sizes) {
    const png = await sharp(Buffer.from(masterSvg))
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    entries.push({ size, png });
  }
  const ico = composeIco(entries);
  const iconIcoPath = join(iconsDir, 'icon.ico');
  writeFileSync(iconIcoPath, ico);
  log(`wrote ${iconIcoPath} (${ico.length} bytes, sizes=${sizes.join(',')})`);

  // 4) 备份原 SVG 源（便于设计师后续调整 + 与 .zh-brand-mark 视觉对照）
  const svgPath = join(iconsDir, 'icon-source.svg');
  writeFileSync(svgPath, masterSvg, 'utf-8');
  log(`wrote ${svgPath} (source SVG)`);

  // 5) sanity check：所有产物存在
  const ok = existsSync(iconPngPath) && existsSync(iconIcoPath) && existsSync(svgPath);
  if (!ok) {
    err('one or more icon files were not written');
    process.exit(1);
  }
  log('done.');
}

main().catch((e) => {
  err(`unhandled error: ${e?.stack ?? e}`);
  process.exit(1);
});
