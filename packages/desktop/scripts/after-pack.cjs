'use strict';
// §19 M6-02 / ADR-0074 —— electron-builder afterPack 钩子。
//
// 背景（"打包后的软件双击没反应"的根因）：
//   better-sqlite3 是原生模块，Node ABI (127) 与 Electron ABI (130) 不兼容。
//   pnpm isolated linker 下 better-sqlite3 物理落在 .pnpm 共享目录，共享目录必须
//   保持 Node ABI（否则 Node 侧 storage 单测全挂，见 ADR-0074）——所以 electron-builder
//   拷进 app.asar.unpacked 的必然是 Node ABI 版：
//     app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node
//   而 bindings 的解析顺序里 build/Release 排在 bin/<platform>-<arch>-<abi>/ 之前
//   （见 bindings 的 try 列表），安装包启动即：
//     ERR_DLOPEN_FAILED: NODE_MODULE_VERSION 127 vs 130
//   → main.ts 的 catch 调 app.quit() → 进程秒退，用户看到"双击无反应"。
//
//   dev 侧靠 electron-main.cjs 的运行时 ABI swap 兜底；打包态安装目录可能只读、
//   asar 内也没有 .cache/ → 只能在打包期把 ABI 对齐。
//
// 动作：把 .cache/electron-rebuild/ 下已编好的 Electron ABI 版本覆盖到打包产物的
//   app.asar.unpacked/.../build/Release/better_sqlite3.node（bindings 真正命中的那个路径）。

const {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join, resolve } = require('node:path');

const desktopDir = resolve(__dirname, '..');

const log = (m) => process.stdout.write(`[shanhai:after-pack] ${m}\n`);

function readElectronVersion() {
  const pkgPath = join(desktopDir, 'node_modules', 'electron', 'package.json');
  return JSON.parse(readFileSync(pkgPath, 'utf-8')).version;
}

// 打包产物的 resources 目录：win/linux = <appOutDir>/resources；
// mac = <appOutDir>/<Product>.app/Contents/Resources。
function resolveResourcesDir(context) {
  const { appOutDir, packager } = context;
  const candidates = [];
  if (packager && typeof packager.getResourcesDir === 'function') {
    candidates.push(packager.getResourcesDir(appOutDir));
  }
  candidates.push(join(appOutDir, 'resources'));
  const productFilename = packager?.appInfo?.productFilename;
  if (productFilename) {
    candidates.push(join(appOutDir, `${productFilename}.app`, 'Contents', 'Resources'));
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'app.asar.unpacked'))) return dir;
  }
  return candidates[0];
}

// ─── Windows 主 exe 图标 ────────────────────────────────────────────────
//
//   build.win.signAndEditExecutable = false（为省掉无证书时几百次 signtool
//   空跑）连带跳过了 electron-builder 对主 exe 的 rcedit 图标嵌入 ——
//   exe 内嵌图标缺失 → 任务栏/快捷方式显示空白图标。
//   这里手动补一次 rcedit --set-icon（只对主 exe 一次，成本可忽略）。
//   失败只 warn 不 throw：图标缺失不影响运行，不能因此中断打包。
function findRcedit() {
  const base = join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'winCodeSign');
  if (!existsSync(base)) return null;
  const versions = readdirSync(base).sort().reverse();
  for (const v of versions) {
    const p = join(base, v, 'rcedit-x64.exe');
    if (existsSync(p)) return p;
  }
  return null;
}

