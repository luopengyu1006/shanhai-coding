#!/usr/bin/env node
// SPEC §2.2 / §19 M1-19（C 计划）：pnpm dev 入口。
//
//   * 同时拉起 apps/renderer 的 vite dev server 与 Electron 主进程；
//     否则 rendererEntry=http://localhost:<port> 会 ERR_CONNECTION_REFUSED（v1.83 反馈）。
//   * 等 vite 实际 listen 后再 spawn electron，避免抢跑。
//   * 拿到 electron bin 仍走 createRequire('electron')（与原版一致）。
//   * 透传 SIGINT/SIGTERM 给两个子进程；任一先 exit 即联动 kill 另一个。
//
//   端口（v1.83+ 端口冲突支持）：
//     · 默认 5173（与 §2.2 一致）
//     · 可由 SHANHAI_RENDERER_PORT 环境变量覆盖（dev.mjs 与 vite.config.ts 同步读）
//     · 可由 SHANHAI_RENDERER_URL 整体覆盖（最高优先级；含 scheme + host + port）

import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const repoRoot = resolve(desktopDir, '..', '..');

const procs = [];

function killAll(sig) {
  for (const p of procs) {
    if (!p.killed && p.exitCode == null) {
      try {
        p.kill(sig);
      } catch {
        /* ignore */
      }
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    killAll(sig);
    // 让子进程收信号后走自己的 exit handler；这里给 1.5s 宽限
    setTimeout(() => process.exit(130), 1500);
  });
}

// ── 0. 端口解析 ───────────────────────────────────────────────
//   SHANHAI_RENDERER_URL（最高优，含 scheme） → SHANHAI_RENDERER_PORT（覆盖 5173）→ 默认 5173
const DEFAULT_PORT = 5173;
const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;
const explicitUrl = process.env['SHANHAI_RENDERER_URL'];
const explicitPort = Number.parseInt(process.env['SHANHAI_RENDERER_PORT'] ?? '', 10);
const portOverride =
  Number.isFinite(explicitPort) && explicitPort > 0 ? explicitPort : null;
const RENDERER_URL = explicitUrl ?? (portOverride ? `http://127.0.0.1:${portOverride}` : DEFAULT_URL);
const RENDERER_PORT = portOverride ?? DEFAULT_PORT;

if (explicitPort != null || explicitUrl != null || process.env['SHANHAI_DEV_VERBOSE'] === '1') {
  console.log(`[shanhai] dev: renderer port = ${RENDERER_PORT} (url = ${RENDERER_URL})`);
}

// ── 0.5 同步 preload.js 的 IPC_WHITELIST ──────────────────────
//   preload.js 在 sandbox 下不能 require ESM dist，IPC_WHITELIST 硬编码
//   在 .cjs 里（见 §P2-D）。每次给 @shanhai/contracts 加 channel 必须把
//   新通道写进 preload.js，否则 renderer 调新 channel 时 preload 的
//   assertWhitelisted 会抛 "forbidden channel"。
//
//   同步策略（v1.87+）：在 dev.mjs 启动时 spawnSync 调 sync 脚本（独立子进程）。
//   不能用 dynamic import：sync 脚本顶层 process.exit(0) 会杀掉宿主进程。
async function syncPreloadWhitelist() {
  const r = spawnSync(
    process.execPath,
    [resolve(here, 'sync-preload-whitelist.mjs')],
    { cwd: desktopDir, stdio: 'inherit' },
  );
  if (r.status !== 0) {
    console.warn(
      `[shanhai] dev: preload.js whitelist 同步失败（exit ${r.status}）` +
        '—— 若新增 IPC channel 后看到 "forbidden channel"，请手动跑 ' +
        '`pnpm --filter @shanhai/desktop exec node scripts/sync-preload-whitelist.mjs`',
    );
  }
}
await syncPreloadWhitelist();

// ── 1. vite dev server（apps/renderer） ──────────────────────────────
//   pnpm 11 isolated linker 下 pnpm 二进制在 PATH 里不一定可直接 spawn，
//   所以走 shell:true 让平台 shell 解析 pnpm.cmd / pnpm。
const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const vite = spawn(pnpmBin, ['--filter', 'renderer', 'dev'], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    FORCE_COLOR: '1',
    // 把端口透传给 vite 子进程（vite.config.ts 会读这个变量）
    ...(portOverride != null ? { SHANHAI_RENDERER_PORT: String(portOverride) } : {}),
  },
  shell: process.platform === 'win32',
});
procs.push(vite);

vite.on('exit', (code, signal) => {
  // vite 挂了 → electron 也没意义，一起收摊
  console.error(`[shanhai] dev: vite exited (code=${code}, signal=${signal})`);
  killAll('SIGTERM');
  process.exit(code ?? 1);
});

// ── 2. 等 vite 真的 listen ──────────────────────────────────────
const WAIT_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 250;

async function waitForUrl(url, timeoutMs) {
  const t0 = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (vite.exitCode != null) {
      throw new Error(`vite exited before listening on ${url}`);
    }
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`timeout (${timeoutMs}ms) waiting for ${url}`);
    }
    try {
      // 用 GET / 而不是只连 socket —— vite 启动后 GET 会返回 index.html
      const r = await fetch(url, { method: 'GET' });
      // vite dev server 默认 200/304 都算 ready；只要拿到响应即可
      if (r || r.status >= 0) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

try {
  console.log(`[shanhai] dev: waiting for renderer at ${RENDERER_URL} …`);
  await waitForUrl(RENDERER_URL, WAIT_TIMEOUT_MS);
  console.log('[shanhai] dev: renderer ready, launching electron');
} catch (e) {
  console.error(`[shanhai] dev: ${e.message}`);
  killAll('SIGTERM');
  process.exit(1);
}

// ── 3. electron 主进程 ──────────────────────────────────────────────
const requireFromHere = createRequire(import.meta.url);
const electronBin = requireFromHere('electron');

if (typeof electronBin !== 'string' || electronBin.length === 0) {
  console.error(
    '[shanhai] dev: failed to resolve electron binary path. ' +
      'Run `pnpm install` and confirm `electron` is in packages/desktop/devDependencies.',
  );
  killAll('SIGTERM');
  process.exit(1);
}

const electron = spawn(electronBin, ['.'], {
  cwd: desktopDir,
  stdio: 'inherit',
  // 透传端口给 electron 子进程（rendererEntry 也会读 SHANHAI_RENDERER_URL；优先级与 dev.mjs 一致）
  env: process.env,
});
procs.push(electron);

electron.on('exit', (code, signal) => {
  if (signal) {
    console.error(`[shanhai] dev: electron terminated by signal ${signal}`);
  }
  killAll('SIGTERM');
  process.exit(code ?? 0);
});