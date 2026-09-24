// SPEC §7.4 / §19 M3-06 — Markdown 双写序列化
//   长期记忆（layer=longterm / project）双写到：
//     1) SQLite memory 表（强一致）
//     2) `<userData>/memory/<kind>/<id>.md` Markdown（人可读、可 git 跟踪、可手动编辑）
//
// 本文件负责：
//   * MemoryEntry ↔ MemoryMarkdown 互转
//   * MemoryEntry ↔ Markdown 文件文本（基于 contracts 已有的 parseMemoryMarkdown / serializeMemoryMarkdown）
//   * 落盘到文件系统的纯函数封装（writeMarkdownMemoryFile / readMarkdownMemoryFile / listMarkdownMemoryFiles / removeMarkdownMemoryFile）
//   * 路径派生：`<userData>/memory/<kind>/<id>.md`
//
// 设计：filesystem 调用全部接 `FileSystemPort` 接口，由 kernel runtime 注入；
//   单元测试层可用 InMemoryFileSystem。

import type { MemoryId } from '@shanhai/contracts';
import {
  type IsoTimestamp,
  type MemoryEntry,
  type MemoryKind,
  type MemoryMarkdown,
  type MemoryStatus,
  newMemoryId,
  parseMemoryMarkdown,
  serializeMemoryMarkdown,
} from '@shanhai/contracts';

// ─── 1. 路径派生 ────────────────────────────────────────
export function memoryMarkdownPath(root: string, kind: MemoryKind, id: MemoryId): string {
  return `${root}/memory/${kind}/${id}.md`;
}

// ─── 2. FileSystemPort 抽象（§3.2 DI）───────────────
export interface FileSystemPort {
  writeFile(path: string, content: string): Promise<void>;
  readFile(path: string): Promise<string>;
  listDir(path: string): Promise<string[]>;
  removeFile(path: string): Promise<void>;
  // 替换用：在写前先把目标文件备份到 .bak（避免半写崩）
  exists(path: string): Promise<boolean>;
  mkdirp(path: string): Promise<void>;
}

// ─── 3. 内存文件系统实现（单测层用）─────────────────
export class InMemoryFileSystem implements FileSystemPort {
  private readonly files = new Map<string, string>();
  private readonly dirs = new Set<string>();
  async writeFile(path: string, content: string): Promise<void> {
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir) this.dirs.add(dir);
    this.files.set(path, content);
  }
  async readFile(path: string): Promise<string> {
    const c = this.files.get(path);
    if (c === undefined) throw new Error(`file not found: ${path}`);
    return c;
  }
  async listDir(path: string): Promise<string[]> {
    const prefix = path.endsWith('/') ? path : `${path}/`;
    const out: string[] = [];
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) {
        const tail = key.slice(prefix.length);
        if (!tail.includes('/')) out.push(key);
      }
    }
    return out.sort();
  }
  async removeFile(path: string): Promise<void> {
    this.files.delete(path);
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async mkdirp(path: string): Promise<void> {
    this.dirs.add(path);
  }
  // 单测 helper
  snapshot(): { files: Record<string, string>; dirs: string[] } {
    return { files: Object.fromEntries(this.files), dirs: [...this.dirs] };
  }
}

// ─── 3b. NodeFileSystem 实现（生产）───────────────
// §7.4 长期记忆的 Markdown 双写需要真实 fs 写入。
// 单测层用 InMemoryFileSystem；desktop runtime bootstrap 用 NodeFileSystem。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export class NodeFileSystem implements FileSystemPort {
  async writeFile(path: string, content: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf-8');
  }
  async readFile(path: string): Promise<string> {
    return readFileSync(path, 'utf-8');
  }
  async listDir(path: string): Promise<string[]> {
    if (!existsSync(path)) return [];
    return readdirSync(path).map((name) => `${path}/${name}`);
  }
  async removeFile(path: string): Promise<void> {
    if (existsSync(path)) rmSync(path, { force: true });
  }
  async exists(path: string): Promise<boolean> {
    return existsSync(path);
  }
  async mkdirp(path: string): Promise<void> {
    mkdirSync(path, { recursive: true });
  }
}

// ─── 4. MemoryEntry ↔ MemoryMarkdown 互转 ────────────
export function entryToMarkdown(entry: MemoryEntry): MemoryMarkdown {
  return {
    frontmatter: {
      id: entry.id,
      layer: entry.layer,
      kind: entry.kind,
      status: entry.status,
      confidence: entry.confidence,
      created: entry.createdAt,
      updated: entry.updatedAt,
      tags: entry.tags,
    },
    content: entry.content,
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
  };
}

export function markdownToEntry(m: MemoryMarkdown): MemoryEntry {
  return {
    id: m.frontmatter.id,
    layer: m.frontmatter.layer,
    kind: m.frontmatter.kind,
    status: m.frontmatter.status,
    confidence: m.frontmatter.confidence,
    createdAt: m.frontmatter.created,
    updatedAt: m.frontmatter.updated,
    tags: m.frontmatter.tags,
    content: m.content,
    ...(m.detail !== undefined ? { detail: m.detail } : {}),
    // 后续由 caller 注入 scope / source / hitCount / lastHitAt / supersedes / embeddingKey
    scope: {},
    source: { type: 'file_import', path: '' },
    hitCount: 0,
    lastHitAt: null,
    supersedes: null,
    embeddingKey: null,
  };
}

