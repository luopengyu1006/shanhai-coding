#!/usr/bin/env node
// 生成山海烛龙 · shanhai-coding 程序图标
//
// 形制参考 shanhai-bestiary（山海簿）的「兽」字印章：
//   朱砂印面 + 印泥侧壁 + 象牙衬线大字，整体逆时针 4°。
// 本项目取「烛」字 —— 灯塔照路，正是烛龙。
//
// 关键设计（v9，为「任务栏 / 托盘小图标清晰」而重做）
// ------------------------------------------------------
// v8 的图标是一张「大图缩小」：外层还有双层铜金回纹框、四角角饰、
// 印面微纹理、内描素宣细线。这些装饰件在 24px 的任务栏格子里
// 全部糊成一团灰边，字反而被挤小 —— 这是小图标不清晰的直接原因。
//
// v9 学 shanhai-bestiary 的做法：
//   1. 只保留「印面 + 字」两层，去掉所有小尺寸必糊的装饰；
//   2. 印面几乎占满画布（SEAL_FILL 0.995），字按每档尺寸**填满印面**；
//   3. 每个输出尺寸一档（16…512 完整梯），各自独立的
//      留白比例 / 笔画加粗量 / 字重 —— 大图粗、小图细，小图不糊；
//   4. 字形是固化下来的轮廓（<path>），不依赖任何系统字体。
//
// 管线：SVG 源 → sharp 光栅化 → PNG-in-ICO 组装
// 用法：node packages/desktop/scripts/build-icon.mjs

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const iconsDir = join(desktopDir, 'resources', 'icons');
const buildDir = join(desktopDir, 'build');
const glyphPathsPath = join(iconsDir, 'glyph-paths.json');

mkdirSync(iconsDir, { recursive: true });
mkdirSync(buildDir, { recursive: true });

const log = (m) => process.stdout.write(`[shanhai:build-icon] ${m}\n`);
const err = (m) => process.stderr.write(`[shanhai:build-icon] ERROR: ${m}\n`);

// ─── 调色板（与 apps/renderer/src/styles/tokens.css 镜像） ───────────────────
const PALETTE = {
  // 烛瞳 · 朱砂
  vermilionStrong: '#ff4d36',
  vermilion: '#e23b2b',
  vermilionDeep: '#a8291d',
  // 铜金 · 侧壁高光
  bronze: '#b08a55',
  bronzeStrong: '#d4af7a',
  // 素宣 · 文字
  ink: '#ece4d2',
  inkWarm: '#fff5e8',
};

const CANVAS = 1024;
const TILT = -4;
/** 印面占画布的比例（留出旋转 4° 的外接盒余量 + 侧壁）。 */
const SEAL_FILL = 0.995;
/** 印泥侧壁厚度（SVG 用户单位）。 */
const WALL_WIDTH = 14;
/** 印面圆角比例。 */
const RADIUS_RATIO = 0.074;

/** 旋转 4° 后的外接盒放大系数：内容必须整体缩进这个框里才不会切边。 */
const TILT_BBOX =
  Math.abs(Math.cos((TILT * Math.PI) / 180)) + Math.abs(Math.sin((TILT * Math.PI) / 180));

/**
 * 每个输出尺寸一档。
 *
 * marginRatio    字距印面内壁的留白（占印面边长）。小尺寸留白给得多一点，
 *                因为小图上「贴着边」会显得挤、且描边容易顶出印面。
 * thickenRatio   同色加粗描边宽（占「字可用区」边长）。
 *                小尺寸要**相对更粗** —— 绝对像素本来就少，靠加粗才立得住；
 *                大尺寸相对更细，否则笔画间的缝会被填死。
 * weight         字重（真实可变字体实例化，不是描边模拟）。
 */
const VARIANTS = [
  { size: 16, marginRatio: 0.22, thickenRatio: 0.03, weight: 500 },
  { size: 20, marginRatio: 0.2, thickenRatio: 0.03, weight: 500 },
  { size: 24, marginRatio: 0.17, thickenRatio: 0.028, weight: 500 },
  { size: 28, marginRatio: 0.15, thickenRatio: 0.026, weight: 500 },
  { size: 32, marginRatio: 0.13, thickenRatio: 0.024, weight: 600 },
  { size: 40, marginRatio: 0.11, thickenRatio: 0.022, weight: 600 },
  { size: 48, marginRatio: 0.1, thickenRatio: 0.02, weight: 600 },
  { size: 56, marginRatio: 0.09, thickenRatio: 0.018, weight: 600 },
  { size: 64, marginRatio: 0.08, thickenRatio: 0.016, weight: 600 },
  { size: 128, marginRatio: 0.07, thickenRatio: 0.012, weight: 700 },
  { size: 256, marginRatio: 0.06, thickenRatio: 0.008, weight: 700 },
  { size: 512, marginRatio: 0.06, thickenRatio: 0.004, weight: 700 },
];

