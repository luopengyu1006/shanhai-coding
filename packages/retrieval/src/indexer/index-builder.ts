// SPEC §5.6.6 / §5.6.4 / §16.2 / §19 M3-04 + M5-22 — IndexBuilder
//
// 职责：file → chunks → IndexInputItem 的「**装配器**」
//   * 内置简易 file scanner（§M2-13 之后可替换为完整 gitignore/glob 实现）
//   * 调用 chunker（tree-sitter / line-window 降级路径）
//   * 把每个 Chunk 包装为 IndexInputItem（§5.6.2 prefix 由 SemanticIndexer 内拼接）
//   * 调用 SemanticIndexer.buildAll / appendChunks 走后续流水线
//
//   §3.2 / §M3-04 DI：
//   * 不直接持 better-sqlite3；通过 IndexSinkBatch
//   * 不直接持 EmbeddingBackend；通过 SemanticIndexer 注入
//
//   §19 M5-22 性能轮：本卡新增 fullRebuild(workspaceRoot, projectKey, embedding)
//   —— CLI / desktop 上层在 onCheckpointRestore 之后调一次，把全量索引重建。
//   scanner 与 chunker 复用现有实现；tree-sitter 升级留给 §M3-05 后续卡。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type Chunk,
  type ChunkerOptions,
  DEFAULT_LINE_WINDOW_OPTIONS,
  type EmbeddingModelSpec,
  type IndexInputItem,
  type IndexSinkBatch,
  type Language,
  newUuidV7,
} from '@shanhai/contracts';
import { splitByLineWindow } from '../chunker/chunker.ts';
import { detectLanguage } from '../tree-sitter/parser.ts';
import { createSemanticIndexer, type SemanticIndexer } from './semantic-indexer.ts';

// §5.6.6：file scanner 的最简实现（M2-13 之前 ——
//   gitignore 规则接入前 M3-04 走「调用方传入 FileEntry 列表」纯函数路径，
//   不在 kernelside 隐式扫盘避免 §15.5 隐私风险）
export interface FileEntry {
  /** 相对路径（§M3-05 workspace_root 下的相对路径；M3-04 暂时作为任意字符串） */
  readonly path: string;
  /** 完整源码 */
  readonly content: string;
  /** 检测到的语言（M3-04 通过扩展名简单判定） */
  readonly language: Language;
}

export interface IndexBuilderOptions {
  projectKey: string;
  spec: EmbeddingModelSpec;
  sink: IndexSinkBatch;
  /** 后台限速每秒 chunk 数；默认 20（§16.2） */
  rateLimitPerSec?: number;
  /** 行窗口切分参数；M3-04 默认 80/16（§5.6.6 + §16.2 推荐值） */
  chunker?: Partial<ChunkerOptions>;
  /** §19 M5-22：fullRebuild 时的目录扫描深度上限；默认 8 */
  maxDepth?: number;
  /** §19 M5-22：fullRebuild 时的 ignore 目录 / 文件名集合（精确匹配） */
  ignore?: readonly string[];
  /** §19 M5-22：单文件字节上限；超过则跳过；默认 2MB（与 §8.1 symbol-index 对齐） */
  maxFileBytes?: number;
}

/** §19 M5-22：默认 ignore 集合（gitignore 替代方案的最小覆盖） */
export const DEFAULT_INDEX_IGNORE: readonly string[] = [
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'out',
  'build',
  '.cache',
  '.next',
  '.nuxt',
  '.parcel-cache',
  'target', // Rust/Java
  '__pycache__', // Python
  '.venv',
  'venv',
  'node_modules',
  '.shanhai',
  'coverage',
];

export interface IndexBuilderResult {
  totalChunks: number;
  totalFiles: number;
  succeeded: number;
  failed: number;
  /** §5.6.4 / §M3-04：buildAll 失败时的错误码；成功为 null */
  lastError: string | null;
}

