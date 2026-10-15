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
  process.exit(0);
}

console.log(
  `[shanhai:sync-preload-whitelist] 缺失 ${missing.length} 个通道:`,
  missing,
);
const newBody = await injectChannels(preloadPath, missing);
await writeFile(preloadPath, newBody, 'utf8');
console.log(
  `[shanhai:sync-preload-whitelist] 已写入 ${missing.length} 个通道到 preload.js`,
);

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
  // 在 'shanhai.session.export' 那行之后插入缺省项（保持分组靠拢 session 历史 / 新增）
  const marker = "'shanhai.session.export',";
  const idx = src.indexOf(marker);
  if (idx < 0) throw new Error("'shanhai.session.export' not found in preload.js");
  const lineEnd = src.indexOf('\n', idx);
  // 检查上一行是否有 '// §' 注释样式：保留我们之前留下的 P2-C / P2-D 注释
  const prevLineStart = src.lastIndexOf('\n', idx) + 1;
  const prevLine = src.slice(prevLineStart, lineEnd);
  const insertionLines = channels
    .map((c) => {
      if (c === 'shanhai.session.history.load')
        return "  // §P2-C — 重启恢复 / 切到历史 session 时的按需加载：从 EventStore 全量拉 events\n  'shanhai.session.history.load',";
      if (c === 'shanhai.session.delete')
        return "  // §P2-D — 单条 / 批量删除会话（点 sidebar 删除按钮触发）\n  'shanhai.session.delete',";
      return `  '${c}',`;
    })
    .join('\n');
  const sep = prevLine.trim().startsWith('//') ? '\n' : '\n  // §P2-AUTO — 自动同步补齐：以下通道在 contracts IPC_WHITELIST 已声明，但 preload 旧版漏注册\n';
  return (
    src.slice(0, lineEnd) +
    '\n' +
    (prevLine.trim().startsWith('//') ? '' : sep) +
    insertionLines +
    src.slice(lineEnd)
  );
}
