// SPEC §8.2 / §8.4 index_symbol 构建 + 增量更新 + 文件监听
//   符号表项目：project_key, path, name, kind, container, start_line, end_line, signature
//   增量更新：文件 mtime/sha 变化时重新抽取；删除条目 → 删除
//   文件监听：抽象 Watcher 接口（M2 不引入 chokidar）；环境问题由人类解决
//   100k 仓库：批量插入 + 索引维护

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sha256Hex } from '@shanhai/contracts';
import type { ParsedSymbol } from '../tree-sitter/parser.ts';
import { detectLanguage, extractSymbols, RegexBackend } from '../tree-sitter/parser.ts';

export interface IndexedSymbol {
  projectKey: string;
  path: string;
  name: string;
  kind: ParsedSymbol['kind'];
  container: string | null;
  startLine: number;
  endLine: number;
  signature: string;
}

export interface FileRecord {
  path: string;
  sha256: string;
  mtimeMs: number;
  language: import('../tree-sitter/parser.ts').Language;
  ignored: boolean;
}

export interface IndexWriter {
  upsertFile(rec: FileRecord): void;
  deleteSymbolsByFile(projectKey: string, path: string): void;
  insertSymbols(symbols: IndexedSymbol[]): void;
  listSymbols(
    projectKey: string,
    filter?: { name?: string; kind?: string; pathPrefix?: string },
  ): IndexedSymbol[];
  listSymbolsByName(
    name: string,
    filter?: { projectKey?: string; kind?: string; pathPrefix?: string },
  ): IndexedSymbol[];
  listSymbolsByPathPrefix(
    pathPrefix: string,
    filter?: { projectKey?: string; kind?: string },
  ): IndexedSymbol[];
  fileByHash(projectKey: string, path: string, sha256: string): boolean;
}

export interface FileWatcher {
  on(event: 'change' | 'delete', handler: (path: string) => void): void;
  close(): void;
}

export interface IndexerOptions {
  projectKey: string;
  workspaceRoot: string;
  writer: IndexWriter;
  parser?: RegexBackend;
  ignore?: string[];
  maxDepth?: number;
}

const DEFAULT_IGNORE = ['node_modules', 'dist', '.git', 'out', '.next', '.cache', 'coverage'];

export class SymbolIndexer {
  private readonly opts: Required<Omit<IndexerOptions, 'parser'>> & { parser: RegexBackend };
  private readonly fileCache = new Map<string, FileRecord>();

  constructor(opts: IndexerOptions) {
    this.opts = {
      projectKey: opts.projectKey,
      workspaceRoot: opts.workspaceRoot,
      writer: opts.writer,
      parser: opts.parser ?? new RegexBackend(),
      ignore: opts.ignore ?? DEFAULT_IGNORE,
      maxDepth: opts.maxDepth ?? 8,
    };
  }

  /** 获取已索引符号的便捷方法（codeintel 工具使用） */
  listSymbols(
    projectKey: string,
    filter?: { name?: string; kind?: string; pathPrefix?: string },
  ): IndexedSymbol[] {
    return this.opts.writer.listSymbols(projectKey, filter);
  }

  listSymbolsByName(
    name: string,
    filter?: { projectKey?: string; kind?: string; pathPrefix?: string },
  ): IndexedSymbol[] {
    return this.opts.writer.listSymbolsByName(name, filter);
  }

  listSymbolsByPathPrefix(
    pathPrefix: string,
    filter?: { projectKey?: string; kind?: string },
  ): IndexedSymbol[] {
    return this.opts.writer.listSymbolsByPathPrefix(pathPrefix, filter);
  }

  async indexAll(): Promise<{ filesIndexed: number; symbols: number }> {
    const files: string[] = [];
    this.collectFiles(this.opts.workspaceRoot, 0, files);
    let symbols = 0;
    for (const f of files) {
      symbols += await this.indexFile(f);
    }
    return { filesIndexed: files.length, symbols };
  }

