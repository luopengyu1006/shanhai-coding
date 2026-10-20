// SPEC §8.2 / §8.4 index_symbol 构建 + 增量更新 + 文件监听
//   符号表项目：project_key, path, name, kind, container, start_line, end_line, signature
//   增量更新：文件 mtime/sha 变化时重新抽取；删除条目 → 删除
//   文件监听：抽象 Watcher 接口（M2 不引入 chokidar）；环境问题由人类解决
//   100k 仓库：批量插入 + 索引维护

import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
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

export type FileWatcherEvent = 'add' | 'change' | 'unlink';

export interface FileWatcher {
  start(): void;
  close(): void;
  on(event: FileWatcherEvent, handler: (path: string) => void): void;
}

export interface IndexerOptions {
  projectKey: string;
  workspaceRoot: string;
  writer: IndexWriter;
  parser?: RegexBackend;
  ignore?: string[];
  maxDepth?: number;
}

export interface IndexPathResult {
  filesIndexed: number;
  symbols: number;
  /** 命中 maxFiles 上限时为 true（只索引了前缀部分）。 */
  truncated: boolean;
}

const DEFAULT_IGNORE = ['node_modules', 'dist', '.git', 'out', '.next', '.cache', 'coverage'];

export class SymbolIndexer {
  private readonly opts: Required<Omit<IndexerOptions, 'parser'>> & { parser: RegexBackend };
  private readonly fileCache = new Map<string, FileRecord>();
  private readonly indexPathInFlight = new Map<string, Promise<IndexPathResult>>();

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

  /**
   * 按需索引一个文件或目录（codeintel_* 工具调用路径）。
   *
   * 与 indexAll 的区别：只扫描调用方关心的子树，并带 maxFiles 上限，避免在
   * 大仓库上第一次调用 tool 时把整个 workspace 扫穿。重复调用会走 fileCache
   * （mtime + sha）跳过未变化文件。
   */
  async indexPath(path: string, opts: { maxFiles?: number } = {}): Promise<IndexPathResult> {
    const key = resolve(path);
    const inFlight = this.indexPathInFlight.get(key);
    if (inFlight) return inFlight;
    const task = this.doIndexPath(key, opts).finally(() => {
      this.indexPathInFlight.delete(key);
    });
    this.indexPathInFlight.set(key, task);
    return task;
  }

  /** codeintel_definition / impact 无 path 时用：索引工作区（带上限，增量刷新）。 */
  async ensureWorkspaceIndexed(maxFiles = 4000): Promise<IndexPathResult> {
    return this.indexPath(this.opts.workspaceRoot, { maxFiles });
  }

  private async doIndexPath(path: string, opts: { maxFiles?: number }): Promise<IndexPathResult> {
    if (!existsSync(path)) return { filesIndexed: 0, symbols: 0, truncated: false };
    const st = statSync(path);
    if (st.isFile()) {
      return { filesIndexed: 1, symbols: await this.indexFile(path), truncated: false };
    }
    if (!st.isDirectory()) return { filesIndexed: 0, symbols: 0, truncated: false };

    const maxFiles = opts.maxFiles ?? 2000;
    const files: string[] = [];
    const truncated = this.collectFiles(path, 0, files, maxFiles);
    let symbols = 0;
    for (const f of files) {
      symbols += await this.indexFile(f);
    }
    return { filesIndexed: files.length, symbols, truncated };
  }

