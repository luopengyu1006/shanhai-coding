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

// 是否运行在安装包内。
//   不能用 app.isPackaged：它由 process.defaultApp 推导，而 dev 的 `electron .`
//   （dev.mjs 就是以 ['.'] + cwd=desktop 启动）同样会得到 true —— 用它分流会让
//   dev 误读 dist/main.bundle.js 的陈旧快照。
//   安装包里本文件位于 resources/app.asar 内，dev 下就是源码目录，据此判定。
function isPackagedApp() {
  return __dirname.includes('app.asar');
}

// §19 M6-02 / ADR-0074 + ADR-0094：原生模块 Electron ABI 覆盖（better-sqlite3 + node-pty）。
//
//   pnpm 11 isolated linker 把原生模块物理放在 .pnpm 共享目录，
//   多个包通过 symlink 引用同一份 .node。
//   Node 侧（CLI / pnpm test）要 Node ABI (127)，Electron 主进程要 Electron ABI (130) ——
//   不可能一份 .node 同时满足。
//
//   解决：Electron 进程内（仅 Electron 进程）启动最早期把共享 .pnpm 目录里的
//     build/Release/<bin>.node
//   临时覆盖成 Electron ABI 版本（rebuild-electron.cjs 已编好并落到
//   desktop/.cache/electron-rebuild/）。Node 进程下单测看到的还是
//   原版 Node ABI .node，互不影响。
//
//   进程退出前恢复（包含 SIGINT / uncaughtException）—— 否则下次 pnpm verify
//   单测会因 ABI 不匹配全部挂掉。
//
//   模块清单（ADR-0094 起）：
//     · better-sqlite3（硬依赖，从 storage 包解析）—— 缺失时跳过，启动后真 require 再报；
//     · node-pty（tools-builtin optionalDependencies，ADR-0094 终端 PTY backend）
//       —— optional=true：缺 Electron ABI cache 时静默跳过，TerminalService
//       动态 require 失败自动降级子进程 backend，不阻塞启动。
(function installNativeAbiSwap() {
  // 仅 Electron 主进程做这件事（utility / renderer 不需要，原生模块只在主进程加载）
  if (process.type !== 'browser') return;
  // 打包态直接跳过：这只是开发期 hack（让 Node 侧单测的 Node ABI 与 Electron ABI
  // 共用一份 .pnpm 产物）。安装目录通常不可写，且 asar 内也没有 .cache/ 与兄弟包，
  // 跑下去只会在用户机器上抛 EPERM。打包期 ABI 对齐由 after-pack.cjs 负责。
  if (isPackagedApp()) return;
  const path = require('node:path');
  const fs = require('node:fs');
  const { createRequire } = require('node:module');
  const desktopDir = __dirname;
  const cacheDir = path.join(desktopDir, '.cache', 'electron-rebuild');
  const electronVersion = process.versions.electron;
  if (!electronVersion) return;

  // 模块清单：ownerPkg = 声明该依赖的 workspace 包（从其 package.json 起解析物理路径）
  const MODULES = [
    {
      ownerPkg: 'storage',
      moduleId: 'better-sqlite3',
      bin: 'better_sqlite3.node',
      optional: false,
    },
    { ownerPkg: 'tools-builtin', moduleId: 'node-pty', bin: 'pty.node', optional: true },
  ];

  for (const mod of MODULES) {
    const electronAbiCache = path.join(cacheDir, `${mod.bin}.electron-${electronVersion}`);
    if (!fs.existsSync(electronAbiCache)) {
      // 还没跑过 rebuild-electron.cjs：放过（让 .pnpm 的 Node ABI 仍可用）。
      //   node-pty 是 optional —— PTY backend 降级子进程，不打印错误；
      //   better-sqlite3 后续 require 时再 ERR_DLOPEN_FAILED 由 main 逻辑报错。
      if (mod.optional) continue;
      return;
    }
    // 解析 .pnpm 共享目录里的物理路径：从声明依赖的包（ownerPkg）起 createRequire。
    const ownerPkgJson = path.join(desktopDir, '..', mod.ownerPkg, 'package.json');
    if (!fs.existsSync(ownerPkgJson)) continue;
    const req = createRequire(ownerPkgJson);
    let modPkgPath;
    try {
      modPkgPath = req.resolve(`${mod.moduleId}/package.json`);
    } catch {
      continue; // 未安装（node-pty optional 场景）
    }
    const modDir = path.dirname(modPkgPath);
    const sharedNodeFile = path.join(modDir, 'build', 'Release', mod.bin);
    if (!fs.existsSync(sharedNodeFile)) continue;
    const backup = `${sharedNodeFile}.node-abi.bak`;
    //   备份必须取自权威的 Node-ABI 源（.cache/electron-rebuild/*.node-abi.bak），
    //   不能直接拷 sharedNodeFile —— pnpm 11 isolated linker 下引用方看到的都是
    //   .pnpm 共享目录的 junction（同一物理文件），rebuild-electron.cjs 把
    //   Electron ABI 写进去后 sharedNodeFile 可能已经是 Electron ABI。
    //   直接拷它会把 Electron ABI 当成"备份"，退出时还原回去后 Node 侧
    //   require 必然 NODE_MODULE_VERSION 错配（130 vs 127）。
    const nodeAbiBackup = path.join(cacheDir, `${mod.bin}.node-abi.bak`);
    if (fs.existsSync(nodeAbiBackup)) {
      fs.copyFileSync(nodeAbiBackup, backup);
    } else if (!fs.existsSync(backup)) {
      fs.copyFileSync(sharedNodeFile, backup);
    }
    fs.copyFileSync(electronAbiCache, sharedNodeFile);
    console.error(
      `[shanhai:native-swap] ${mod.moduleId} → Electron ABI (${fs.statSync(sharedNodeFile).size} bytes)`,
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
  }
})();

async function main() {
  launched = true;
  // 打包态加载 esbuild 单文件产物（workspace 包已内联，node_modules 只剩 better-sqlite3）。
  // dev 仍然加载 tsc 产物 dist/index.js —— 两条路径结构性隔离，dev 永远不会读到
  // 上一次 pnpm dist 留下的陈旧 bundle。
  const isPackaged = isPackagedApp();
  const entrySpecifier = isPackaged ? './dist/main.bundle.js' : './dist/index.js';
  let dist;
  try {
    dist = await import(entrySpecifier);
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : null;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      // §0.1 硬规则 10：缺产物 → 明确指引而非静默失败
      console.error(
        `[shanhai] electron-main: ${entrySpecifier} 未找到。\n` +
          (isPackaged
            ? '          安装包损坏或未执行 bundle 步骤。\n' +
              '          请重新运行 pnpm --filter @shanhai/desktop dist。\n'
            : '          这是 @shanhai/desktop 的 tsc -b 产物。\n' +
              '          请先运行 `pnpm --filter @shanhai/desktop build` 后再启动 Electron。\n'),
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
  // ADR-0088：资源预览协议必须在 app ready 之前登记（Electron 要求）。
  //   standard + secure + stream：让 <img>/<video>/<iframe> 能直接消费，
  //   并支持 Range 请求；真正的路径校验在 protocol.handle 里做。
  try {
    const { protocol } = require('electron');
    protocol.registerSchemesAsPrivileged([
      {
        scheme: 'shanhai-resource',
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          stream: true,
          corsEnabled: false,
        },
      },
    ]);
  } catch (e) {
    process.stdout.write(`[shanhai:resource] registerSchemesAsPrivileged failed: ${e}\n`);
  }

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
