// SPEC §9.3.3 codeintel_dependencies / codeintel_impact：
//   - dependencies: 给定文件/符号，返回谁 import 了它 / 它 import 了谁；传递闭包 + 深度限制
//   - impact: 改动影响面分析：给定符号，返回所有传递依赖方
//   - 循环依赖不死循环（visited 集合）

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import {
  err,
  ok,
  type Result,
  type Tool,
  ToolNotFoundError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import type { SymbolIndexer } from '@shanhai/retrieval';
import { makeManifest } from './manifest.ts';

export interface CodeintelDependenciesInput {
  path: string;
  direction?: 'imports' | 'importers' | 'both';
  maxDepth?: number;
  maxResults?: number;
}

export interface DependencyEdge {
  from: string;
  to: string;
  symbols: string[];
}

export interface CodeintelDependenciesOutput {
  edges: DependencyEdge[];
}

export interface CodeintelImpactInput {
  symbolName: string;
  path?: string;
  maxDepth?: number;
  maxResults?: number;
}

export interface CodeintelImpactOutput {
  impactedFiles: Array<{ path: string; via: string[]; depth: number }>;
}

function services(ctx: { services: unknown }): { indexer?: SymbolIndexer; workspaceRoot?: string } {
  return (ctx.services ?? {}) as { indexer?: SymbolIndexer; workspaceRoot?: string };
}

export const codeintelDependenciesTool: Tool<
  CodeintelDependenciesInput,
  CodeintelDependenciesOutput
> = {
  manifest: makeManifest({
    name: 'codeintel_dependencies',
    title: 'Code Dependencies',
    description: '查询文件/符号的依赖图（谁 import 它 / 它 import 谁），传递闭包。',
    whenToUse: '修改前评估依赖影响',
    whenNotToUse: '简单引用 grep codeintel_references 即可',
    permission: 'read',
    stages: ['explore', 'implement'],
    tags: ['codeintel'],
    concurrencySafe: true,
    cost: { tier: 'medium' },
    schema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        direction: { type: 'string', enum: ['imports', 'importers', 'both'] },
        maxDepth: { type: 'number' },
        maxResults: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    return ok({
      path: i['path'],
      direction: (i['direction'] as CodeintelDependenciesInput['direction']) ?? 'both',
      ...(i['maxDepth'] !== undefined ? { maxDepth: i['maxDepth'] as number } : {}),
      ...(i['maxResults'] !== undefined ? { maxResults: i['maxResults'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<CodeintelDependenciesOutput>> {
    // 依赖图完全基于文件扫描，不需要符号索引；之前误判为必须 indexer，
    //   导致 codeintel_dependencies 在没有索引服务时无谓失败。
    const maxDepth = input.maxDepth ?? 3;
    const maxResults = input.maxResults ?? 100;
    const direction = input.direction ?? 'both';
    let content = '';
    try {
      content = readFileSync(input.path, 'utf-8');
    } catch {
      return ok({ edges: [] });
    }
    const out: DependencyEdge[] = [];

    if (direction === 'imports' || direction === 'both') {
      collectForwardEdges(
        input.path,
        extractImports(content, input.path),
        maxDepth,
        maxResults,
        out,
      );
    }
    if (direction === 'importers' || direction === 'both') {
      // 不能依赖符号索引枚举文件：indexAll 未必已执行过；直接按工作区源文件扫反向依赖
      const root = ctx.workspaceRoot || dirname(input.path);
      collectBackwardEdges(input.path, root, maxResults, out);
    }
    return ok({ edges: out.slice(0, maxResults) });
  },
};

// 正向依赖：从入口文件的直接 import 出发做 BFS，深度受 maxDepth 限制，
// visited 集合保证循环依赖不会死循环。
function collectForwardEdges(
  entryPath: string,
  directImports: string[],
  maxDepth: number,
  maxResults: number,
  out: DependencyEdge[],
): void {
  const seen = new Set<string>();
  const stack: Array<{ path: string; from: string; depth: number }> = directImports.map((p) => ({
    path: p,
    from: entryPath,
    depth: 0,
  }));
  while (stack.length > 0 && out.length < maxResults) {
    const cur = stack.shift();
    if (!cur || cur.depth > maxDepth) continue;
    const key = normalizePath(cur.path);
    if (seen.has(key)) continue;
    seen.add(key);
    const nested = readSource(cur.path);
    if (nested === null) continue;
    out.push({ from: cur.from, to: cur.path, symbols: extractUsedSymbols(nested) });
    for (const ni of extractImports(nested, cur.path)) {
      stack.push({ path: ni, from: cur.path, depth: cur.depth + 1 });
    }
  }
}

// 反向依赖：扫描工作区源文件，凡 import 了 entryPath 者产出一条 f → entryPath 边。
function collectBackwardEdges(
  entryPath: string,
  root: string,
  maxResults: number,
  out: DependencyEdge[],
): void {
  for (const f of findImporters(entryPath, root)) {
    if (out.length >= maxResults) break;
    out.push({ from: f, to: entryPath, symbols: extractUsedSymbols(readSource(f) ?? '') });
  }
}

export const codeintelImpactTool: Tool<CodeintelImpactInput, CodeintelImpactOutput> = {
  manifest: makeManifest({
    name: 'codeintel_impact',
    title: 'Change Impact',
    description: '改动影响面分析：给定符号，返回所有传递依赖方。',
    whenToUse: '重构前评估 blast radius',
    permission: 'read',
    stages: ['implement', 'verify'],
    tags: ['codeintel'],
    concurrencySafe: true,
    cost: { tier: 'medium' },
    schema: {
      type: 'object',
      required: ['symbolName'],
      properties: {
        symbolName: { type: 'string' },
        path: { type: 'string' },
        maxDepth: { type: 'number' },
        maxResults: { type: 'number' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['symbolName'] !== 'string')
      return err(new ToolValidationError({ message: 'symbolName required' }));
    return ok({
      symbolName: i['symbolName'],
      ...(i['path'] !== undefined ? { path: i['path'] as string } : {}),
      ...(i['maxDepth'] !== undefined ? { maxDepth: i['maxDepth'] as number } : {}),
      ...(i['maxResults'] !== undefined ? { maxResults: i['maxResults'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<CodeintelImpactOutput>> {
    const svc = services(ctx);
    if (!svc.indexer) return err(new ToolNotFoundError({ message: 'symbol indexer not provided' }));
    const maxDepth = input.maxDepth ?? 5;
    const maxResults = input.maxResults ?? 100;
    let filter: { pathPrefix: string } | undefined;
    if (input.path) {
      const target = isAbsolute(input.path) ? input.path : resolve(ctx.workspaceRoot, input.path);
      await svc.indexer.indexPath(target, { maxFiles: 2000 });
      try {
        filter = { pathPrefix: statSync(target).isDirectory() ? `${target}${sep}` : target };
      } catch {
        filter = { pathPrefix: target };
      }
    } else {
      await svc.indexer.ensureWorkspaceIndexed();
    }
    const defs = svc.indexer.listSymbolsByName(input.symbolName, filter);
    if (defs.length === 0) return ok({ impactedFiles: [] });

    const impacted = new Map<string, { path: string; via: string[]; depth: number }>();
    for (const def of defs) {
      const root = ctx.workspaceRoot || dirname(def.path);
      collectImpactedFiles(def.path, root, maxDepth, maxResults, impacted);
    }
    return ok({
      impactedFiles: Array.from(impacted.values()).slice(0, maxResults),
    });
  },
};

// 从单个定义点出发反向 BFS：depth 0 是定义文件自身（不计入影响面），
// 其后每一层都是「import 了上一层某个文件」的传递依赖方。
function collectImpactedFiles(
  defPath: string,
  root: string,
  maxDepth: number,
  maxResults: number,
  impacted: Map<string, { path: string; via: string[]; depth: number }>,
): void {
  const seen = new Set<string>([normalizePath(defPath)]);
  const queue: Array<{ path: string; via: string[]; depth: number }> = [
    { path: defPath, via: [defPath], depth: 0 },
  ];
  while (queue.length > 0 && impacted.size < maxResults) {
    const cur = queue.shift();
    if (!cur) break;
    if (cur.depth > 0) {
      impacted.set(normalizePath(cur.path), cur);
    }
    if (cur.depth >= maxDepth) continue;
    for (const f of findImporters(cur.path, root)) {
      const key = normalizePath(f);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ path: f, via: [...cur.via, f], depth: cur.depth + 1 });
    }
  }
}

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  'out',
  '.next',
  '.cache',
  'coverage',
]);
const SOURCE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const MAX_SCAN_DEPTH = 8;

// 路径一律经 resolve 归一（Windows 下为反斜杠 + 盘符大写），比较时再按平台忽略大小写。
function normalizePath(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function samePath(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

function readSource(file: string): string | null {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

function extractImports(source: string, fromPath: string): string[] {
  const out: string[] = [];
  // 每次新建正则：带 g 的模块级正则会因 lastIndex 残留而漏匹配
  const re = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g;
  for (const m of source.matchAll(re)) {
    const spec = m[1];
    if (!spec?.startsWith('.')) continue;
    const resolved = resolveImport(spec, fromPath);
    if (resolved) out.push(resolved);
  }
  return out;
}

// 相对 import 说明符 → 磁盘上的真实文件；定位不到时返回 null（避免产出悬空依赖边）
function resolveImport(spec: string, fromPath: string): string | null {
  const base = resolve(dirname(fromPath), spec);
  if (existsFile(base)) return base;
  for (const ext of RESOLVE_EXTENSIONS) {
    if (existsFile(`${base}${ext}`)) return `${base}${ext}`;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const indexFile = resolve(base, `index${ext}`);
    if (existsFile(indexFile)) return indexFile;
  }
  return null;
}

function existsFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function collectSourceFiles(dir: string, out: string[], depth = 0): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
    const full = resolve(dir, e.name);
    if (e.isDirectory()) collectSourceFiles(full, out, depth + 1);
    else if (e.isFile() && SOURCE_FILE_RE.test(e.name)) out.push(full);
  }
}

// 反向依赖：扫描 root 下所有源文件，凡其相对 import 解析后指向 target 者即为 importer
function findImporters(target: string, root: string): string[] {
  const files: string[] = [];
  collectSourceFiles(root, files);
  const out: string[] = [];
  for (const f of files) {
    if (samePath(f, target)) continue;
    const src = readSource(f);
    if (src === null) continue;
    if (extractImports(src, f).some((p) => samePath(p, target))) out.push(f);
  }
  return out;
}

function extractUsedSymbols(source: string): string[] {
  const out = new Set<string>();
  const re = /\b(?:import|export)\s+(?:\{([^}]+)\}|(\w+))/g;
  for (const m of source.matchAll(re)) {
    const named = m[1] ?? m[2];
    if (!named) continue;
    if (m[1]) {
      for (const s of named.split(',').map((x) => x.trim())) out.add(s);
    } else {
      out.add(named);
    }
  }
  return [...out];
}