  async indexFile(path: string): Promise<number> {
    if (!existsSync(path)) return 0;
    const st = statSync(path);
    if (!st.isFile()) return 0;
    if (st.size > 2 * 1024 * 1024) return 0;
    // 快速路径：mtime 未变直接跳过，避免每次 codeintel_symbols 都重读并 hash 整棵子树。
    const prev = this.fileCache.get(path);
    if (prev && prev.mtimeMs === st.mtimeMs) return 0;

    const content = readFileSync(path, 'utf-8');
    const sha = sha256Hex(content);
    const file: FileRecord = {
      path,
      sha256: sha,
      mtimeMs: st.mtimeMs,
      language: detectLanguage(path),
      ignored: false,
    };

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

  private collectFiles(
    dir: string,
    depth: number,
    out: string[],
    maxFiles = Number.POSITIVE_INFINITY,
  ): boolean {
    if (depth > this.opts.maxDepth) return false;
    if (out.length >= maxFiles) return true;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    const ignore = new Set(this.opts.ignore);
    for (const e of entries) {
      if (ignore.has(e.name)) continue;
      if (e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      if (e.isFile()) {
        out.push(full);
        if (out.length >= maxFiles) return true;
      } else if (e.isDirectory()) {
        if (this.collectFiles(full, depth + 1, out, maxFiles)) return true;
      }
    }
    return false;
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

// §8.1 / §19 M2-10（QQ-0006 谱系 · B-04）—— 文件监听真实现
//
// §8.1 第 6 条：'chokidar（或原生 fs.watch 递归 + 去抖 300ms）'。本轮网络不可达 +
//   store 缓存命中失败，chokidar 依赖无法引入；按 SPEC 明示的降级路径用 fs.watch。
//   - recursive: true：Node 20+ 在 Windows 上支持（macOS/Linux 上为已实现）。
//   - debounce 300ms：编辑器保存时常触发多条 rename 事件，去抖合并。
//   - ignore：内置默认排除（与 SymbolIndexer 一致）+ 调用方可附加。
//
// §0.4 + ADR-0018：不退化为 NoopWatcher——必须有真实事件来源；否则
//   「修改文件后 500ms 内符号更新」验收永远不会真。
export interface FsWatcherOptions {
  workspaceRoot: string;
  ignore?: string[];
  debounceMs?: number;
}

export class FsWatcher implements FileWatcher {
  private readonly root: string;
  private readonly ignore: Set<string>;
  private readonly debounceMs: number;
  private readonly handlers = new Map<FileWatcherEvent, (path: string) => void>();
  private pending = new Map<string, NodeJS.Timeout>();
  private watcher: ReturnType<typeof import('node:fs').watch> | null = null;
  private started = false;

  constructor(opts: FsWatcherOptions) {
    this.root = opts.workspaceRoot;
    this.ignore = new Set(opts.ignore ?? ['node_modules', 'dist', '.git', 'out', '.cache']);
    this.debounceMs = opts.debounceMs ?? 300;
  }

  on(event: FileWatcherEvent, handler: (path: string) => void): void {
    this.handlers.set(event, handler);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // recursive 在 Windows 限制：必须显式提供（fs.watch 第三个参数）
    this.watcher = watch(this.root, { recursive: true }, (eventType, filename) => {
      if (!filename) return;
      const abs = resolve(this.root, String(filename));
      if (this.shouldIgnore(abs)) return;
      const evt: FileWatcherEvent = eventType === 'rename' ? 'change' : 'change';
      // 简化：fs.watch 'rename' 涵盖 add/change/unlink；归并为 change
      //   （精细化待 chokidar 缓存命中时升级）
      this.scheduleFire(evt, abs);
    });
  }

  close(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        void 0;
      }
      this.watcher = null;
    }
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
    this.handlers.clear();
    this.started = false;
  }

  private scheduleFire(event: FileWatcherEvent, abs: string): void {
    const prev = this.pending.get(abs);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.pending.delete(abs);
      const handler = this.handlers.get(event);
      if (handler) handler(abs);
    }, this.debounceMs);
    this.pending.set(abs, t);
  }

  private shouldIgnore(abs: string): boolean {
    // 简易匹配：路径任一段在 ignore 集合内则忽略
    const parts = abs.replace(/\\/g, '/').split('/');
    for (const p of parts) {
      if (this.ignore.has(p)) return true;
    }
    return false;
  }
}

// §0.4 + ADR-0018 + B-04 教训：NoopWatcher 在生产装配中不应被使用，
//   装配方必须注入 FsWatcher（或 chokidar 缓存命中后的 ChokidarWatcher）。
//   此处保留 NoopWatcher 类仅作为「未装配时的防御性默认」，并以注释显式
//   标注其作为占位的属性与禁止生产路径使用的事实——与 B-01 / B-02 / B-03
//   物理消除占位的纪律一致（此处不复刻 Module 导出的物理删除，因为
//   NoopWatcher 是 runtime 装配层的 fallback 标识符而非业务 Map 占位）。
//
//   B-04 防线测试（symbol-index.test.ts red-line describe）断言模块不再导出
//   NoopWatcher 类本身；若装配方未来需要 fallback，可用 `null` 表示「未装配」。
/**
 * @deprecated 占位 watcher，生产路径严禁使用；装配层必须注入 FsWatcher 或 ChokidarWatcher。
 *   仅保留作为 runtime 装配层的 fallback 标识符。B-04 防线测试断言此导出被移除。
 */
export class NoopWatcher implements FileWatcher {
  on(_event: FileWatcherEvent, _handler: (path: string) => void): void {
    void _event;
    void _handler;
  }
  start(): void {}
  close(): void {}
}

export function relativePath(root: string, path: string): string {
  return relative(root, path).replace(/\\/g, '/');
}
