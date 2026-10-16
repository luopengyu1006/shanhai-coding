#!/usr/bin/env node
// §P2-D 修补：自动从 @shanhai/contracts 同步 preload.js 的 IPC_WHITELIST 内联数组。
//
// 背景：preload.js 在 sandbox 下不能 require ESM dist（packages/desktop/dist/...），
//   历史原因把 IPC_WHITELIST 内联成了硬编码数组。这导致我们给 contracts 加
//   新 channel（如 shanhai.session.history.load / shanhai.session.delete）后，
//   preload.js 数组没跟上 → 运行时抛 "forbidden channel"。
//
// 用法：
//   pnpm --filter @shanhai/desktop build  ← build 完跑 sync-preload-whitelist
//   或直接 `node scripts/sync-preload-whitelist.mjs` 手动同步
//
// 行为：
//   - 解析 preload.js 中 `const IPC_WHITELIST = Object.freeze([...])` 字面量
//   - 与 contracts 的 IPC_WHITELIST 比对
//   - 不一致时把数组里缺的 channel 全部加上（保留文件里现有的顺序与注释）

import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const preloadPath = resolve(repoRoot, 'packages/desktop/preload.js');
const contractsTs = resolve(repoRoot, 'packages/contracts/src/types/ipc.ts');

const expected = await loadContractsWhitelist(contractsTs);
const current = await parseInlineWhitelist(preloadPath);
const missing = expected.filter((c) => !current.includes(c));
if (missing.length === 0) {
  console.log(
    `[shanhai:sync-preload-whitelist] preload.js 与 contracts IPC_WHITELIST 同步（${expected.length} 个通道）`,
  );
} else {
  console.log(
    `[shanhai:sync-preload-whitelist] 缺失 ${missing.length} 个通道:`,
    missing,
  );
  const newBody = await injectChannels(preloadPath, missing);
  await writeFile(preloadPath, newBody, 'utf8');
  console.log(
    `[shanhai:sync-preload-whitelist] 已写入 ${missing.length} 个通道到 preload.js`,
  );
}

// §dev.mjs 调用方约定：本脚本顶层不调 process.exit —— 无论直接 `node` 跑
//   还是被 spawnSync 包成子进程跑，顶层 await resolve 完都以隐式 exit 0 收尾。
//   这样 dev.mjs 用 spawnSync 调本脚本时，脚本退出不会影响宿主进程。

// ─── helpers ─────────────────────────────────────────────────────

async function loadContractsWhitelist(tsPath) {
  const src = await readFile(tsPath, 'utf8');
  // 找 `export const IPC_WHITELIST: readonly IpcChannel[] = [ ... ];`
  const start = src.indexOf('export const IPC_WHITELIST');
  if (start < 0) throw new Error('IPC_WHITELIST not found in contracts/ipc.ts');
  const lb = src.indexOf('[', start);
  const rb = src.indexOf('];', lb);
  if (lb < 0 || rb < 0) throw new Error('IPC_WHITELIST body not bracketed');
  const body = src.slice(lb + 1, rb);
  const out = [];
  for (const m of body.matchAll(/'([^']+)'/g)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

async function parseInlineWhitelist(path) {
  const src = await readFile(path, 'utf8');
  const start = src.indexOf('const IPC_WHITELIST = Object.freeze([');
  if (start < 0) throw new Error('IPC_WHITELIST literal not found in preload.js');
  const lb = src.indexOf('[', start);
  const rb = src.indexOf('])', lb);
  const body = src.slice(lb + 1, rb);
  const out = [];
  for (const m of body.matchAll(/'([^']+)'/g)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

async function injectChannels(path, channels) {
  const src = await readFile(path, 'utf8');

  // §C-rightpane-sync：按通道名前缀（session.* / usage.* / ...）分组插入到对应区域。
  //   - 缺省找位置：优先挨着同前缀的最后一条通道（同组聚合）
  //   - 找不到同前缀 → 落入 §P2-AUTO 临时区（session.export 之后）
  const lines = src.split('\n');
  function findInsertionAfterLine(predicate) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (predicate(lines[i])) return i;
    }
    return -1;
  }
  function findLastChannelWithPrefix(prefix) {
    let lastIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i] ?? '';
      const m = ln.match(/^\s*'(shanhai\.[^']+)'/);
      if (m && m[1] && m[1].startsWith(prefix)) lastIdx = i;
    }
    return lastIdx;
  }
  function findP2AutoAnchor() {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if ((lines[i] ?? '').includes("'shanhai.session.export',")) return i;
    }
    return -1;
  }
  // 按前缀分组
  const groups = new Map();
  for (const c of channels) {
    const dot = c.indexOf('.');
    const prefix = dot >= 0 ? c.slice(0, c.indexOf('.', dot + 1) + 1) : c;
    // 标准化 prefix 到第二段点：'shanhai.usage.sessionAggregate' -> 'shanhai.usage.'
    const normalized = c.split('.').slice(0, 2).join('.') + '.';
    if (!groups.has(normalized)) groups.set(normalized, []);
    groups.get(normalized).push(c);
    // 不使用 prefix 变量，避免 lint warning
    void prefix;
  }
  // 按组插入（一次编辑一份 src 字符串：每组按"反序"插入避免行号位移问题）
  let out = lines.join('\n');
  // 反向遍历：从文件后面往前插入，行号不影响前面
  for (const [normalized, list] of [...groups.entries()].reverse()) {
    const sorted = [...list].sort();
    const sameGroupIdx = findLastChannelWithPrefix(normalized);
    const anchorLineIdx = sameGroupIdx >= 0 ? sameGroupIdx : findP2AutoAnchor();
    if (anchorLineIdx < 0) {
      throw new Error('no anchor for group ' + normalized);
    }
    const anchorLine = lines[anchorLineIdx] ?? '';
    const inserted = sorted
      .map((c) => (c.startsWith('shanhai.usage.') && !c.includes('sessionAggregate') && !c.includes('sessionCacheHit')
        ? `  '${c}',`
        : `  '${c}',`))
      .join('\n');
    // 在 anchor 行后插入（newline + inserted + newline）
    const replacement = `${anchorLine}\n${inserted}\n`;
    const idx = out.indexOf(anchorLine);
    out = out.slice(0, idx) + replacement + out.slice(idx + anchorLine.length);
    // 同步更新 lines（下一轮 reverse 插入用到 lines 找 anchor）
    lines.splice(anchorLineIdx + 1, 0, ...sorted.map((c) => `  '${c}',`));
  }
  return out;
}
