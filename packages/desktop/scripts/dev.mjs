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

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const repoRoot = resolve(desktopDir, '..', '..');

const procs = [];

function killAll(sig) {
  for (const p of procs) {
    if (!p.killed && p.exitCode == null) {
      if (process.platform === 'win32' && p.pid) {
        // Windows 上 shell:true 起的 cmd.exe 杀掉后，真正的 vite node 进程
        // 会变成孤儿继续占着 5173 —— 用 taskkill /T 连带杀整个进程树。
        runSafe(() =>
          execFileSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 5000,
          }),
        );
        continue;
      }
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

// ── 还原 better-sqlite3 的 Node ABI ────────────────────────────
//   Electron 启动时把共享 .pnpm 的 better_sqlite3.node 覆盖成 Electron ABI
//   （见 electron-main.cjs 的 swap hook），正常退出时由 Electron 自己的
//   exit hook 还原。但 dev.mjs 用 taskkill /T /F 强杀进程树 → Electron 的
//   exit hook 不会跑 → 共享 .node 停在 Electron ABI，Node 侧
//   require('better-sqlite3') 直接 NODE_MODULE_VERSION 130 vs 127 报错，
//   storage/desktop 单测全挂。
//
//   两处兜底（都幂等）：
//     · 启动前 —— 回收"上次被强杀"遗留的 Electron ABI 状态；
//     · 退出时 —— 正常 Ctrl+C 收尾后立刻还原，Node 侧测试随时可用。
function restoreNodeAbi() {
  runSafe(() =>
    spawnSync(process.execPath, [resolve(here, 'rebuild-electron.cjs'), 'restore-node-abi'], {
      cwd: desktopDir,
      stdio: 'ignore',
      timeout: 20_000,
    }),
  );
}

// 无论怎么退出（含未捕获异常 / Ctrl+C 强杀父 shell），都收掉子进程树并还原 ABI。
// 顺序要紧：先杀（Electron 退出后才不会被占用），再还原 .node。
process.on('exit', () => {
  killAll('SIGTERM');
  restoreNodeAbi();
});

// ── 0. 端口解析 ───────────────────────────────────────────────
//   SHANHAI_RENDERER_URL（最高优，含 scheme） → SHANHAI_RENDERER_PORT（覆盖 5173）→ 默认 5173
const DEFAULT_PORT = 5173;
const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;
const explicitUrl = process.env['SHANHAI_RENDERER_URL'];
const explicitPort = Number.parseInt(process.env['SHANHAI_RENDERER_PORT'] ?? '', 10);
const portOverride = Number.isFinite(explicitPort) && explicitPort > 0 ? explicitPort : null;
const RENDERER_URL =
  explicitUrl ?? (portOverride ? `http://127.0.0.1:${portOverride}` : DEFAULT_URL);
// 实际要监听的端口：URL 里带端口时以 URL 为准，否则用 portOverride / 默认值
const urlPort = (() => {
  try {
    const u = new URL(RENDERER_URL);
    const p = Number.parseInt(u.port ?? '', 10);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
})();
const _RENDERER_PORT = urlPort ?? portOverride ?? DEFAULT_PORT;

// ── 0.5 同步 preload.js 的 IPC_WHITELIST ──────────────────────
//   preload.js 在 sandbox 下不能 require ESM dist，IPC_WHITELIST 硬编码
//   在 .cjs 里（见 §P2-D）。每次给 @shanhai/contracts 加 channel 必须把
//   新通道写进 preload.js，否则 renderer 调新 channel 时 preload 的
//   assertWhitelisted 会抛 "forbidden channel"。
//
//   同步策略（v1.87+）：在 dev.mjs 启动时 spawnSync 调 sync 脚本（独立子进程）。
//   不能用 dynamic import：sync 脚本顶层 process.exit(0) 会杀掉宿主进程。
async function syncPreloadWhitelist() {
  const r = spawnSync(process.execPath, [resolve(here, 'sync-preload-whitelist.mjs')], {
    cwd: desktopDir,
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    console.warn(
      `[shanhai] dev: preload.js whitelist 同步失败（exit ${r.status}）` +
        '—— 若新增 IPC channel 后看到 "forbidden channel"，请手动跑 ' +
        '`pnpm --filter @shanhai/desktop exec node scripts/sync-preload-whitelist.mjs`',
    );
  }
}
await syncPreloadWhitelist();

// ── 0.55 编译 packages（增量）────────────────────────────────
//   背景（2026-11-23 事故）：Electron 主进程走 `import('./dist/index.js')`
//   （见 electron-main.cjs 头注释），跑的是**编译产物**；renderer 走 vite
//   dev server，改源码即生效。但 packages/* 原本**没有任何编译步骤**——
//   dev.mjs 只拉 vite + electron，packages 的 dist 停留在上次手动 build
//   的快照。结果：改了 packages 的源码（如 tool-registry.ts），
//   `npm run dev` 起来后跑的还是旧 dist，修复完全不生效，且现象极具迷惑性
//   （单测全绿、直连 dist 也验证通过，唯独 dev 链路看不见改动）。
//
//   对策：dev 启动前先 `tsc -b` 增量编译。
//     · desktop/tsconfig.json 的 references 覆盖 contracts / kernel /
//       plugins / tools-builtin / cli 等全部依赖包 → 一次 tsc -b 全链重建；
//     · browser-agent 不在 desktop 的 references 里（边界纪律），单独构建
//       （Browser Host 是独立 MCP stdio 子进程，跑的是它的 dist/mcp/main.js）。
//   tsc -b 是增量的（靠 .tsbuildinfo），无改动时几乎瞬时完成。
function buildPackages() {
  const tsc = join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
  );
  if (!existsSync(tsc)) {
    console.warn('[shanhai] dev: 未找到 tsc —— 跳过 packages 编译（请先 pnpm install）');
    return;
  }
  const targets = [
    { cwd: join(repoRoot, 'packages', 'desktop'), label: 'desktop(+deps)' },
    { cwd: join(repoRoot, 'packages', 'browser-agent'), label: 'browser-agent' },
  ];
  for (const t of targets) {
    const r = spawnSync(tsc, ['-b'], {
      cwd: t.cwd,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (r.status !== 0) {
      console.error(
        `[shanhai] dev: packages 编译失败（${t.label}，exit ${r.status}）—— 继续启动，但可能跑的是陈旧 dist`,
      );
    }
  }
}
buildPackages();

// 启动前先回收"上次被强杀"遗留的 Electron ABI 状态：
// 共享 .node 若停在 Electron ABI，Node 侧 require('better-sqlite3') 会
// NODE_MODULE_VERSION 130 vs 127 直接报错，storage/desktop 单测全挂。
restoreNodeAbi();

// ── 0.6 释放端口 ───────────────────────────────────────────────
//   vite 用 strictPort:true，端口被占会直接 exit(1)（"Port 5173 is already in use"）。
//   典型原因：上一次 pnpm dev 被强杀，vite 子进程残留仍占着端口。
//   启动前探测占用者并结束它，避免每次手动查 PID 再杀。
async function freePort(port) {
  const holders = findPortHolders(port);
  if (holders.length === 0) return;

  // 只清理本项目的残留进程（node / electron）；别的程序占用则提示换端口
  const pids = holders.filter((p) => isDevProcess(p));
  const others = holders.filter((p) => !isDevProcess(p));
  if (others.length > 0) {
    console.warn(
      `[shanhai] dev: port ${port} is occupied by non-dev process (pid ${others.join(', ')}). ` +
        `Set SHANHAI_RENDERER_PORT=<free port> to use another port.`,
    );
    return;
  }
  if (pids.length === 0) return;

  console.warn(
    `[shanhai] dev: port ${port} is occupied by stale dev process (pid ${pids.join(', ')}) — killing it`,
  );
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (e) {
      console.warn(`[shanhai] dev: failed to kill pid ${pid}: ${e.message}`);
    }
  }

  // 等端口真正释放（最多 ~3s）
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (findPortHolders(port).length === 0) {
      console.warn(`[shanhai] dev: port ${port} released`);
      return;
    }
  }
  console.warn(`[shanhai] dev: port ${port} still occupied after 3s — vite may fail`);
}

// 判断 PID 是否为本项目的残留进程（node / electron）
function isDevProcess(pid) {
  const name = processName(pid);
  return /^(node|electron)(\.exe)?$/i.test(name);
}

function processName(pid) {
  if (process.platform === 'win32') {
    const out = runSafe(() =>
      execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      }),
    );
    // "node.exe","12868","Console","1","123,456 K"
    const m = out.match(/"([^"]+)"/);
    return m ? m[1] : '';
  }
  const out = runSafe(() =>
    execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
    }),
  );
  return out.trim().split(/\r?\n/).pop() ?? '';
}

