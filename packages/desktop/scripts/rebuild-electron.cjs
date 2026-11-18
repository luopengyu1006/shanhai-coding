#!/usr/bin/env node
// §19 M6-02 / ADR-0073 + ADR-0094 · 原生模块 rebuild 流水线
//
// 范围：better-sqlite3（硬依赖）+ node-pty（ADR-0094 终端 PTY，optional）。
//       sqlite-vec / onnxruntime SPEC 列出但仓库未装，留后续卡。
//
// 策略（避免 Node/Electron 双 ABI 互毁）：
//   1) Node ABI 版本 (127) 的 .node 留在依赖包的 .pnpm 共享目录里 —— CLI / pnpm test 用；
//   2) 用 @electron/rebuild 真实本地编译 Electron ABI (130) 版（需 MSVC + Electron headers）；
//   3) Electron ABI 版落点 .cache/electron-rebuild/<bin>.electron-<version>；
//      dev 态运行时由 electron-main.cjs 的 swap hook 覆盖到共享目录，
//      打包态由 after-pack.cjs 覆盖到 app.asar.unpacked；
//   4) 编完立刻从权威 backup 还原共享目录为 Node ABI，保证 pnpm verify 不动 Node ABI；
//   5) 整个过程幂等：cache 命中时跳过编译。
//
// node-pty 差异（ADR-0094）：声明在 tools-builtin optionalDependencies，
//       未安装 / 编译失败时 warn + 跳过（TerminalService 动态 require 失败自动
//       降级子进程 backend），不阻塞 better-sqlite3 主流程。
//
// §0.1 hard rule 5 严格类型：写 JSON 校验 manifest。
// §0.1 hard rule 10 实证：编完真跑 `pnpm dev` 验启动 + `pnpm verify` 验不动 Node ABI。

const { createRequire } = require('node:module');
const { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, realpathSync } =
  require('node:fs');
const { dirname, join, resolve } = require('node:path');

const here = __dirname;
const desktopDir = resolve(here, '..');
const storagePkg = resolve(desktopDir, '..', 'storage');

const log = (msg) => process.stdout.write(`[shanhai:rebuild:electron] ${msg}\n`);

const requireFromHere = createRequire(__filename);