/**
 * 读入固化好的字形轮廓。
 * 缺文件就明确报错 —— 绝不能静默回退成 <text>，那正是 v7 的病根。
 */
function loadGlyphPaths() {
  if (!existsSync(glyphPathsPath)) {
    err(`找不到固化字形文件：${glyphPathsPath}`);
    err('请先运行：python packages/desktop/scripts/extract-glyph-paths.py');
    process.exit(1);
  }
  const raw = JSON.parse(readFileSync(glyphPathsPath, 'utf-8'));
  const out = new Map();
  for (const [weight, data] of Object.entries(raw)) {
    out.set(Number(weight), data);
  }
  return out;
}

/** 取指定字重的固化轮廓。缺这一档就明确报错，不静默回退。 */
function glyphOf(glyphPaths, weight) {
  const data = glyphPaths.get(weight);
  if (!data) {
    err(`固化字形里没有 wght=${weight} 这一档（现有：${[...glyphPaths.keys()].join(',')}）`);
    err('请重新运行：python packages/desktop/scripts/extract-glyph-paths.py');
    process.exit(1);
  }
  if (!Array.isArray(data.bbox) || data.bbox.length !== 4) {
    err(`固化字形 wght=${weight} 缺少 bbox`);
    process.exit(1);
  }
  return data;
}

/** 印面边长（扣掉侧壁）。 */
function plateSize() {
  const outer = (CANVAS * SEAL_FILL) / TILT_BBOX;
  return Math.round(outer - 2 * WALL_WIDTH);
}

/**
 * 计算某一档的字形摆放。
 *
 * 字形轮廓是在 extract-glyph-paths.py 里按 font-size 720 烘焙到画布坐标的，
 * 这里只需要一个缩放系数 k 让「字 + 描边」正好填进可用区：
 *
 *   ink宽 = bbox宽 × k + 描边宽 W   （描边每边扩 W/2）
 *   要求 ink宽 ≤ A 且 ink高 ≤ A  →  k = (A - W) / max(bbox宽, bbox高)
 *
 * 描边宽写在 path 上时会被 scale(k) 二次缩放，所以属性值要除以 k，
 * 最终落地的描边宽才是我们想要的 W（SVG 用户单位）。
 */
function layoutGlyph(glyph, variant, plate) {
  const margin = Math.round(plate * variant.marginRatio);
  const avail = plate - 2 * margin;
  const stroke = Math.round(avail * variant.thickenRatio);
  const [x0, y0, x1, y1] = glyph.bbox;
  const bw = x1 - x0;
  const bh = y1 - y0;
  const k = (avail - stroke) / Math.max(bw, bh);
  // 把字的墨迹中心平移到原点（组中心 = 印面中心）
  const tx = -k * ((x0 + x1) / 2);
  const ty = -k * ((y0 + y1) / 2);
  return { margin, avail, stroke, k, tx, ty, bw, bh, glyph };
}

/**
 * 构造图标 SVG（印面 + 字）。
 *
 * variant: { glyph, margin, avail, stroke, k, tx, ty, weight }
 * raster:  SVG 根节点的光栅化边长（viewBox 恒为 1024）
 */
function buildSvg(variant, raster) {
  const plate = plateSize();
  const radius = Math.round(plate * RADIUS_RATIO);
  const outer = plate + 2 * WALL_WIDTH;
  const { glyph, stroke, k, tx, ty } = variant;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CANVAS} ${CANVAS}" width="${raster}" height="${raster}">
  <defs>
    <!-- 朱砂印面：径向高光在左上角，模仿印泥受光 -->
    <radialGradient id="sealGrad" cx="30%" cy="20%" r="120%">
      <stop offset="0%" stop-color="${PALETTE.vermilionStrong}"/>
      <stop offset="55%" stop-color="${PALETTE.vermilion}"/>
      <stop offset="100%" stop-color="${PALETTE.vermilionDeep}"/>
    </radialGradient>
    <!-- 字色：素宣白 -->
    <linearGradient id="charGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fffaf0"/>
      <stop offset="100%" stop-color="${PALETTE.inkWarm}"/>
    </linearGradient>
    <!-- 印面左上角的亮面：向下渐隐，避免硬边 -->
    <linearGradient id="faceLight" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffd8c8" stop-opacity="0.22"/>
      <stop offset="60%" stop-color="#ffd8c8" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#ffd8c8" stop-opacity="0"/>
    </linearGradient>
  </defs>

  <g transform="translate(${CANVAS / 2} ${CANVAS / 2}) rotate(${TILT})">
    <!-- 印泥侧壁：暗红一圈，印面才有厚度 -->
    <rect x="${-outer / 2}" y="${-outer / 2 + WALL_WIDTH * 0.6}" width="${outer}" height="${outer}"
          rx="${radius + WALL_WIDTH}" ry="${radius + WALL_WIDTH}" fill="${PALETTE.vermilionDeep}"/>

    <!-- 印面 -->
    <rect x="${-plate / 2}" y="${-plate / 2}" width="${plate}" height="${plate}"
          rx="${radius}" ry="${radius}" fill="url(#sealGrad)"/>
    <rect x="${-plate / 2}" y="${-plate / 2}" width="${plate}" height="${Math.round(plate * 0.2)}"
          rx="${radius}" ry="${radius}" fill="url(#faceLight)"/>

    <!-- 「烛」字：固化轮廓 + 同色描边把笔画胀粗 -->
    <g transform="translate(${tx.toFixed(3)},${ty.toFixed(3)}) scale(${k.toFixed(6)})">
      <!-- 底层朱砂描边：胖字外侧留一圈暗红，字和红底分得开 -->
      <path d="${glyph.path}"
            fill="url(#charGrad)"
            stroke="${PALETTE.vermilionDeep}"
            stroke-width="${((stroke + 8) / k).toFixed(3)}"
            stroke-linejoin="round"
            paint-order="stroke fill"/>
      <!-- 顶层同色描边：笔画胀粗，接缝不可见 -->
      <path d="${glyph.path}"
            fill="url(#charGrad)"
            stroke="url(#charGrad)"
            stroke-width="${(stroke / k).toFixed(3)}"
            stroke-linejoin="round"
            paint-order="stroke fill"/>
    </g>
  </g>
