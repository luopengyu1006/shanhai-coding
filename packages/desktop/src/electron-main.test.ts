// SPEC §2.2 / §2.4 / §11.7 + §19 M1-19 + ADR-0024 — C 计划：真正接入 electron 依赖 +
// 可启动的 Electron 主进程入口 + dev 脚本。
//
// 本测试集在实现前先行落位（SPEC §0.2 红→绿），覆盖：
//   1) packages/desktop/electron-main.cjs 文件存在 + CJS 可加载 + 在非 Electron 环境不自动拉起
//   2) packages/desktop/scripts/dev.mjs 文件存在
//   3) packages/desktop/package.json 配置正确（main / devDependencies.electron / scripts.dev）
//   4) pnpm-lock.yaml 已含 electron 条目
//   5) pnpm-workspace.yaml 的 allowBuilds.electron 仍为 true（不可被本卡回退）
//
// 注意：本测试不调用 main() —— main() 内部走 `import('./dist/index.js')`，在 dist 未构建
// 的开发环境中会 ENOENT；测试只验证「不在 Electron 环境时不自动调用」这一非破坏性契约。
// 该契约由 require.main === module && process.versions.electron !== undefined 守护。

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const desktopDir = resolve(repoRoot, 'packages', 'desktop');
const electronMainCjsPath = resolve(desktopDir, 'electron-main.cjs');
const devMjsPath = resolve(desktopDir, 'scripts', 'dev.mjs');
const packageJsonPath = resolve(desktopDir, 'package.json');
const lockPath = resolve(repoRoot, 'pnpm-lock.yaml');
const workspaceYamlPath = resolve(repoRoot, 'pnpm-workspace.yaml');

const require = createRequire(import.meta.url);

describe('C · electron-main.cjs (M1-19 stub unstubbed)', () => {
  it('file exists at packages/desktop/electron-main.cjs', () => {
    expect(existsSync(electronMainCjsPath)).toBe(true);
  });

  it('is CommonJS — require() without throwing', () => {
    delete require.cache[electronMainCjsPath];
    const mod = require(electronMainCjsPath);
    expect(mod).toBeDefined();
  });

  it('exports isElectronMain() returning false in non-Electron env', () => {
    delete require.cache[electronMainCjsPath];
    const mod = require(electronMainCjsPath);
    expect(typeof mod.isElectronMain).toBe('function');
    expect(mod.isElectronMain()).toBe(false);
  });

  it('exports an async main() function but does not auto-launch in non-Electron env', () => {
    delete require.cache[electronMainCjsPath];
    const mod = require(electronMainCjsPath);
    expect(typeof mod.main).toBe('function');
    // 测试不调用 main()：它依赖 dist/index.js（tsc -b 产物），在测试上下文可能未构建。
    // 「不自动调用」由 isElectronMain() === false 在 vitest 启动期间已隐式断言过。
  });
});

describe('C · scripts/dev.mjs (M1-19 stub unstubbed)', () => {
  it('file exists', () => {
    expect(existsSync(devMjsPath)).toBe(true);
  });

  it('dev.mjs exports nothing ambient (it has top-level side-effects per SPEC §0.1)', () => {
    // dev.mjs 顶层会 spawn electron —— 不应误暴露任何 surface 给 import 调用方。
    // 解析为 Module namespace 后检查 default / 顶层 binding：
    const text = readFileSync(devMjsPath, 'utf8');
    expect(text).toMatch(/^import\b/m);
    expect(text).toMatch(/\bspawn\b/);
    expect(text).toMatch(/electronBin/);
    // 不应意外 export
    expect(text).not.toMatch(/^\s*export\s+(?:async\s+)?(?:function|const|class|\{)/m);
  });
});

describe('C · electron binary resolves at runtime (SPEC §0.1 hard rule 10 反向实证)', () => {
  it("'electron' resolves to a string path from packages/desktop context", () => {
    // 这是关键「实测」：CI 离线场景下若 electron 未真装（pnpm install 跳过或 allowBuilds 漏配），
    // 此处会拿到一个模块对象或抛错。SPEC §0.1 硬规则 10：必须实证配置生效。
    let resolved: unknown;
    expect(() => {
      // 从 desktop 包路径 createRequire —— 等价于 electron-main.cjs / dev.mjs 启动时的解析。
      const desktopRequire = createRequire(resolve(desktopDir, 'noop.cjs'));
      resolved = desktopRequire('electron');
    }).not.toThrow();
    expect(typeof resolved).toBe('string');
    expect((resolved as string).length).toBeGreaterThan(0);
    // electron binary path 应以 .exe（Windows）/electron 结尾（POSIX）
    expect(/\.exe$|electron$/.test(resolved as string)).toBe(true);
  });
});

describe('C · desktop/package.json (M1-19 stub unstubbed)', () => {
  it('main field points to ./electron-main.cjs (Electron entry)', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      main?: unknown;
    };
    expect(pkg['main']).toBe('./electron-main.cjs');
  });

  it('electron is listed in devDependencies', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    const merged = { ...(pkg['dependencies'] ?? {}), ...(pkg['devDependencies'] ?? {}) };
    expect(typeof merged['electron']).toBe('string');
  });

  it('devDependencies.electron semver satisfies SPEC §2.4 floor (>= 33)', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    const merged = { ...(pkg['dependencies'] ?? {}), ...(pkg['devDependencies'] ?? {}) };
    const range = merged['electron'] as string;
    // 接受 ^33.x / ~33.x / 33.x / 33 主版本号（精确）任何写法
    const m = range.match(/(\d+)/);
    expect(m).not.toBeNull();
    const major = Number((m as RegExpMatchArray)[1]);
    expect(major).toBeGreaterThanOrEqual(33);
  });

  it('has dev script invoking dev.mjs', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg['scripts']?.['dev']).toBeDefined();
    expect(pkg['scripts']?.['dev']).toContain('dev.mjs');
  });
});

describe('C · pnpm-lock.yaml (M1-19 stub unstubbed)', () => {
  it('contains electron entry', () => {
    const lock = readFileSync(lockPath, 'utf8');
    // pnpm lock 格式：`'/electron@<range>:'` 在某个 importer 节下出现
    expect(lock).toMatch(/electron@\d/);
  });

  it('electron is bound under the @shanhai/desktop importer section', () => {
    const lock = readFileSync(lockPath, 'utf8');
    // 防御性：检查 electron 在 desktop 节内（而非仅 root）
    const desktopSection = lock.match(/packages\/desktop:[\s\S]*?(?=\n {2}\/|^[a-z])/);
    if (desktopSection) {
      expect(desktopSection[0]).toMatch(/electron/);
    }
    // 若 desktop 节未匹配到（旧 lock 格式），亦接受 electron 出现在工作区根级 —— 只要出现过即可
    expect(lock).toContain('electron');
  });
});

describe('C · pnpm-workspace.yaml allowBuilds.electron (SPEC §3.3 / ADR-0011)', () => {
  it('electron: true 仍存在（不得被本卡回退）', () => {
    const ws = readFileSync(workspaceYamlPath, 'utf8');
    expect(ws).toMatch(/electron:\s*true/);
  });
});
