#!/usr/bin/env tsx

// SPEC §0.1 硬规则 10 + §M0-16 守卫断言：
//   ① 不得存在项目级 .npmrc（ADR-0007）
//   ② pnpm config list 必须含 engineStrict: true 与 nodeLinker: 'isolated'
//   ③ 全部受版本文本文件必须 UTF-8 无 BOM；除 ADR-0008 白名单扩展名外不得含 CRLF
// 三条守卫必须用 Node 实现，§3.3 明确禁止裸用 PS 5.1 Get-Content（GBK 解码使正则匹配静默失真）。

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './is-main-module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

interface GuardResult {
  name: string;
  ok: boolean;
  details: string[];
}

// 'release'：electron-builder 的安装包输出目录（win-unpacked 内含 Electron 自带的
//   LICENSES.chromium.html 等 CRLF 文件）。它已被 .gitignore 排除，但 walk() 只看
//   目录名不读 gitignore —— 不跳过会让打包后守卫恒定误报。
const IGNORE_DIRS = new Set(['node_modules', 'dist', '.git', 'tmp', 'release']);

// 守卫只管「受版本控制」的文件（守卫说明第 ③ 条原文：全部受版本文本文件）。
//   walk() 按目录名跳过 node_modules/dist 等，但仍会扫到已被 .gitignore 排除的目录
//   （打包验证产物 release-verify/、业务文档目录 工时评估/ 与 需求方案/）——
//   这些目录里有 Excel 导出的 CSV（带 BOM）与 docx，不该被编码守卫判违规。
//   用 git ls-files 取受版本文件，从根上与守卫语义对齐，也免掉逐个补 IGNORE_DIRS。
function listTrackedFiles(): string[] {
  try {
    const stdout = execFileSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout
      .split('\0')
      .filter((rel) => rel.length > 0)
      .map((rel) => resolve(ROOT, rel));
  } catch {
    // 非 git 仓库 / git 不可用 → 回退到目录遍历（保持守卫可用，不静默跳过）
    return walk(ROOT);
  }
}

// 随包二进制（MinGit / rg / 模型）落在 resources/{bin,models,native} 下，全是下载产物
//   且已被 .gitignore 排除；它们自带 CRLF 的 LICENSE.txt，不跳过会让守卫在
//   「下载过随包 git」的机器上恒定误报（与上面 release 目录同一类问题）。
const IGNORE_PATH_RE = /[\\/]resources[\\/](?:bin|models|native)(?:[\\/]|$)/;
const ALLOW_CRLF_EXTS = new Set(['.cmd', '.bat', '.ps1', '.crlf-fixture']);
const TEXT_EXTS_FOR_BOM_SCAN = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.yaml',
  '.yml',
  '.txt',
  '.css',
  '.html',
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.')) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('.')) continue;
    }
    const p = resolve(dir, entry.name);
    if (IGNORE_PATH_RE.test(p)) continue;
    if (entry.isDirectory()) {
      out.push(...walk(p));
    } else if (entry.isFile()) {
      out.push(p);
    }
  }
  return out;
}

export function guardNoNpmrc(): GuardResult {
  const p = resolve(ROOT, '.npmrc');
  return {
    name: 'no-project-npmrc',
    ok: !existsSync(p),
    details: existsSync(p) ? [`项目根 .npmrc 存在: ${p}（违反 ADR-0007）`] : [],
  };
}

export function guardPnpmConfig(): GuardResult {
  const details: string[] = [];
  let stdout = '';
  try {
    // 正确性论证：Windows 下 pnpm 是 .cmd 垫片，execFileSync 直接 spawn 会 ENOENT；
    // 而 Node >= 20.12 出于 CVE-2024-27980 又禁止无 shell 地 spawn .bat/.cmd（EINVAL）。
    // 故仅在 win32 走 shell，且参数全为静态字面量，不存在注入面。
    stdout = execFileSync('pnpm', ['config', 'list', '--json'], {
      cwd: ROOT,
      encoding: 'utf-8',
      shell: process.platform === 'win32',
    });
  } catch (e) {
    return {
      name: 'pnpm-config-effective',
      ok: false,
      details: [`pnpm config list --json 执行失败: ${(e as Error).message}`],
    };
  }

  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch (e) {
    return {
      name: 'pnpm-config-effective',
      ok: false,
      details: [`pnpm config 输出无法解析为 JSON: ${(e as Error).message}`],
    };
  }

  const engineStrict = parsed.engineStrict === true || parsed['engine-strict'] === true;
  const nodeLinker = parsed.nodeLinker === 'isolated' || parsed['node-linker'] === 'isolated';
  if (!engineStrict)
    details.push(
      `engineStrict 必须为 true（当前: ${String(parsed.engineStrict)} / ${String(parsed['engine-strict'])}）`,
    );
  if (!nodeLinker)
    details.push(
      `nodeLinker 必须为 'isolated'（当前: ${String(parsed.nodeLinker)} / ${String(parsed['node-linker'])}）`,
    );

  return { name: 'pnpm-config-effective', ok: engineStrict && nodeLinker, details };
}

export function guardEncoding(): GuardResult {
  const details: string[] = [];
  const files = listTrackedFiles();
  for (const f of files) {
    const ext = extname(f);
    const buf = readFileSync(f);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      details.push(`BOM: ${f}`);
      continue;
    }
    if (ALLOW_CRLF_EXTS.has(ext)) continue;
    if (!TEXT_EXTS_FOR_BOM_SCAN.has(ext)) continue;
    let hasCr = false;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0d) {
        hasCr = true;
        break;
      }
    }
    if (hasCr) details.push(`CRLF: ${f}`);
  }
  return { name: 'utf8-no-bom-no-crlf', ok: details.length === 0, details };
}

export interface AllGuards {
  noNpmrc: GuardResult;
  pnpmConfig: GuardResult;
  encoding: GuardResult;
  overall: { ok: boolean; failed: string[] };
}

export function runAllGuards(): AllGuards {
  const noNpmrc = guardNoNpmrc();
  const pnpmConfig = guardPnpmConfig();
  const encoding = guardEncoding();
  const failed = [noNpmrc, pnpmConfig, encoding].filter((g) => !g.ok).map((g) => g.name);
  return {
    noNpmrc,
    pnpmConfig,
    encoding,
    overall: { ok: failed.length === 0, failed },
  };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const result = runAllGuards();
  for (const g of [result.noNpmrc, result.pnpmConfig, result.encoding]) {
    for (const d of g.details) {
      console.error(`[${g.name}] ${d}`);
    }
  }
  process.exit(result.overall.ok ? 0 : 1);
}
