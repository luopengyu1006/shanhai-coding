// SPEC §2.2 / §2.4 / §11.7 + §19 M1-19 / ADR-0044（C 计划）：Electron 主进程入口。
//
//   * 本文件由 package.json `main` 加载，必须为 CommonJS（Electron CJS 入口）；
//     工作区为 ESM，故显式采用 `.cjs` 后缀。
//   * 不在 require() 时副作用自动拉起；guard 见 isElectronMain() 注释（ADR-0047
//     原钉 `require.main === module`；Electron 28+ 在 type:module 包里加载 CJS
//     主入口时 `require.main` 不再指向入口文件——已迁移到 `process.type === 'browser'`）。
//   * vitest 单测下两个条件都不成立 → main() 不自动拉起（SPEC §0.1 硬规则）。
//   * 入口函数 main() 通过 `import('./dist/index.js')` 拿到编译产物里的
//     bootstrapElectronEntry，再由后者走 `dynamic import('electron')` 加载运行时 API。
//   * 缺 dist（开发机尚未构建）时给出明确指引并 exit(1)，不抛 ENOENT 让 Electron 闪烁关掉。
'use strict';

let launched = false;

// §19 M6-02 / ADR-0074：better-sqlite3 Electron ABI 覆盖。
//
//   pnpm 11 isolated linker 把 better-sqlite3 物理放在 .pnpm 共享目录，
//   desktop 与 storage 都通过 symlink 引用同一份 .node。
//   storage 单测要 Node ABI (127)，desktop 进程要 Electron ABI (130) ——
//   不可能一份 .node 同时满足。
//
//   解决：Electron 进程内（仅 Electron 进程）启动最早期把共享 .pnpm 目录里的
//     build/Release/better_sqlite3.node
//   临时覆盖成 Electron ABI 版本（rebuild-electron.cjs 已编好并落到
//   desktop/.cache/electron-rebuild/）。Node 进程下 storage 单测看到的还是
//   原版 Node ABI .node，互不影响。
//
//   进程退出前恢复（包含 SIGINT / uncaughtException）—— 否则下次 pnpm verify
//   storage 单测会因 ABI 不匹配全部挂掉。
(function installBetterSqlite3AbiSwap() {
  // 仅 Electron 主进程做这件事（utility / renderer 不需要，原生模块只在主进程加载）
  if (process.type !== 'browser') return;
  const path = require('node:path');
  const fs = require('node:fs');
  const { createRequire } = require('node:module');
  const desktopDir = __dirname;
  const electronAbiCache = path.join(
    desktopDir,
    '.cache',
    'electron-rebuild',
    'better_sqlite3.node.electron-33.0.0',
  );
  if (!fs.existsSync(electronAbiCache)) {
    // 还没跑过 rebuild-electron.cjs：放过（让 .pnpm 的 Node ABI 仍可用，
    // 后续 require 时再 ERR_DLOPEN_FAILED 由 main 逻辑报错）
    return;
  }
  // 解析 .pnpm 共享目录里的 better-sqlite3 物理路径
  //   从 storage 包目录（直接依赖 better-sqlite3）起 createRequire；
  //   从 desktop 包起会失败（desktop 不直接依赖 better-sqlite3）。
  const storagePkg = path.join(desktopDir, '..', 'storage', 'package.json');
  const req = createRequire(storagePkg);
  let bsPkgPath;
  try {
    bsPkgPath = req.resolve('better-sqlite3/package.json');
  } catch {
    return;
  }
  const bsDir = path.dirname(bsPkgPath);
  const sharedNodeFile = path.join(bsDir, 'build', 'Release', 'better_sqlite3.node');
  if (!fs.existsSync(sharedNodeFile)) return;
  const backup = `${sharedNodeFile}.node-abi.bak`;
  if (!fs.existsSync(backup)) {
    fs.copyFileSync(sharedNodeFile, backup);
  }
  fs.copyFileSync(electronAbiCache, sharedNodeFile);
  console.error(
    `[shanhai:bs-swap] better-sqlite3 → Electron ABI (${fs.statSync(sharedNodeFile).size} bytes)`,
  );
  const restore = () => {
    try {
      if (fs.existsSync(backup)) fs.copyFileSync(backup, sharedNodeFile);
    } catch {
      // 静默：shell 退出会重置工作区
    }
  };
  process.on('exit', restore);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(sig, () => {
      restore();
      process.exit(130);
    });
  }
})();