async function afterPack(context) {
  const version = readElectronVersion();
  const src = join(
    desktopDir,
    '.cache',
    'electron-rebuild',
    `better_sqlite3.node.electron-${version}`,
  );
  if (!existsSync(src)) {
    throw new Error(
      `[shanhai:after-pack] 缺少 Electron ABI 的 better-sqlite3 原生模块：${src}\n` +
        `  请先执行：pnpm --filter @shanhai/desktop exec node ./scripts/rebuild-electron.cjs\n` +
        `  （需要 VS Community 2022 + MSVC；产物会缓存到 .cache/electron-rebuild/）`,
    );
  }

  const resourcesDir = resolveResourcesDir(context);
  const releaseDir = join(
    resourcesDir,
    'app.asar.unpacked',
    'node_modules',
    'better-sqlite3',
    'build',
    'Release',
  );
  const target = join(releaseDir, 'better_sqlite3.node');
  if (!existsSync(target)) {
    throw new Error(`[shanhai:after-pack] 打包产物缺少 ${target}（asarUnpack 配置变了？）`);
  }

  copyFileSync(src, target);

  // .pnpm 共享目录里 dev 态 ABI swap 的备份文件会随 better-sqlite3 整份进包
  //   （它不是运行时需要的产物，只是打包期的中间态）。
  const strayBackup = join(releaseDir, 'better_sqlite3.node.node-abi.bak');
  if (existsSync(strayBackup)) {
    rmSync(strayBackup, { force: true });
    log('removed stray better_sqlite3.node.node-abi.bak from package');
  }

  log(`better-sqlite3 → Electron ABI ${version} (${statSync(target).size} bytes)`);

  // ─── 随包 CLI 的原生模块同样需要 Electron ABI ────────────────────────────
  //
  //   resources/cli/ 是随包分发的 CLI（bundle-cli.mjs 产出），它通过
  //   ELECTRON_RUN_AS_NODE=1 跑在 Electron 的 Node 里（ABI 130）。
  //   bundle-cli.mjs 复制的是 pnpm 源目录里的那份（Node ABI 127），
  //   直接打包会在 CLI 启动时报 NODE_MODULE_VERSION 127 vs 130。
  //   这里覆盖成同一份 Electron ABI 缓存 —— CLI 与桌面端共用一份原生模块。
  const cliDir = join(resourcesDir, 'cli');
  if (existsSync(cliDir)) {
    const cliSqliteTarget = join(
      cliDir,
      'node_modules',
      'better-sqlite3',
      'build',
      'Release',
      'better_sqlite3.node',
    );
    if (existsSync(cliSqliteTarget)) {
      copyFileSync(src, cliSqliteTarget);
      log(`cli better-sqlite3 → Electron ABI ${version} (${statSync(cliSqliteTarget).size} bytes)`);
    } else {
      log('cli better-sqlite3 native module not found (skipped)');
    }
  } else {
    log('cli resources not present (skipped)');
  }

  // ADR-0094：node-pty 同型覆盖 —— optional：
  //   缺 cache（本地没编）或打包产物没带上（未装）都只 warn，不 throw ——
  //   TerminalService 动态 require 失败自动降级子进程 backend，终端工具照常可用。
  const ptySrc = join(desktopDir, '.cache', 'electron-rebuild', `pty.node.electron-${version}`);
  const ptyTarget = join(
    resourcesDir,
    'app.asar.unpacked',
    'node_modules',
    'node-pty',
    'build',
    'Release',
    'pty.node',
  );
  if (existsSync(ptySrc) && existsSync(ptyTarget)) {
    copyFileSync(ptySrc, ptyTarget);
    log(`node-pty → Electron ABI ${version} (${statSync(ptyTarget).size} bytes)`);
    // 随包 CLI 的 node-pty 同理（Electron Node → ABI 130）。
    const cliPtyTarget = join(
      resourcesDir,
      'cli',
      'node_modules',
      'node-pty',
      'build',
      'Release',
      'pty.node',
    );
    if (existsSync(cliPtyTarget)) {
      copyFileSync(ptySrc, cliPtyTarget);
      log(`cli node-pty → Electron ABI ${version} (${statSync(cliPtyTarget).size} bytes)`);
    }
  } else {
    log(
      `node-pty Electron ABI skipped (src=${existsSync(ptySrc)}, target=${existsSync(ptyTarget)}) — PTY backend will degrade to subprocess in package`,
    );
  }

  // 主 exe 图标（仅 Windows 构建；exe 不存在时自动跳过）。
  if (process.platform === 'win32') {
    const productFilename = context?.packager?.appInfo?.productFilename;
    const exe = productFilename ? join(context.appOutDir, `${productFilename}.exe`) : null;
    const ico = join(desktopDir, 'resources', 'icons', 'icon.ico');
    if (exe && existsSync(exe) && existsSync(ico)) {
      const rcedit = findRcedit();
      if (rcedit) {
        const r = spawnSync(rcedit, [exe, '--set-icon', ico], { stdio: 'inherit' });
        if (r.status === 0) {
          log(`main exe icon set via rcedit: ${exe}`);
        } else {
          log(`rcedit failed (status=${r.status}) — main exe icon NOT set`);
        }
      } else {
        log('rcedit binary not found in winCodeSign cache — main exe icon NOT set');
      }
    }
  }
}

module.exports = { afterPack };
