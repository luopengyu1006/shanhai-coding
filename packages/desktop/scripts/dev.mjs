#!/usr/bin/env node
// SPEC §2.2 / §19 M1-19（C 计划）：pnpm dev 入口。
//
//   * 调 `pnpm exec electron .` 等价于自己定位 electron bin；
//   * 通过 `import('electron')` 的 default 导出（由 electron 包提供）拿到本机 electron bin 路径。
//   * 透传 SIGINT/SIGTERM 给 electron 子进程；electron 退出码即 dev 进程退出码。
//   * 不内置 HMR / 渲染端 vite-dev-server 装配 —— 这两条属于 §19 M6-01 electron-builder 与
//     §19 M5-23/M1-27 的 renderer Vite 骨架后续卡，§0.1 硬规则 9：不在本卡新增 SPEC 外工作。

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');

// 拿到 @shanhai/desktop 的 node_modules/.bin/electron（或跨平台原生路径）。
// pnpm 在 isolated nodeLinker 下把 electron 装到 packages/desktop/node_modules/electron/dist/...，
// `electron` 包自身默认导出（`module.exports = path`）即 binary 路径。
const requireFromHere = createRequire(import.meta.url);
const electronBin = requireFromHere('electron');

if (typeof electronBin !== 'string' || electronBin.length === 0) {
  console.error(
    '[shanhai] dev: failed to resolve electron binary path. ' +
      'Run `pnpm install` and confirm `electron` is in packages/desktop/devDependencies.',
  );
  process.exit(1);
}

const child = spawn(electronBin, ['.'], {
  cwd: desktopDir,
  stdio: 'inherit',
  env: process.env,
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}

child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`[shanhai] dev: electron terminated by signal ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 0);
});