// 列出监听该端口的进程 PID（跨平台）
function findPortHolders(port) {
  const out = runSafe(() => {
    if (process.platform === 'win32') {
      return execFileSync('netstat', ['-ano', '-p', 'TCP'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
    }
    return execFileSync('lsof', ['-nP', '-iTCP', `-sTCP:LISTEN`, '-t'], {
      encoding: 'utf8',
      timeout: 5000,
    });
  });
  if (!out) return [];

  const pids = new Set();
  if (process.platform === 'win32') {
    // 形如：  TCP    127.0.0.1:5173    0.0.0.0:0    LISTENING    12868
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const cols = line.trim().split(/\s+/);
      const local = cols[1] ?? '';
      if (!local.endsWith(`:${port}`)) continue;
      const pid = Number.parseInt(cols[cols.length - 1] ?? '', 10);
      if (Number.isFinite(pid) && pid > 0) pids.add(pid);
    }
  } else {
    for (const line of out.split(/\r?\n/)) {
      const pid = Number.parseInt(line.trim(), 10);
      if (Number.isFinite(pid) && pid > 0) pids.add(pid);
    }
  }
  return [...pids];
}

function runSafe(fn) {
  try {
    return fn();
  } catch {
    return '';
  }
}

await freePort(_RENDERER_PORT);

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
  await waitForUrl(RENDERER_URL, WAIT_TIMEOUT_MS);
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
