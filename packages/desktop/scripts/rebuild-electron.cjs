#!/usr/bin/env node
// §19 M6-02 / ADR-0073 · 原生模块 rebuild 流水线（最小单模块落地版）
//
// 范围：仅 better-sqlite3（仓库唯一真接的 native module）。
//       其它（node-pty / sqlite-vec / onnxruntime）SPEC 列出但仓库未装，留后续卡。
//
// 策略（避免 Node/Electron 双 ABI 互毁）：
//   1) Node ABI 版本 (127) 的 .node 留在 storage 包的依赖里 —— CLI / pnpm test 用；
//   2) 用 prebuild-install 在隔离 cwd 拉 Electron ABI (130) 预编版；
//   3) 把 Electron ABI 版落点改到 packages/desktop/node_modules/better-sqlite3/build/Release/
//      —— Node module resolution 解析时 desktop 端 nested copy 优先被命中
//        （pnpm isolated linker 行为：require('better-sqlite3') from packages/desktop/*
//         解析路径为 packages/desktop/node_modules/better-sqlite3/...）
//   4) 整个过程幂等：cache 命中时跳过 prebuild-install 网络请求。
//
// §0.1 hard rule 9：不接 sqlite-vec / onnxruntime / node-pty（未装）。
// §0.1 hard rule 5 严格类型：写 JSON 校验 manifest。
// §0.1 hard rule 10 实证：编完真跑 `pnpm dev` 验启动 + `pnpm verify` 验不动 Node ABI。

const { createRequire } = require('node:module');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  rmSync,
} = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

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

  // 5) 拉 Electron ABI prebuilt（如未缓存）
  if (!existsSync(electronBsCached)) {
    const storageBsPrebuild = join(storageBsDir, 'node_modules', '.bin', 'prebuild-install');
    if (!existsSync(storageBsPrebuild)) {
      log(`ERROR: prebuild-install not found at ${storageBsPrebuild}`);
      log('hint: run `pnpm install` first to seed storage deps');
      process.exit(1);
    }

    // 在隔离 cwd（cacheDir）跑 prebuild-install，target=electron，避免污染 storage。
    // 必须在临时 cwd 里：prebuild-install 会解 tarball 到 cwd/build/Release/。
    const tmpCwd = join(cacheDir, '_extract');
    mkdirSync(tmpCwd, { recursive: true });
    // 注入 package.json 满足 prebuild-install 探测
    writeFileSync(
      join(tmpCwd, 'package.json'),
      '{"name":"better-sqlite3-fetch","version":"11.3.0"}',
      'utf-8',
    );

    log(`fetching Electron ABI prebuilt (target=electron-${electronVersion})...`);
    const start = Date.now();
    const r = spawnSync(
      process.execPath,
      [storageBsPrebuild, `--target=${electronVersion}`, '--runtime=electron', '--tag-prefix=v'],
      { cwd: tmpCwd, stdio: 'inherit', env: process.env },
    );
    const ms = Date.now() - start;
    if (r.status !== 0) {
      log(`prebuild-install failed (exit ${r.status})`);
      log(
        'hint: fallback to @electron/rebuild requires MSVC BuildTools; ' +
          'check that this Windows machine has VS 2019+ with C++ workload',
      );
      rmSync(tmpCwd, { recursive: true, force: true });
      process.exit(1);
    }

    const fetched = join(tmpCwd, 'build', 'Release', 'better_sqlite3.node');
    if (!existsSync(fetched)) {
      log(`ERROR: prebuild-install returned 0 but ${fetched} not found`);
      rmSync(tmpCwd, { recursive: true, force: true });
      process.exit(1);
    }
    copyFileSync(fetched, electronBsCached);
    rmSync(tmpCwd, { recursive: true, force: true });
    log(
      `fetched Electron-ABI .node in ${ms}ms (${readFileSync(electronBsCached).byteLength} bytes)`,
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
  copyFileSync(electronBsCached, desktopBsBuild);
  log(`installed Electron-ABI .node -> ${desktopBsBuild}`);

  // 7) 写 manifest
  const manifest = {
    rebuiltAt: new Date().toISOString(),
    electronVersion,
    electronAbis: { darwin: 130, linux: 130, win32: 130, mas: 130 },
    method: existsSync(electronBsCached) ? 'prebuild-install (cached)' : 'prebuild-install',
    modules: {
      'better-sqlite3': {
        nodeAbiSource: storageBsBuild,
        nodeAbiBackup,
        electronAbiSource: electronBsCached,
        electronAbiInstalled: desktopBsBuild,
        sizeBytes: readFileSync(electronBsCached).byteLength,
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

main().catch((e) => {
  log(`FATAL: ${e?.message ?? e}`);
  process.exit(1);
});
