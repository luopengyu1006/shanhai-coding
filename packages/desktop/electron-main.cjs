// SPEC §2.2 / §2.4 / §11.7 + §19 M1-19 / ADR-0044（C 计划）：Electron 主进程入口。
//
//   * 本文件由 package.json `main` 加载，必须为 CommonJS（Electron CJS 入口）；
//     工作区为 ESM，故显式采用 `.cjs` 后缀。
//   * 不在 require() 时副作用自动拉起；当且仅当以下两条同时成立才启动：
//       ① require.main === module      （被 Electron 作为入口加载）
//       ② process.versions.electron !== undefined （真正在 Electron 主进程内）
//     这是 vitest 环境下不会被自动调用的关键护栏（SPEC §0.1 硬规则：测试不得污染进程）。
//   * 入口函数 main() 通过 `import('./dist/index.js')` 拿到编译产物里的
//     bootstrapElectronEntry，再由后者走 `dynamic import('electron')` 加载运行时 API。
//   * 缺 dist（开发机尚未构建）时给出明确指引并 exit(1)，不抛 ENOENT 让 Electron 闪烁关掉。
'use strict';

let launched = false;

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
  return require.main === module && typeof process.versions.electron !== 'undefined';
}

if (isElectronMain()) {
  // 走顶层 fire-and-forget；内部已 try/catch + exit(1)
  main();
}

module.exports = { isElectronMain, main, __launched: () => launched };
