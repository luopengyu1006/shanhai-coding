#!/usr/bin/env tsx

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './is-main-module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

const ALLOWED_DEPS: Record<string, readonly string[]> = {
  contracts: [],
  config: ['contracts'],
  telemetry: ['contracts', 'providers'],
  storage: ['contracts'],
  guard: ['contracts'],
  retrieval: ['contracts', 'storage'],
  providers: ['contracts'],
  plugins: ['contracts'],
  // §3.2 同层依赖图：tools-builtin 与 desktop 同层（都是面向用户的工具/UI 装配层），
  //  允许依赖 storage（用于接真 WorkingMemory / EventStore 等持久化基元，
  //  ADR-0019 接真 todo_write / scratchpad_write 即此例）。
  // 不允许反向依赖（任何包不得依赖 tools-builtin）；见 ADR-0015 同层规则。
  'tools-builtin': ['contracts', 'storage', 'guard', 'retrieval'],
  kernel: [
    'contracts',
    'config',
    'storage',
    'guard',
    'providers',
    'retrieval',
    'tools-builtin',
    'telemetry',
  ],
  // §remote-v1：飞书远程控制层（app 层）—— 只依赖契约 / 持久化 / 内核，
  //   不依赖 electron / desktop，desktop 与 CLI daemon 都能复用。
  remote: ['contracts', 'storage', 'kernel', 'guard'],
  // F-2 / ADR-0026：CLI 与 desktop 同为 app 层（headless vs GUI）；F-2 后 shanhai run 真接
  //   runtime bootstrapRuntime（已在 kernel），需 providers / retrieval / storage / tools-builtin
  //   在 Node ESM 解析时直连；与 desktop 获相同的 allowed deps（不再受「cli 只看 contracts」早期 M5-13 约束）。
  // H-1 / ADR-0028：新增 `plugins` 依赖 —— `shanhai mcp` 子命令组走 McpBridge（§9.5 / §19 M4-01~03）。
  cli: [
    'contracts',
    'storage',
    'guard',
    'kernel',
    'providers',
    'remote',
    'retrieval',
    'tools-builtin',
    'plugins',
  ],
  desktop: [
    'contracts',
    'storage',
    'guard',
    'kernel',
    'plugins',
    'providers',
    'remote',
    'retrieval',
    'tools-builtin',
    // §C+.6 / v1.83：renderer App session.list / session.open / session.send 等经 desktop IPC
    //   bridge 转发到 @shanhai/cli 的 @shanhai/session-history.service 实现（keep CLI 装配面单一）。
    //   之前未在 ALLOWED_DEPS 登记，v1.88 commit `b91f5ff` / `8f96211` 引入的 desktop → cli 引用未同步白名单。
    'cli',
  ],
  renderer: ['contracts'],
  // Browser Host 是独立 MCP 子进程：只依赖外部 SDK，不依赖任何 @shanhai 包，
  //   以免把主进程/内核依赖带进浏览器进程，破坏进程隔离边界。
  'browser-agent': [],
  // ADR-0015（QQ-0005(b) 裁决）：eval 是顶层评测基建项目，允许依赖其装配所需的任意内部包
  //   browser-agent：M4-13-f 浏览器闭环 eval 需要 BrowserHost / ProgramCacheStore / MemoryStore
  //   在真实 Chrome 上度量「二次任务零 LLM」指标（ADR-0090 后续增量 6）。
  eval: ['contracts', 'kernel', 'providers', 'storage', 'tools-builtin', 'browser-agent'],
};

interface PackageInfo {
  name: string;
  dir: string;
  pkgJsonPath: string;
  tsconfigPath: string;
  pkgDeps: Set<string>;
  tsRefs: Set<string>;
  imports: Set<string>;
}

interface Violation {
  pkg: string;
  kind: 'import' | 'ts-ref' | 'pkg-dep';
  message: string;
}

function findFiles(dir: string, ext: readonly string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.'))
      continue;
    const p = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findFiles(p, ext));
    } else if (ext.some((e) => entry.name.endsWith(e))) {
      out.push(p);
    }
  }
  return out;
}

function parsePkgDeps(pkgJsonPath: string): Set<string> {
  const deps = new Set<string>();
  if (!existsSync(pkgJsonPath)) return deps;
  const data = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  // 同时认 dependencies 与 devDependencies：workspace 包在打包时被内联进主进程单文件，
  // 因而 @shanhai/desktop 把它们放在 devDependencies（生产依赖图只留 better-sqlite3）。
  // 校验意图不变——「导入了就必须声明」，只是声明位置允许两处之一。
  for (const name of [
    ...Object.keys(data.dependencies ?? {}),
    ...Object.keys(data.devDependencies ?? {}),
  ]) {
    if (name.startsWith('@shanhai/')) {
      deps.add(name.slice('@shanhai/'.length));
    }
  }
  return deps;
}

function parseTsRefs(tsconfigPath: string): Set<string> {
  const refs = new Set<string>();
  if (!existsSync(tsconfigPath)) return refs;
  const data = JSON.parse(readFileSync(tsconfigPath, 'utf-8')) as {
    references?: Array<{ path: string }>;
  };
  for (const ref of data.references ?? []) {
    const segments = ref.path.split('/').filter((s) => s && s !== '..');
    const last = segments[segments.length - 1];
    if (last) refs.add(last);
  }
  return refs;
}