async function main() {
  launched = true;
  let dist;
  try {
    dist = await import('./dist/index.js');
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : null;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      // §0.1 硬规则 10：缺产物 → 明确指引而非静默失败
      console.error(
        '[shanhai] electron-main: ./dist/index.js 未找到。\n' +
          '          这是 @shanhai/desktop 的 tsc -b 产物。\n' +
          '          请先运行 `pnpm --filter @shanhai/desktop build` 后再启动 Electron。',
      );
      process.exit(1);
      return;
    }
    throw err;
  }
  if (typeof dist.bootstrapElectronEntry !== 'function') {
    console.error('[shanhai] electron-main: dist/index.js 未导出 bootstrapElectronEntry');
    process.exit(1);
    return;
  }
  await dist.bootstrapElectronEntry();
}

function isElectronMain() {
  // ADR-0047 / SPEC §2.2 历史上钉 `require.main === module && process.versions.electron`
  // 作为 Electron 主入口判定（vitest 守护）。但 Electron 28+ 在
  // `packages/desktop/package.json` 标 `"type": "module"` 的包里加载 CJS 主入口
  // （electron-main.cjs）时，`require.main` 不再指向入口文件 → main() 永远不自执行
  // → 桌面壳 hang。Electron 自己用 `process.type` 标识主/渲染/utility 进程，
  // `process.type === 'browser'` 即「当前是 Electron 主进程」——这是 Electron
  // 官方推荐 signal（Node 上 process.type 为 undefined → vitest 守护依然成立）。
  return Boolean(process.versions.electron) && process.type === 'browser';
}

if (isElectronMain()) {
  // [DEV] forward renderer console + load failures to main stdout (debug-only)
  //   Helps diagnose blank window: surface JS errors that would otherwise only
  //   show in DevTools. Safe to leave on — no behavior change in main process.
  try {
    const { app: appApi } = require('electron');
    appApi.on('web-contents-created', (_, wc) => {
      wc.on('console-message', (_e, level, message, line, source) => {
        const tag = ['log', 'warn', 'error'][level] ?? 'log';
        process.stdout.write(`[renderer:${tag}] ${message} (${source}:${line})\n`);
      });
      wc.on('did-fail-load', (_e, code, desc, url) => {
        process.stdout.write(`[renderer:load-fail] ${code} ${desc} ${url}\n`);
      });
      wc.on('render-process-gone', (_e, details) => {
        process.stdout.write(`[renderer:gone] ${JSON.stringify(details)}\n`);
      });
      wc.on('did-finish-load', () => {
        process.stdout.write(`[renderer:did-finish-load] url=${wc.getURL()}\n`);
      });
      // Inject a global error hook to capture uncaught exceptions / unhandled rejections
      //   (Electron renderer's 'render-process-gone' is a last resort; this catches soft errors)
      wc.executeJavaScript(`(() => {
        window.addEventListener('error', (e) => {
          console.error('[uncaught]', e.message, e.filename + ':' + e.lineno + ':' + e.colno, e.error && e.error.stack);
        });
        window.addEventListener('unhandledrejection', (e) => {
          console.error('[unhandled-rejection]', String(e.reason), e.reason && e.reason.stack);
        });
      })();`).catch(() => {});
    });
  } catch {
    /* noop in non-electron env */
  }

  // 走顶层 fire-and-forget；内部已 try/catch + exit(1)
  main();
}

module.exports = { isElectronMain, main, __launched: () => launched };