// ─── 5. 落盘 / 读取 ────────────────────────────────
// §7.4 长期记忆的双写策略：
//   写：先写 SQLite（强一致） → 成功后异步写 Markdown（可失败但不能影响 SQLite 的一致性）
//   读：先尝试 Markdown（人手编辑的优先级更高），解析失败回退到 SQLite
//   删：先删 SQLite → 成功后删除 Markdown 文件
export interface MarkdownWriter {
  // §7.4 双写：MemoryEntry → Markdown 文件
  //   写入前确保目录存在
  writeMemoryMarkdown(root: string, entry: MemoryEntry): Promise<string>;
  // 读单个 Markdown 文件 → MemoryEntry（解析失败抛错）
  readMemoryMarkdown(path: string): Promise<MemoryEntry>;
  // 列出一个 kind 子目录下的所有 Markdown 文件（路径列表）
  listMemoryMarkdowns(root: string, kind: MemoryKind): Promise<string[]>;
  // 删除 Markdown 文件（双写删除的第二步）
  removeMemoryMarkdown(path: string): Promise<void>;
}

export class DefaultMarkdownWriter implements MarkdownWriter {
  constructor(private readonly fs: FileSystemPort) {}

  async writeMemoryMarkdown(root: string, entry: MemoryEntry): Promise<string> {
    const path = memoryMarkdownPath(root, entry.kind, entry.id);
    const dir = path.slice(0, path.lastIndexOf('/'));
    const md = serializeMemoryMarkdown(entryToMarkdown(entry));
    // 连续同步发起 mkdirp → writeFile（不在两者之间 await）：
    //   FileSystemPort 实现（InMemory / Node）的真实写盘都发生在调用的同步前缀内，
    //   因此 MemoryStore.patch 等 fire-and-forget（void tryWriteMarkdown）调用方
    //   返回后文件内容即已更新，不会与后续读取产生 await 调度竞态。
    const dirReady = this.fs.mkdirp(dir);
    const written = this.fs.writeFile(path, md);
    await dirReady;
    await written;
    return path;
  }

  async readMemoryMarkdown(path: string): Promise<MemoryEntry> {
    const text = await this.fs.readFile(path);
    const parsed = parseMemoryMarkdown(text);
    if (!parsed.ok) {
      throw new Error(`failed to parse memory markdown at ${path}: ${parsed.message}`);
    }
    return markdownToEntry(parsed.value);
  }

  async listMemoryMarkdowns(root: string, kind: MemoryKind): Promise<string[]> {
    const dir = `${root}/memory/${kind}`;
    try {
      return await this.fs.listDir(dir);
    } catch {
      return [];
    }
  }

  async removeMemoryMarkdown(path: string): Promise<void> {
    if (await this.fs.exists(path)) {
      await this.fs.removeFile(path);
    }
  }
}

// ─── 6. 双向 reconcile：Markdown 文件优先（人手编辑）──
//   §7.4 长期记忆 Markdown 文件允许用户手动编辑；与 SQLite 不一致时
//   以 Markdown 为准（userEdited=true）。reconcileFromMarkdown 后
//   SQLite 应当被 overwrite。
export interface ReconcileResult {
  // 候选条目（来自 Markdown）
  entry: MemoryEntry;
  // 该 Markdown 路径
  path: string;
}

export async function reconcileFromMarkdown(
  root: string,
  kind: MemoryKind,
  fs: FileSystemPort,
): Promise<ReconcileResult[]> {
  const dir = `${root}/memory/${kind}`;
  let paths: string[];
  try {
    paths = await fs.listDir(dir);
  } catch {
    return [];
  }
  const writer = new DefaultMarkdownWriter(fs);
  const out: ReconcileResult[] = [];
  for (const p of paths) {
    if (!p.endsWith('.md')) continue;
    try {
      const entry = await writer.readMemoryMarkdown(p);
      out.push({ entry, path: p });
    } catch {}
  }
  return out;
}

// ─── 7. 双向序列化纯函数 helper ────────────────────────
export function isValidMemoryMarkdown(text: string): boolean {
  return parseMemoryMarkdown(text).ok;
}

export function emptyMemoryMarkdown(opts: {
  id?: MemoryId;
  kind: MemoryKind;
  layer?: MemoryMarkdown['frontmatter']['layer'];
  status?: MemoryStatus;
  now?: IsoTimestamp;
}): MemoryMarkdown {
  const now = opts.now ?? (new Date().toISOString() as IsoTimestamp);
  return {
    frontmatter: {
      id: opts.id ?? newMemoryId(),
      layer: opts.layer ?? 'longterm',
      kind: opts.kind,
      status: opts.status ?? 'active',
      confidence: 0.5,
      created: now,
      updated: now,
      tags: [],
    },
    content: '',
  };
}