function extractShanhaiImports(file: string): string[] {
  const content = readFileSync(file, 'utf-8');
  const re = /from\s+['"](@shanhai\/[^'"]+)['"]/g;
  const out: string[] = [];
  for (const m of content.matchAll(re)) {
    const dep = m[1];
    if (dep === undefined) continue;
    // §3.2 / ADR-0074 谱系：顶级包名归一化，让 subpath import（@shanhai/contracts/utils/sha256）
    //   不被误判为「import 的一个新包」。判定对象 = 包（contracts/storage/...），不是子路径。
    const withoutPrefix = dep.slice('@shanhai/'.length);
    const topLevel = withoutPrefix.split('/')[0];
    if (topLevel !== undefined && topLevel.length > 0) out.push(topLevel);
  }
  return out;
}

function discoverPackages(): PackageInfo[] {
  const packages: PackageInfo[] = [];

  const pkgsDir = resolve(ROOT, 'packages');
  if (existsSync(pkgsDir)) {
    for (const name of readdirSync(pkgsDir)) {
      const dir = resolve(pkgsDir, name);
      const pkgJsonPath = resolve(dir, 'package.json');
      if (!existsSync(pkgJsonPath)) continue;
      packages.push({
        name,
        dir,
        pkgJsonPath,
        tsconfigPath: resolve(dir, 'tsconfig.json'),
        pkgDeps: parsePkgDeps(pkgJsonPath),
        tsRefs: parseTsRefs(resolve(dir, 'tsconfig.json')),
        imports: new Set(),
      });
    }
  }

  const rendererDir = resolve(ROOT, 'apps', 'renderer');
  if (existsSync(resolve(rendererDir, 'package.json'))) {
    packages.push({
      name: 'renderer',
      dir: rendererDir,
      pkgJsonPath: resolve(rendererDir, 'package.json'),
      tsconfigPath: resolve(rendererDir, 'tsconfig.json'),
      pkgDeps: parsePkgDeps(resolve(rendererDir, 'package.json')),
      tsRefs: parseTsRefs(resolve(rendererDir, 'tsconfig.json')),
      imports: new Set(),
    });
  }

  const evalDir = resolve(ROOT, 'eval');
  if (existsSync(resolve(evalDir, 'package.json'))) {
    packages.push({
      name: 'eval',
      dir: evalDir,
      pkgJsonPath: resolve(evalDir, 'package.json'),
      tsconfigPath: resolve(evalDir, 'tsconfig.json'),
      pkgDeps: parsePkgDeps(resolve(evalDir, 'package.json')),
      tsRefs: parseTsRefs(resolve(evalDir, 'tsconfig.json')),
      imports: new Set(),
    });
  }

  return packages;
}

function collectImports(packages: PackageInfo[]): void {
  for (const pkg of packages) {
    const files = findFiles(resolve(pkg.dir, 'src'), ['.ts', '.tsx']);
    for (const f of files) {
      for (const dep of extractShanhaiImports(f)) {
        pkg.imports.add(dep);
      }
    }
  }
}

function checkImportViolations(packages: PackageInfo[]): Violation[] {
  const violations: Violation[] = [];
  for (const pkg of packages) {
    const allowed = new Set(ALLOWED_DEPS[pkg.name] ?? []);
    for (const dep of pkg.imports) {
      if (!allowed.has(dep)) {
        violations.push({
          pkg: pkg.name,
          kind: 'import',
          message: `forbidden import '@shanhai/${dep}'; allowed: [${[...allowed].join(', ') || '(none)'}]`,
        });
      }
    }
  }
  return violations;
}

function checkTsRefViolations(packages: PackageInfo[]): Violation[] {
  const violations: Violation[] = [];
  for (const pkg of packages) {
    for (const dep of pkg.imports) {
      if (!pkg.tsRefs.has(dep)) {
        violations.push({
          pkg: pkg.name,
          kind: 'ts-ref',
          message: `tsconfig.json missing reference '../${dep}' (imported but not declared in references)`,
        });
      }
    }
  }
  return violations;
}

function checkPkgDepViolations(packages: PackageInfo[]): Violation[] {
  const violations: Violation[] = [];
  for (const pkg of packages) {
    for (const dep of pkg.imports) {
      if (!pkg.pkgDeps.has(dep)) {
        violations.push({
          pkg: pkg.name,
          kind: 'pkg-dep',
          message: `package.json missing dependency '@shanhai/${dep}' (imported but not declared)`,
        });
      }
    }
  }
  return violations;
}

// 违规顺序契约：import → ts-ref → pkg-dep，各类内按包发现顺序（check-boundaries.test.ts 棘轮基线依赖稳定输出）
function checkBoundaries(): Violation[] {
  const packages = discoverPackages();
  collectImports(packages);
  return [
    ...checkImportViolations(packages),
    ...checkTsRefViolations(packages),
    ...checkPkgDepViolations(packages),
  ];
}

export { ALLOWED_DEPS, checkBoundaries, discoverPackages };

if (isMainModule(import.meta.url, process.argv[1])) {
  const violations = checkBoundaries();
  if (violations.length === 0) {
    process.exit(0);
  }
  for (const v of violations) {
    console.error(`[${v.kind}] ${v.pkg}: ${v.message}`);
  }
  process.exit(1);
}