/** §19 M5-22：fullRebuild 返回的扩展结果（含 scanner 统计） */
export interface FullRebuildResult extends IndexBuilderResult {
  scannedFiles: number;
  skippedFiles: number;
  /** 扫描耗时 ms（不包含 embedding 推理耗时） */
  scanDurationMs: number;
}

export class IndexBuilder {
  private readonly projectKey: string;
  private readonly spec: EmbeddingModelSpec;
  private readonly sink: IndexSinkBatch;
  private readonly rateLimitPerSec: number;
  private readonly indexer: SemanticIndexer;
  private readonly maxDepth: number;
  private readonly ignore: Set<string>;
  private readonly maxFileBytes: number;

  constructor(opts: IndexBuilderOptions) {
    this.projectKey = opts.projectKey;
    this.spec = opts.spec;
    this.sink = opts.sink;
    this.rateLimitPerSec = opts.rateLimitPerSec ?? 20;
    this.maxDepth = opts.maxDepth ?? 8;
    this.ignore = new Set(opts.ignore ?? DEFAULT_INDEX_IGNORE);
    this.maxFileBytes = opts.maxFileBytes ?? 2 * 1024 * 1024;
    // IndexBuilder 阶段 embedding 是调用方传入的（M3-04 由 buildFromFiles 第二参数传）；
    //   此处先用占位 fake（M3-04 buildFromFiles 会用真后端重置）
    this.indexer = createSemanticIndexer(
      this.projectKey,
      this.spec,
      {
        embed: async () => [],
        dispose: async () => {},
        id: 'placeholder',
        kind: 'local',
        spec: this.spec,
        dimensions: this.spec.dimensions,
        maxBatch: 16,
      },
      this.sink,
      this.rateLimitPerSec,
    );
  }

  // §M3-04 主入口：files → chunks → semanticIndex.buildAll
  async buildFromFiles(
    files: readonly FileEntry[],
    embedding: Parameters<typeof createSemanticIndexer>[2],
  ): Promise<IndexBuilderResult> {
    // 重置 indexer 内的 embedding（构造时用占位）
    //   为简单起见，直接覆盖 private 字段；reflect-metadata 风格不引入
    (this.indexer as unknown as { embedding: typeof embedding }).embedding = embedding;

    const items = this.filesToIndexItems(files);
    const indexed = await this.indexer.buildAll(items);
    const progress = this.indexer.snapshot();
    return {
      totalFiles: files.length,
      totalChunks: items.length,
      succeeded: progress.succeeded,
      failed: progress.failed,
      lastError: indexed.ok ? null : indexed.error.code,
    };
  }

  // ─────────────────────────────────────────────────────────────
  //  §19 M5-22：fullRebuild —— workspace 扫描 → chunks → buildAll
  // ─────────────────────────────────────────────────────────────
  //  设计要点：
  //    1) scanner 与 chunker 全在本类内闭环（§3.2 DI：不依赖外部依赖）
  //    2) ignore 集合为精确匹配（directory name / file name），与 §M2-13 SymbolIndexer 对齐
  //    3) language detection 复用 tree-sitter 包的 detectLanguage
  //    4) caller 负责决定 projectKey + workspaceRoot + embedding（不耦合 runtime）
  //    5) 部分恢复（restore paths 列表）由 caller 调 vectorIndexRepo.deleteChunksByPaths
  //       后再调本方法做全量重建；不去实现增量 partial-rebuild（§0.1 硬规则 9）
  //
  //    §0.1 硬规则 10：失败不抛异常（吞错 + 记录到 result.lastError）
  async fullRebuild(
    workspaceRoot: string,
    projectKey: string,
    embedding: Parameters<typeof createSemanticIndexer>[2],
  ): Promise<FullRebuildResult> {
    const scanStart = Date.now();
    // 1. 扫描：scanner → FileEntry[]
    const scan = this.scanWorkspace(workspaceRoot, projectKey);
    const scanDurationMs = Date.now() - scanStart;

    // 2. embedding override（与 buildFromFiles 同型）
    (this.indexer as unknown as { embedding: typeof embedding }).embedding = embedding;

    // 3. chunks → buildAll（与 buildFromFiles 复用）
    const items = this.filesToIndexItems(scan.entries);
    const indexed = await this.indexer.buildAll(items);
    const progress = this.indexer.snapshot();

    return {
      totalFiles: scan.entries.length,
      totalChunks: items.length,
      succeeded: progress.succeeded,
      failed: progress.failed,
      lastError: indexed.ok ? null : indexed.error.code,
      scannedFiles: scan.scanned,
      skippedFiles: scan.skipped,
      scanDurationMs,
    };
  }