  async indexFile(path: string): Promise<number> {
    if (!existsSync(path)) return 0;
    const st = statSync(path);
    if (!st.isFile()) return 0;
    if (st.size > 2 * 1024 * 1024) return 0;
    const content = readFileSync(path, 'utf-8');
    const sha = sha256Hex(content);
    const file: FileRecord = {
      path,
      sha256: sha,
      mtimeMs: st.mtimeMs,
      language: detectLanguage(path),
      ignored: false,
    };
    const prev = this.fileCache.get(path);
    if (prev && prev.sha256 === sha && prev.mtimeMs === file.mtimeMs) return 0;

    this.opts.writer.deleteSymbolsByFile(this.opts.projectKey, path);
    this.opts.writer.upsertFile(file);
    const language = file.language;
    if (language === 'unknown') {
      this.fileCache.set(path, file);
      return 0;
    }
    const syms = extractSymbols(content, language);
    const indexed: IndexedSymbol[] = syms.map((s) => ({
      projectKey: this.opts.projectKey,
      path,
      name: s.name,
      kind: s.kind,
      container: s.container,
      startLine: s.startLine,
      endLine: s.endLine,
      signature: s.signature,
    }));
    this.opts.writer.insertSymbols(indexed);
    this.fileCache.set(path, file);
    return indexed.length;
  }

  async removeFile(path: string): Promise<void> {
    this.fileCache.delete(path);
    this.opts.writer.deleteSymbolsByFile(this.opts.projectKey, path);
  }

  getCachedFile(path: string): FileRecord | undefined {
    return this.fileCache.get(path);
  }

  clearCache(): void {
    this.fileCache.clear();
  }

  private collectFiles(dir: string, depth: number, out: string[]): void {
    if (depth > this.opts.maxDepth) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const ignore = new Set(this.opts.ignore);
    for (const e of entries) {
      if (ignore.has(e.name)) continue;
      if (e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      if (e.isFile()) {
        out.push(full);
      } else if (e.isDirectory()) {
        this.collectFiles(full, depth + 1, out);
      }
    }
  }
}

export class InMemoryIndexWriter implements IndexWriter {
  private files = new Map<string, FileRecord>();
  private symbols: IndexedSymbol[] = [];

  upsertFile(rec: FileRecord): void {
    this.files.set(rec.path, rec);
  }

  deleteSymbolsByFile(projectKey: string, path: string): void {
    this.symbols = this.symbols.filter((s) => !(s.projectKey === projectKey && s.path === path));
  }

  insertSymbols(symbols: IndexedSymbol[]): void {
    this.symbols.push(...symbols);
  }

  listSymbols(
    projectKey: string,
    filter?: { name?: string; kind?: string; pathPrefix?: string },
  ): IndexedSymbol[] {
    let res = this.symbols.filter((s) => s.projectKey === projectKey);
    if (filter?.name != null) {
      const n = filter.name;
      res = res.filter((s) => s.name === n);
    }
    if (filter?.kind != null) {
      const k = filter.kind;
      res = res.filter((s) => s.kind === k);
    }
    if (filter?.pathPrefix != null) {
      const pp = filter.pathPrefix;
      res = res.filter((s) => s.path.startsWith(pp));
    }
    return res;
  }

  fileByHash(_projectKey: string, path: string, sha256: string): boolean {
    const f = this.files.get(path);
    return f?.sha256 === sha256;
  }

  listSymbolsByName(
    name: string,
    filter?: { projectKey?: string; kind?: string; pathPrefix?: string },
  ): IndexedSymbol[] {
    let res = this.symbols.filter((s) => s.name === name);
    if (filter?.projectKey != null) {
      const pk = filter.projectKey;
      res = res.filter((s) => s.projectKey === pk);
    }
    if (filter?.kind != null) {
      const k = filter.kind;
      res = res.filter((s) => s.kind === k);
    }
    if (filter?.pathPrefix != null) {
      const pp = filter.pathPrefix;
      res = res.filter((s) => s.path.startsWith(pp));
    }
    return res;
  }

  listSymbolsByPathPrefix(
    pathPrefix: string,
    filter?: { projectKey?: string; kind?: string },
  ): IndexedSymbol[] {
    let res = this.symbols.filter((s) => s.path.startsWith(pathPrefix) || s.path === pathPrefix);
    if (filter?.projectKey) res = res.filter((s) => s.projectKey === filter.projectKey);
    if (filter?.kind) res = res.filter((s) => s.kind === filter.kind);
    return res;
  }

  total(): number {
    return this.symbols.length;
  }
}

export class NoopWatcher implements FileWatcher {
  on(_event: 'change' | 'delete', _handler: (path: string) => void): void {
    void _event;
    void _handler;
  }
  close(): void {}
}

export function relativePath(root: string, path: string): string {
  return relative(root, path).replace(/\\/g, '/');
}