</svg>
`;
}

/**
 * 把 PNG Buffer + 尺寸组装成 ICO（PNG-in-ICO 容器）。
 * 现代 Windows（Vista+）原生支持 PNG-encoded ICO entry。
 */
function composeIco(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type=1 (ICO)
  header.writeUInt16LE(count, 4); // image count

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
  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch (e) {
    err(`无法加载 sharp: ${e?.message ?? e}`);
    err('请先运行：pnpm install（让 sharp 进入 node_modules）');
    process.exit(1);
  }

  const glyphPaths = loadGlyphPaths();
  const plate = plateSize();

  // ─── 每一档独立排版 + 光栅化 ─────────────────────────────────────────────
  // 先在 4 倍分辨率上渲染矢量，再降采样到目标尺寸：
  // 直接从 1024 缩到 16px 会丢细节，4× 超采样后小档明显更锐。
  const rendered = [];
  for (const variant of VARIANTS) {
    const glyph = glyphOf(glyphPaths, variant.weight);
    const layout = layoutGlyph(glyph, variant, plate);
    const svg = buildSvg(layout, variant.size * 4);
    const png = await sharp(Buffer.from(svg))
      .resize(variant.size, variant.size, { fit: 'fill', kernel: 'lanczos3' })
      .png({ compressionLevel: 9 })
      .toBuffer();
    rendered.push({ size: variant.size, png, variant, layout });
    log(
      `  ${String(variant.size).padStart(3)}px  字重 ${variant.weight}  ` +
        `描边 ${String(layout.stroke).padStart(3)}  留白 ${layout.margin}  ` +
        `缩放 ${layout.k.toFixed(3)}`,
    );
  }

  // ─── 落盘 PNG（运行时按尺寸取用） ────────────────────────────────────────
  for (const r of rendered) {
    writeFileSync(join(iconsDir, `icon-${r.size}.png`), r.png);
    writeFileSync(join(buildDir, `icon-${r.size}.png`), r.png);
  }

  // ─── 主 PNG：1024（走 512 档的参数，大字重细描边） ───────────────────────
  const master = rendered.find((r) => r.size === 512) ?? rendered[rendered.length - 1];
  const masterSvg = buildSvg(master.layout, CANVAS);
  const png1024 = await sharp(Buffer.from(masterSvg))
    .resize(CANVAS, CANVAS, { fit: 'fill', kernel: 'lanczos3' })
    .png({ compressionLevel: 9 })
    .toBuffer();
  writeFileSync(join(iconsDir, 'icon.png'), png1024);
  writeFileSync(join(buildDir, 'icon.png'), png1024);
  log(`wrote icons/icon.png (${CANVAS}x${CANVAS}, ${png1024.length} bytes)`);

  // ─── ICO：16…256 全档（ICO 宽高字段只有 1 字节，512 塞不进去） ──────────
  const icoEntries = rendered.filter((r) => r.size <= 256);
  const ico = composeIco(icoEntries);
  writeFileSync(join(iconsDir, 'icon.ico'), ico);
  writeFileSync(join(buildDir, 'icon.ico'), ico);
  log(
    `wrote icons/icon.ico (${ico.length} bytes, sizes=${icoEntries.map((e) => e.size).join(',')})`,
  );

  // ─── 源 SVG（便于设计师后续调整 + 与 .zh-brand-mark 视觉对照） ────────────
  const svgPath = join(iconsDir, 'icon-source.svg');
  writeFileSync(svgPath, masterSvg, 'utf-8');
  log(`wrote icons/icon-source.svg (source SVG)`);

  const ok = existsSync(join(iconsDir, 'icon.png')) && existsSync(join(iconsDir, 'icon.ico'));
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