  // ─────────────────────────────────────────────────────────────
  //  §19 M5-22：workspace scanner
  //    复用 §M2-13 SymbolIndexer.collectFiles 的设计（depth / ignore / maxBytes）
  //    但要求：相对路径 + language detection + FileEntry 包装
  // ─────────────────────────────────────────────────────────────
  private scanWorkspace(
    workspaceRoot: string,
    projectKey: string,
  ): { entries: FileEntry[]; scanned: number; skipped: number } {
    void projectKey;
    if (!existsSync(workspaceRoot)) {
      return { entries: [], scanned: 0, skipped: 0 };
    }
    const result = { entries: [] as FileEntry[], scanned: 0, skipped: 0 };
    const stack: Array<{ dir: string; depth: number }> = [{ dir: workspaceRoot, depth: 0 }];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || cur.depth > this.maxDepth) continue;
      this.scanDirectory(cur.dir, cur.depth, workspaceRoot, result, stack);
    }
    return result;
  }

  private scanDirectory(
    dir: string,
    depth: number,
    workspaceRoot: string,
    result: { entries: FileEntry[]; scanned: number; skipped: number },
    stack: Array<{ dir: string; depth: number }>,
  ): void {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (this.ignore.has(name)) {
        result.skipped += 1;
        continue;
      }
      const full = join(dir, name);
      const st = this.tryStat(full);
      if (!st) continue;
      if (st.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!st.isFile()) continue;
      result.scanned += 1;
      if (st.size > this.maxFileBytes) {
        result.skipped += 1;
        continue;
      }
      const content = this.tryReadFile(full);
      if (content === null) {
        result.skipped += 1;
        continue;
      }
      result.entries.push({
        path: relative(workspaceRoot, full),
        content,
        language: detectLanguage(full),
      });
    }
  }

  private tryStat(path: string): ReturnType<typeof statSync> | null {
    try {
      return statSync(path);
    } catch {
      return null;
    }
  }

  private tryReadFile(path: string): string | null {
    try {
      return readFileSync(path, 'utf-8');
    } catch {
      return null;
    }
  }

  // ─────────────────────────────────────────────────────────────
  //  内部：files + chunks → IndexInputItem[]
  // ─────────────────────────────────────────────────────────────

  filesToIndexItems(files: readonly FileEntry[]): IndexInputItem[] {
    const out: IndexInputItem[] = [];
    for (const f of files) {
      const chunks = this.chunkFile(f);
      for (const c of chunks) {
        out.push({
          id: newUuidV7(),
          projectKey: this.projectKey,
          source: c.content,
          path: f.path,
          startLine: c.startLine,
          endLine: c.endLine,
          language: f.language,
        });
      }
    }
    return out;
  }

  // §5.6.6 / §16.2 chunker：line-window 降级（tree-sitter 由调用方升级；M3-04 默认走最简路径）
  //   已知 unknown 语言统一用 line-window；
  //   TS/JS 等可解析语言本步骤调用方可注入 parseByTreeSitter；M3-04 留给 §M3-05 升级。
  chunkFile(file: FileEntry): Chunk[] {
    const lines = Math.max(
      1,
      this.spec.maxInputTokens === 0
        ? DEFAULT_LINE_WINDOW_OPTIONS.linesPerWindow
        : Math.floor(this.spec.maxInputTokens / 4), // ≈ 4 chars/token
    );
    return splitByLineWindow(file.content, file.language, {
      linesPerWindow: Math.min(lines, 80),
      overlapLines: 16,
    });
  }
}