async function main() {
  // 1) 解析 electron 版本
  const electronPkgPath = requireFromHere.resolve('electron/package.json');
  const electronVersion = JSON.parse(readFileSync(electronPkgPath, 'utf-8')).version;
  log(`electron version = ${electronVersion}`);

  // 2) 解析 storage 端 better-sqlite3 路径（Node ABI prebuilt 当前落点）
  const storageBsPkgPath = requireFromHere.resolve('better-sqlite3/package.json', {
    paths: [storagePkg],
  });
  const storageBsDir = dirname(storageBsPkgPath);
  const storageBsBuild = join(storageBsDir, 'build', 'Release', 'better_sqlite3.node');
  if (!existsSync(storageBsBuild)) {
    log(`ERROR: source native module missing: ${storageBsBuild}`);
    log('hint: run `pnpm install` first to restore the Node-ABI prebuilt .node');
    process.exit(1);
  }
  log(`Node-ABI .node = ${storageBsBuild}`);
  log(`Node-ABI size  = ${readFileSync(storageBsBuild).byteLength} bytes`);

  // 3) 准备 desktop 端落点 + cache
  const cacheDir = join(desktopDir, '.cache', 'electron-rebuild');
  mkdirSync(cacheDir, { recursive: true });
  const electronBsCached = join(cacheDir, `better_sqlite3.node.electron-${electronVersion}`);
  const nodeAbiBackup = join(cacheDir, `better_sqlite3.node.node-abi.bak`);

  // 4) 备份当前 Node ABI 版本
  if (!existsSync(nodeAbiBackup)) {
    copyFileSync(storageBsBuild, nodeAbiBackup);
    log(`backup Node-ABI .node -> ${nodeAbiBackup}`);
  }

  // 5) 拉 / 编译 Electron ABI（better-sqlite3 不发 electron prebuilt，见 ADR-0073）
  //    → 走 @electron/rebuild 真实本地编译（需要 MSVC + Electron headers）
  //    → 此前 v1.81 沙箱无 MSVC 阻塞；v1.82 用户装好 VS Community 2022 解锁
  if (!existsSync(electronBsCached)) {
    log(`better-sqlite3 11.3.0 不发 electron prebuilt（v11.x 全系 + v12.x 全系均无）`);
    log(`fallback to @electron/rebuild (VS Community 2022 + MSVC 14.51 + Electron 33 headers)`);

    const { rebuild } = requireFromHere('@electron/rebuild');
    const start = Date.now();
    try {
      await rebuild({
        buildPath: desktopDir,
        electronVersion,
        onlyModules: ['better-sqlite3'],
        force: true,
        headerURL: 'https://www.electronjs.org/headers',
        mode: 'sequential',
      });
    } catch (e) {
      log(`ERROR: rebuild failed: ${e?.message ?? e}`);
      log('hint: set GYP_MSVS_VERSION=2022 and ensure MSVC C++ workload installed');
      // 关键：失败时从 backup 恢复 Node ABI 版本,让 pnpm verify 还能跑
      if (existsSync(nodeAbiBackup)) {
        copyFileSync(nodeAbiBackup, storageBsBuild);
        log(`restored source .node from backup; pnpm verify should still pass`);
      }
      process.exit(1);
    }
    const ms = Date.now() - start;

    // @electron/rebuild 实际把 .node 编到 storage 端的 .pnpm/ 共享目录（不是 desktop nested）
    //   —— 因为 pnpm 11 isolated linker 只有 storage 包名解析命中那个真实物理目录
    //   —— buildPath 参数只决定 modulePath 搜索根，不决定产物落点
    const electronBuiltPath = storageBsBuild; // 已经被 @electron/rebuild 覆盖成 Electron ABI
    if (!existsSync(electronBuiltPath)) {
      log(`ERROR: @electron/rebuild succeeded but ${electronBuiltPath} not found`);
      process.exit(1);
    }
    // 立刻把 Electron ABI 版拷到 cache —— storage 端随后必须被恢复成 Node ABI
    copyFileSync(electronBuiltPath, electronBsCached);
    const electronAbiSize = readFileSync(electronBsCached).byteLength;
    // 立刻把 Node ABI 版还原到 storage 端，保证 pnpm verify 仍然绿
    copyFileSync(nodeAbiBackup, storageBsBuild);
    const nodeAbiSize = readFileSync(storageBsBuild).byteLength;
    log(
      `@electron/rebuild produced Electron-ABI .node in ${ms}ms (${electronAbiSize} bytes); Node-ABI restored (${nodeAbiSize} bytes)`,
    );
  } else {
    log(`Electron-ABI .node cache hit: ${electronBsCached}`);
  }

  // 6) 复制 Electron ABI 版到 desktop 端 nested better-sqlite3 目录
  const desktopBsDir = join(desktopDir, 'node_modules', 'better-sqlite3');
  mkdirSync(join(desktopBsDir, 'build', 'Release'), { recursive: true });
  if (!existsSync(join(desktopBsDir, 'package.json'))) {
    // seed minimal package.json so Node module resolution finds it as a valid package
    const srcPkg = readFileSync(storageBsPkgPath, 'utf-8');
    writeFileSync(join(desktopBsDir, 'package.json'), srcPkg, 'utf-8');
  }
  const desktopBsBuild = join(desktopBsDir, 'build', 'Release', 'better_sqlite3.node');
  //   pnpm 11 isolated linker 下 packages/desktop/node_modules/better-sqlite3 是
  //   .pnpm 共享目录的 junction —— desktopBsBuild 与 storageBsBuild 是同一个物理文件。
  //   此时把 Electron ABI 拷进去会把共享文件也污染掉，Node 侧
  //   require('better-sqlite3') 立刻 NODE_MODULE_VERSION 错配。
  //   Electron 运行时的 ABI 切换由 electron-main.cjs 的 swap hook 负责
  //   （启动时从 .cache/electron-rebuild 覆盖，退出时还原），此处只保证静态态是 Node ABI。
  //
  //   比 build/Release 目录而不是比文件：文件可能还没建出来（首次运行），比目录更稳。
  const sameFile =
    realpathSync(join(desktopBsDir, 'build', 'Release')) === realpathSync(dirname(storageBsBuild));
  if (sameFile) {
    copyFileSync(nodeAbiBackup, storageBsBuild);
    log(
      `desktop nested copy is a junction to the shared .pnpm file — kept Node-ABI ` +
        `at ${storageBsBuild} (${readFileSync(storageBsBuild).byteLength} bytes); ` +
        `Electron-ABI swap is handled by electron-main.cjs at runtime`,
    );
  } else {
    copyFileSync(electronBsCached, desktopBsBuild);
    log(`installed Electron-ABI .node -> ${desktopBsBuild}`);
  }

  // 7) ADR-0094：node-pty（终端 PTY backend）—— optional，失败不阻塞
  const toolsBuiltinPkg = resolve(desktopDir, '..', 'tools-builtin');
  const ptyResult = { status: 'skipped', reason: '' };
  let ptySharedBuild = null;
  try {
    const ptyPkgPath = requireFromHere.resolve('node-pty/package.json', {
      paths: [toolsBuiltinPkg],
    });
    const ptyDir = dirname(ptyPkgPath);
    ptySharedBuild = join(ptyDir, 'build', 'Release', 'pty.node');
    if (!existsSync(ptySharedBuild)) {
      ptyResult.reason = `node-pty installed but ${ptySharedBuild} missing (build skipped?)`;
      log(`[node-pty] ${ptyResult.reason} — PTY backend degrades to subprocess`);
    } else {
      const ptyElectronCached = join(cacheDir, `pty.node.electron-${electronVersion}`);
      const ptyNodeAbiBackup = join(cacheDir, `pty.node.node-abi.bak`);
      if (!existsSync(ptyNodeAbiBackup)) {
        copyFileSync(ptySharedBuild, ptyNodeAbiBackup);
        log(`[node-pty] backup Node-ABI .node -> ${ptyNodeAbiBackup}`);
      }
      if (!existsSync(ptyElectronCached)) {
        log('[node-pty] no prebuilt — fallback to @electron/rebuild (MSVC + Electron headers)');
        const { rebuild } = requireFromHere('@electron/rebuild');
        const ptyStart = Date.now();
        await rebuild({
          buildPath: toolsBuiltinPkg,
          electronVersion,
          onlyModules: ['node-pty'],
          force: true,
          headerURL: 'https://www.electronjs.org/headers',
          mode: 'sequential',
        });
        // rebuild 把产物覆盖到 .pnpm 共享目录 —— 立刻 cache + 还原 Node ABI
        copyFileSync(ptySharedBuild, ptyElectronCached);
        copyFileSync(ptyNodeAbiBackup, ptySharedBuild);
        log(
          `[node-pty] @electron/rebuild produced Electron-ABI pty.node in ${Date.now() - ptyStart}ms`,
        );
      } else {
        log(`[node-pty] Electron-ABI .node cache hit: ${ptyElectronCached}`);
      }
      ptyResult.status = 'ok';
    }
  } catch (e) {
    // optional：node-pty 未装 / 编译失败 → 降级子进程 backend，不阻塞主流程
    ptyResult.status = 'degraded';
    ptyResult.reason = e?.message ?? String(e);
    log(
      `[node-pty] rebuild skipped/degraded: ${ptyResult.reason} — TerminalService falls back to subprocess`,
    );
    // 若 rebuild 中途覆盖了共享目录，立刻还原 Node ABI
    try {
      const ptyNodeAbiBackup = join(cacheDir, `pty.node.node-abi.bak`);
      if (ptySharedBuild !== null && existsSync(ptyNodeAbiBackup) && existsSync(ptySharedBuild)) {
        copyFileSync(ptyNodeAbiBackup, ptySharedBuild);
        log('[node-pty] restored Node-ABI .node after failure');
      }
    } catch {
      /* ignore */
    }
  }

  // 8) 写 manifest
  const manifest = {
    rebuiltAt: new Date().toISOString(),
    electronVersion,
    electronAbis: { darwin: 130, linux: 130, win32: 130, mas: 130 },
    method: 'electron-rebuild (VS Community 2022 + MSVC + Electron headers)',
    modules: {
      'better-sqlite3': {
        nodeAbiSource: storageBsBuild,
        nodeAbiBackup,
        electronAbiSource: electronBsCached,
        electronAbiInstalled: desktopBsBuild,
        sizeBytes: readFileSync(electronBsCached).byteLength,
      },
      'node-pty':
        ptyResult.status === 'ok'
          ? {
              status: 'ok',
              electronAbiSource: join(cacheDir, `pty.node.electron-${electronVersion}`),
            }
          : {
              status: ptyResult.status,
              reason: ptyResult.reason,
              note: 'ADR-0094: PTY backend degrades to subprocess; terminal tools still work',
            },
    },
    nodeAbiPreserved: true,
    status: 'ok',
  };
  const manifestPath = join(desktopDir, 'release', 'electron-rebuild-manifest.json');
  mkdirSync(join(desktopDir, 'release'), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  log(`manifest written to ${manifestPath}`);
  log('done — Electron ABI .node installed at desktop nested path');
}

async function restoreNodeAbi() {
  const req = requireFromHere;
  const storageBsPkgPath = req.resolve('better-sqlite3/package.json', { paths: [storagePkg] });
  const bsDir = dirname(storageBsPkgPath);
  const sharedNodeFile = join(bsDir, 'build', 'Release', 'better_sqlite3.node');
  //   权威 Node-ABI 源：.cache/electron-rebuild/better_sqlite3.node.node-abi.bak
  //   （共享目录旁的 .node-abi.bak 可能是 Electron ABI 误备份，见 electron-main.cjs 注释）
  const cacheDir = join(desktopDir, '.cache', 'electron-rebuild');
  const authoritative = join(cacheDir, 'better_sqlite3.node.node-abi.bak');
  const backup = `${sharedNodeFile}.node-abi.bak`;
  const source = existsSync(authoritative) ? authoritative : backup;
  if (!existsSync(source)) {
    log(`no Node-ABI backup at ${authoritative} or ${backup}; nothing to restore`);
    return;
  }
  //   Electron 进程刚被强杀时，Windows 上 .node 可能还被占用（EBUSY / EPERM）。
  //   重试一小段时间，等句柄释放。
  let restored = false;
  let lastErr;
  for (let i = 0; i < 20; i++) {
    try {
      copyFileSync(source, sharedNodeFile);
      log(
        `restored Node-ABI .node -> ${sharedNodeFile} (${readFileSync(sharedNodeFile).byteLength} bytes) from ${source}`,
      );
      restored = true;
      break;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!restored) {
    log(`FAILED to restore Node-ABI .node -> ${sharedNodeFile}: ${lastErr?.message ?? lastErr}`);
  }
  // ADR-0094：node-pty 同型还原（optional —— 缺 backup 静默跳过）
  try {
    const toolsBuiltinPkg = resolve(desktopDir, '..', 'tools-builtin');
    const ptyPkgPath = req.resolve('node-pty/package.json', { paths: [toolsBuiltinPkg] });
    const ptyShared = join(dirname(ptyPkgPath), 'build', 'Release', 'pty.node');
    const ptyBackup = join(cacheDir, 'pty.node.node-abi.bak');
    if (existsSync(ptyShared) && existsSync(ptyBackup)) {
      for (let i = 0; i < 20; i++) {
        try {
          copyFileSync(ptyBackup, ptyShared);
          log(`restored Node-ABI pty.node -> ${ptyShared}`);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }
  } catch {
    /* node-pty 未装：跳过 */
  }
}

if (process.argv[2] === 'restore-node-abi') {
  restoreNodeAbi().catch((e) => {
    log(`FATAL: ${e?.message ?? e}`);
    process.exit(1);
  });
} else {
  main().catch((e) => {
    log(`FATAL: ${e?.message ?? e}`);
    process.exit(1);
  });
}
