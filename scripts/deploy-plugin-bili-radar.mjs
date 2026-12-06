#!/usr/bin/env node

// 部署 bili-radar 插件到桌面端 dataDir（dev 默认 <repo>/.shanhai-dev）。
//
//   用法：
//     node scripts/deploy-plugin-bili-radar.mjs [--dataDir <path>] [--seed "mid,name,category,tier"...]
//   行为：
//     1) 构建 packages/plugins-bili-radar（tsc -b）
//     2) 拷贝 dist + plugin.json → <dataDir>/plugins/bili-radar/
//     3) 合并 <dataDir>/plugins/config.json：enabled 增补 bili-radar；
//        plugins['bili-radar'] 已有配置不覆盖（seedCreators 等用户配置保留），
//        --seed 参数追加种子博主
//   幂等：重复执行安全（拷贝覆盖 dist，配置合并去重）。

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const pluginPkgDir = join(repoRoot, 'packages', 'plugins-bili-radar');

// ─── 参数 ──────────────────────────────────────────────────────

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};
const seeds = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--seed' && args[i + 1]) seeds.push(args[i + 1]);
}
const dataDir = flag('dataDir') ?? join(repoRoot, '.shanhai-dev');

const log = (m) => console.log(`[deploy:bili-radar] ${m}`);
const die = (m) => {
  console.error(`[deploy:bili-radar] ERROR: ${m}`);
  process.exit(1);
};

// ─── 1) 构建 ───────────────────────────────────────────────────

log(`building @shanhai/plugins-bili-radar ...`);
try {
  execFileSync('pnpm', ['-F', '@shanhai/plugins-bili-radar', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
} catch (e) {
  die(`build failed: ${e?.message ?? e}`);
}
const distDir = join(pluginPkgDir, 'dist');
if (!existsSync(join(distDir, 'index.js'))) die('dist/index.js missing after build');

// ─── 2) 拷贝 ───────────────────────────────────────────────────

const pluginTarget = join(dataDir, 'plugins', 'bili-radar');
mkdirSync(pluginTarget, { recursive: true });
rmSync(pluginTarget, { recursive: true, force: true });
mkdirSync(pluginTarget, { recursive: true });
cpSync(distDir, join(pluginTarget, 'dist'), { recursive: true });
cpSync(join(pluginPkgDir, 'plugin.json'), join(pluginTarget, 'plugin.json'));
// 关键：部署目录必须带 type:module 的 package.json ——
//   dist 是 ESM（export default / import），部署目录在用户数据目录下，
//   上溯不到任何 type:module；Electron 33（Node 20.18，无 ESM 语法自动探测）
//   会把 .js 按 CJS 解析 → "Cannot use import statement outside a module"。
//   （Node ≥22 有语法探测兜底，所以纯 node 的 e2e 测不出来 —— 实测 2026-12-06）
const manifest = JSON.parse(readFileSync(join(pluginPkgDir, 'plugin.json'), 'utf-8'));
writeFileSync(
  join(pluginTarget, 'package.json'),
  `${JSON.stringify(
    { name: 'bili-radar-dist', version: manifest.version ?? '0.1.0', type: 'module', private: true },
    null,
    2,
  )}\n`,
  'utf-8',
);
log(`copied dist + plugin.json + package.json(type:module) -> ${pluginTarget}`);

// ─── 3) 配置合并 ───────────────────────────────────────────────

const configPath = join(dataDir, 'plugins', 'config.json');
let config = { enabled: [], plugins: {} };
if (existsSync(configPath)) {
  try {
    config = { enabled: [], plugins: {}, ...JSON.parse(readFileSync(configPath, 'utf-8')) };
  } catch (e) {
    die(`config.json is broken, fix it manually first: ${e?.message ?? e}`);
  }
}
config.enabled = [...new Set([...(config.enabled ?? []), 'bili-radar'])];
const biliCfg = config.plugins['bili-radar'] ?? {};
const seedList = Array.isArray(biliCfg.seedCreators) ? biliCfg.seedCreators : [];
for (const raw of seeds) {
  const [mid, name, category = 'history', tier = 'mid'] = raw.split(',');
  if (!/^\d{1,16}$/.test(mid ?? '') || !name) {
    die(`invalid seed "${raw}" (expected mid,name,category,tier)`);
  }
  if (!seedList.some((s) => s.mid === mid)) {
    seedList.push({ mid, name: name.trim(), category, tier });
    log(`seed creator added: ${name} (${mid}, ${category}/${tier})`);
  }
}
if (seedList.length > 0) biliCfg.seedCreators = seedList;
if (!('syncIntervalMinutes' in biliCfg)) biliCfg.syncIntervalMinutes = 30;
if (!('burstMultipleThreshold' in biliCfg)) biliCfg.burstMultipleThreshold = 3;
if (!('cookie' in biliCfg)) {
  // 提示占位：B站 -352 风控要求登录态；从已登录浏览器复制 Cookie（含 SESSDATA）粘贴进来
  biliCfg.cookie = '';
}
config.plugins['bili-radar'] = biliCfg;
writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
log(`config.json updated: enabled = [${config.enabled.join(', ')}]`);
log(`data dir: ${dataDir}`);
if (!biliCfg.cookie) {
  log('WARNING: cookie 未配置 —— 投稿列表（发现链路）会被B站 -352 风控拦截');
  log(
    '  配置方法：打开 config.json，把已登录浏览器复制的 Cookie（含 SESSDATA=...）填入 plugins["bili-radar"].cookie',
  );
}
log(
  'next: start desktop (dev: `pnpm --filter @shanhai/desktop dev`), then in a session: `bili_sync` once, then `bili_trending_scan`',
);
