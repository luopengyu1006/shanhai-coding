// SPEC §9.3.3 codeintel_dependencies / codeintel_impact：
//   - dependencies: 给定文件/符号，返回谁 import 了它 / 它 import 了谁；传递闭包 + 深度限制
//   - impact: 改动影响面分析：给定符号，返回所有传递依赖方
//   - 循环依赖不死循环（visited 集合）

import { readFileSync } from 'node:fs';
import {
  err,
  ok,
  type Result,
  type Tool,
  ToolNotFoundError,
  ToolValidationError,
} from '@shanhai/contracts';
import type { IndexedSymbol, SymbolIndexer } from '@shanhai/retrieval';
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
    const i = input as Record<string, unknown>;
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
    const svc = services(ctx);
    if (!svc.indexer) return err(new ToolNotFoundError({ message: 'symbol indexer not provided' }));
    const maxDepth = input.maxDepth ?? 3;
    const maxResults = input.maxResults ?? 100;
    const direction = input.direction ?? 'both';
    let content = '';
    try {
      content = readFileSync(input.path, 'utf-8');
    } catch {
      return ok({ edges: [] });
    }
    const directImports = extractImports(content, input.path);
    const out: DependencyEdge[] = [];

    if (direction === 'imports' || direction === 'both') {
      const seen = new Set<string>();
      const stack: Array<{ path: string; depth: number }> = directImports.map((p) => ({
        path: p,
        depth: 0,
      }));
      while (stack.length > 0 && out.length < maxResults) {
        const cur = stack.shift();
        if (!cur || seen.has(cur.path) || cur.depth > maxDepth) continue;
        seen.add(cur.path);
        try {
          const nested = readFileSync(cur.path, 'utf-8');
          const nestedImports = extractImports(nested, cur.path);
          out.push({ from: input.path, to: cur.path, symbols: extractUsedSymbols(nested) });
          for (const ni of nestedImports) stack.push({ path: ni, depth: cur.depth + 1 });
        } catch {
          // ignore
        }
      }
    }
    if (direction === 'importers' || direction === 'both') {
      const importPath = input.path;
      const all: IndexedSymbol[] = [];
      const allFiles = new Set<string>();
      svc.indexer.listSymbols('p').forEach((s) => allFiles.add(s.path));
      for (const f of allFiles) {
        if (f === importPath) continue;
        try {
          const src = readFileSync(f, 'utf-8');
          if (src.includes(importPath.replace(/\\/g, '/'))) {
            const syms = extractUsedSymbols(src);
            out.push({ from: f, to: importPath, symbols: syms });
            void all;
            if (out.length >= maxResults) break;
          }
        } catch {
          // ignore
        }
      }
    }
    return ok({ edges: out.slice(0, maxResults) });
  },
};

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
    const i = input as Record<string, unknown>;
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
    const defs = svc.indexer.listSymbolsByName(
      input.symbolName,
      input.path ? { pathPrefix: input.path } : undefined,
    );
    if (defs.length === 0) return ok({ impactedFiles: [] });

    const impacted = new Map<string, { path: string; via: string[]; depth: number }>();
    for (const def of defs) {
      const seen = new Set<string>([def.path]);
      const queue: Array<{ path: string; via: string[]; depth: number }> = [
        { path: def.path, via: [def.path], depth: 0 },
      ];
      while (queue.length > 0 && impacted.size < maxResults) {
        const cur = queue.shift();
        if (!cur) break;
        if (cur.depth > 0) {
          impacted.set(cur.path, cur);
        }
        if (cur.depth >= maxDepth) continue;
        for (const f of filesImporting(cur.path)) {
          if (seen.has(f)) continue;
          seen.add(f);
          queue.push({ path: f, via: [...cur.via, f], depth: cur.depth + 1 });
        }
      }
    }
    return ok({
      impactedFiles: Array.from(impacted.values()).slice(0, maxResults),
    });
  },
};

function extractImports(source: string, fromPath: string): string[] {
  const dir = fromPath.replace(/\/[^/]*$/, '');
  const out: string[] = [];
  const re = /(?:import|from)\s+["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const spec = m[1];
    if (!spec) continue;
    if (!spec.startsWith('.')) continue;
    const resolved = resolveImport(spec, dir);
    if (resolved) out.push(resolved);
  }
  return out;
}

function resolveImport(spec: string, dir: string): string {
  const base = `${dir}/${spec}`;
  if (exists(base)) return base;
  for (const ext of ['', '.ts', '.tsx', '.js', '.jsx']) {
    const p = `${base}${ext}`;
    if (exists(p)) return p;
  }
  if (exists(`${base}/index.ts`)) return `${base}/index.ts`;
  return base;
}

function exists(p: string): boolean {
  try {
    const fs = require('node:fs') as typeof import('node:fs');
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function extractUsedSymbols(source: string): string[] {
  const out = new Set<string>();
  const re = /\b(?:import|export)\s+(?:\{([^}]+)\}|(\w+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const named = m[1] ?? m[2];
    if (!named) continue;
    if (m[1]) {
      for (const s of named.split(',').map((s) => s.trim())) out.add(s);
    } else {
      out.add(named);
    }
  }
  return [...out];
}

function filesImporting(path: string): string[] {
  const dir = path.replace(/\/[^/]*$/, '');
  const out: string[] = [];
  const fs = require('node:fs') as typeof import('node:fs');
  walkForImporters(dir, path, out, fs, new Set());
  return out;
}

function walkForImporters(
  dir: string,
  target: string,
  out: string[],
  fs: typeof import('node:fs'),
  visited: Set<string>,
): void {
  if (visited.has(dir)) return;
  visited.add(dir);
  let entries: import('node:fs').Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const ignore = new Set(['node_modules', 'dist', '.git']);
  for (const e of entries) {
    if (ignore.has(e.name)) continue;
    const full = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      walkForImporters(full, target, out, fs, visited);
    } else if (e.isFile() && /\.(ts|tsx|js|jsx)$/.test(e.name)) {
      try {
        const src = fs.readFileSync(full, 'utf-8');
        if (src.includes(target) && hasImportShape(src, target)) {
          out.push(full);
        }
      } catch {
        // ignore
      }
    }
  }
}

function hasImportShape(src: string, target: string): boolean {
  const re = /from\s+['"]\.\.?\/[^'"]*['"]/;
  return re.test(src) && src.includes(target.replace(/\\/g, '/'));
}
