// SPEC §9.3.3 代码智能工具：codeintel_symbols / codeintel_definition / codeintel_references
// 通过 ctx.services.codeintel 调用（注入式），M2 提供基于 indexer + 文件扫描的最小实现

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import {
  err,
  ok,
  type Result,
  type Tool,
  ToolNotFoundError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import type { IndexedSymbol, SymbolIndexer } from '@shanhai/retrieval';
import { makeManifest, mkToolError, withToolError } from './manifest.ts';

export interface CodeintelSymbolsInput {
  path: string;
  kind?: 'function' | 'class' | 'method' | 'variable' | 'interface' | 'type' | 'enum' | 'const';
}

export interface CodeintelSymbolsOutput {
  symbols: Array<{
    name: string;
    kind: string;
    container: string | null;
    startLine: number;
    endLine: number;
    signature: string;
  }>;
  meta?: { indexedFiles: number; truncated: boolean };
}

export interface CodeintelDefinitionInput {
  symbolName: string;
  path?: string;
}

export interface CodeintelDefinitionOutput {
  definitions: Array<{ path: string; name: string; line: number; signature: string }>;
}

export interface CodeintelReferencesInput {
  symbolName: string;
  path?: string;
  maxResults?: number;
}

export interface CodeintelReferencesOutput {
  references: Array<{ path: string; line: number; column: number; text: string }>;
}

interface CodeintelServices {
  indexer?: SymbolIndexer;
  workspaceRoot?: string;
}

function services(ctx: { services: unknown }): CodeintelServices {
  return (ctx.services ?? {}) as CodeintelServices;
}

function indexerUnavailable(toolName: string): Result<never> {
  return err(
    withToolError(
      new ToolNotFoundError({ message: 'symbol indexer not provided' }),
      mkToolError({
        toolErrorCode: 'service_unavailable',
        message: `${toolName} requires the symbol indexer, which is not assembled in this runtime`,
        retryable: false,
        nextAction: 'Use grep / read_file instead, or ask the user to enable codeintel services',
        details: { requiredCapability: 'indexer' },
      }),
    ),
  );
}

/** 统一把相对路径按 workspaceRoot 解析，并用 realpath 消除 Windows 大小写 / 短路径差异。 */
function resolveTarget(inputPath: string, workspaceRoot: string): string {
  const absolute = isAbsolute(inputPath) ? inputPath : resolve(workspaceRoot, inputPath);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function pathPrefixOf(target: string): string {
  try {
    if (statSync(target).isDirectory() && !target.endsWith(sep)) return `${target}${sep}`;
  } catch {
    // 不存在时按原样做前缀
  }
  return target;
}

export const codeintelSymbolsTool: Tool<CodeintelSymbolsInput, CodeintelSymbolsOutput> = {
  manifest: makeManifest({
    name: 'codeintel_symbols',
    title: 'List Symbols',
    description:
      '列出指定文件或目录的符号（函数/类/方法/接口/类型等）。首次调用会按需建立该路径的符号索引（最多 2000 个文件，meta.truncated 表示是否截断）。path 可以是文件或目录，相对路径按 workspaceRoot 解析。',
    whenToUse: '探索陌生代码库时快速了解结构',
    whenNotToUse: '全文搜索用 retrieval_search，纯文本搜索用 grep',
    permission: 'read',
    stages: ['explore'],
    tags: ['codeintel'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string' }, kind: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['path'] !== 'string')
      return err(new ToolValidationError({ message: 'path required' }));
    return {
      ok: true,
      value: {
        path: i['path'] as string,
        ...(typeof i['kind'] === 'string'
          ? { kind: i['kind'] as CodeintelSymbolsInput['kind'] }
          : {}),
      },
    } as Result<CodeintelSymbolsInput>;
  },
  async execute(input, ctx): Promise<Result<CodeintelSymbolsOutput>> {
    const svc = services(ctx);
    if (!svc.indexer) return indexerUnavailable('codeintel_symbols');

    const workspaceRoot = svc.workspaceRoot ?? ctx.workspaceRoot;
    const target = resolveTarget(input.path, workspaceRoot);
    if (!existsSync(target)) {
      return err(
        withToolError(
          new ToolNotFoundError({ message: `path not found: ${input.path}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `path not found: ${input.path}`,
            retryable: false,
            nextAction: 'Use list_dir / glob to verify the path, then retry',
            suggestedTool: 'list_dir',
          }),
        ),
      );
    }

    // 按需索引调用方关心的子树：第一次调用会建索引，后续走 fileCache 增量。
    const indexed = await svc.indexer.indexPath(target, { maxFiles: 2000 });
    const filter = input.kind ? { kind: input.kind } : undefined;
    const syms = svc.indexer.listSymbolsByPathPrefix(pathPrefixOf(target), filter);
    return ok({
      symbols: syms.map((s) => ({
        name: s.name,
        kind: s.kind,
        container: s.container,
        startLine: s.startLine,
        endLine: s.endLine,
        signature: s.signature,
      })),
      meta: { indexedFiles: indexed.filesIndexed, truncated: indexed.truncated },
    });
  },
};

export const codeintelDefinitionTool: Tool<CodeintelDefinitionInput, CodeintelDefinitionOutput> = {
  manifest: makeManifest({
    name: 'codeintel_definition',
    title: 'Symbol Definition',
    description: '跳转到符号的定义位置（基于符号索引）。',
    whenToUse: '已知符号名想找定义',
    whenNotToUse: '已知路径请直接 read_file',
    permission: 'read',
    stages: ['explore'],
    tags: ['codeintel'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['symbolName'],
      properties: { symbolName: { type: 'string' }, path: { type: 'string' } },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = unpackRawArgs(input) as Record<string, unknown>;
    if (typeof i['symbolName'] !== 'string')
      return err(new ToolValidationError({ message: 'symbolName required' }));
    return {
      ok: true,
      value: {
        symbolName: i['symbolName'] as string,
        ...(typeof i['path'] === 'string' ? { path: i['path'] as string } : {}),
      },
    };
  },
  async execute(input, ctx): Promise<Result<CodeintelDefinitionOutput>> {
    const svc = services(ctx);
    if (!svc.indexer) return indexerUnavailable('codeintel_definition');

    const workspaceRoot = svc.workspaceRoot ?? ctx.workspaceRoot;
    let filter: { pathPrefix: string } | undefined;
    if (input.path) {
      const target = resolveTarget(input.path, workspaceRoot);
      if (!existsSync(target)) {
        return err(
          withToolError(
            new ToolNotFoundError({ message: `path not found: ${input.path}` }),
            mkToolError({
              toolErrorCode: 'resource_not_found',
              message: `path not found: ${input.path}`,
              retryable: false,
              nextAction: 'Use list_dir / glob to verify the path, then retry',
              suggestedTool: 'list_dir',
            }),
          ),
        );
      }
      await svc.indexer.indexPath(target, { maxFiles: 2000 });
      filter = { pathPrefix: pathPrefixOf(target) };
    } else {
      // 没有路径约束时按需建立一次工作区索引（带上限，避免扫穿大仓库）。
      await svc.indexer.ensureWorkspaceIndexed();
    }

    const all = svc.indexer.listSymbolsByName(input.symbolName, filter);
    return ok({
      definitions: all.map((s: IndexedSymbol) => ({
        path: s.path,
        name: s.name,
        line: s.startLine,
        signature: s.signature,
      })),
    });
  },
};

export const codeintelReferencesTool: Tool<CodeintelReferencesInput, CodeintelReferencesOutput> = {
  manifest: makeManifest({
    name: 'codeintel_references',
    title: 'Symbol References',
    description: '查找符号的引用点（grep 风格，可选路径前缀）。',
    whenToUse: '重构前评估影响面',
    permission: 'read',
    stages: ['explore', 'implement'],
    tags: ['codeintel'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    schema: {
      type: 'object',
      required: ['symbolName'],
      properties: {
        symbolName: { type: 'string' },
        path: { type: 'string' },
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
      ...(i['maxResults'] !== undefined ? { maxResults: i['maxResults'] as number } : {}),
    });
  },
  async execute(input, ctx): Promise<Result<CodeintelReferencesOutput>> {
    const svc = services(ctx);
    const max = input.maxResults ?? 50;
    const baseDir = input.path
      ? isAbsolute(input.path)
        ? input.path
        : resolve(svc.workspaceRoot ?? ctx.workspaceRoot, input.path)
      : (svc.workspaceRoot ?? ctx.workspaceRoot);
    if (!existsSync(baseDir)) return ok({ references: [] });

    const re = new RegExp(`\\b${escapeRegex(input.symbolName)}\\b`);
    const out: Array<{ path: string; line: number; column: number; text: string }> = [];
    walkForReferences(baseDir, re, out, max);
    return ok({ references: out.slice(0, max) });
  },
};

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REFERENCE_IGNORED_DIRS = new Set(['node_modules', 'dist', '.git']);
const REFERENCE_SOURCE_RE = /\.(ts|tsx|js|jsx|py|go|rs|java)$/;

type ReferenceHit = CodeintelReferencesOutput['references'][number];

function readDirEntries(dir: string): import('node:fs').Dirent[] {
  const { readdirSync } = require('node:fs') as typeof import('node:fs');
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function walkForReferences(dir: string, re: RegExp, out: ReferenceHit[], limit: number): void {
  if (out.length >= limit) return;
  for (const e of readDirEntries(dir)) {
    if (REFERENCE_IGNORED_DIRS.has(e.name)) continue;
    const full = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      walkForReferences(full, re, out, limit);
      continue;
    }
    if (e.isFile() && REFERENCE_SOURCE_RE.test(e.name))
      collectReferencesInFile(full, re, out, limit);
  }
}

function collectReferencesInFile(
  file: string,
  re: RegExp,
  out: ReferenceHit[],
  limit: number,
): void {
  if (out.length >= limit) return;
  let content: string;
  try {
    content = readFileSync(file, 'utf-8');
  } catch {
    return;
  }
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const m = re.exec(line);
    if (!m) continue;
    out.push({ path: file, line: i + 1, column: m.index + 1, text: line });
    if (out.length >= limit) return;
  }
}
