// SPEC §7.1 / §7.4 / §7.6 / §19 M3-06 — 三层存储 + Markdown 双写

//   三层：working（§7.3）/ longterm（§7.4）/ project（§7.5）
//   长期记忆（longterm / project）必须双写到 Markdown（§7.4 规范性）
//
// 设计：
//   * MemoryStore = MemoryRepository（SQLite）+ MarkdownWriter（filesystem）
//   * 写：先 SQLite 强一致，再异步 Markdown（fs 失败不抛 — 文件级 try/catch）
//   * 读：SQLite 单一来源（recall / list 用 SQLite，Markdown 是镜像）
//   * 删：先 SQLite，再异步 Markdown
//   * 启动 reconcile：扫描 <userData>/memory/<kind>/*.md，把 SQLite 缺漏条目补上
//
// §3.2 DI：repo + writer 都从 kernel runtime 注入；本类只是组合层。

import {
  type IsoTimestamp,
  type MemoryEntry,
  type MemoryFilter,
  type MemoryId,
  type MemoryKind,
  type MemoryLayer,
  type MemoryScope,
  type MemoryWriteInput,
  type MemoryWriteResult,
  newMemoryId,
} from '@shanhai/contracts';
import type { MemoryRepository } from '@shanhai/storage';
import type { MarkdownWriter } from './markdown-serializer.ts';

export interface MemoryStoreOptions {
  root: string; // <userData>/memory 根目录
  now?: () => IsoTimestamp;
  // P1：FTS 索引同步（MemorySearchRepository 实现）。缺省 = 不维护倒排索引
  //   （单测 / 未装配检索层的场景），searchFts 会走「行数对账 → 重建」兜底。
  fts?: MemoryFtsSync;
}

export interface MemoryFtsSync {
  upsert(entry: MemoryEntry): void;
  remove(id: MemoryId): void;
}

export class MemoryStore {
  private readonly root: string;
  private readonly now: () => IsoTimestamp;
  private readonly fts: MemoryFtsSync | undefined;
  private markdownWriteFailures = 0;
  private markdownReadFailures = 0;

  constructor(
    private readonly repo: MemoryRepository,
    private readonly writer: MarkdownWriter,
    opts: MemoryStoreOptions,
  ) {
    this.root = opts.root;
    this.now = opts.now ?? (() => new Date().toISOString() as IsoTimestamp);
    this.fts = opts.fts;
  }

  // §7.6 写入守则 4：禁止写入密钥（写前扫描）
  //   本卡只做基础检测（高熵 token / sk-... / AWS access key 等）；
  //   真正的密钥扫描由 M3-14 接入 guard 包，MemoryService.write() 会调
  //   secretGuard.scanForSecrets(content) 拦截（§11.6）。
  static SECRET_RULE_PATTERNS: readonly RegExp[] = [
    /\bsk-[A-Za-z0-9]{20,}/, // OpenAI-style
    /\bAKIA[0-9A-Z]{16}/, // AWS access key
    /\bghp_[A-Za-z0-9]{36}/, // GitHub PAT
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/, // Slack
  ];

  static detectSecret(content: string): boolean {
    return MemoryStore.SECRET_RULE_PATTERNS.some((p) => p.test(content));
  }

  // ─── 1. write (CRUD + Markdown 双写) ────────────────
  // §7.6 写入 4 守则：
  //   * 去重（去重由 caller / dedupe helper 处理；本函数接受 action 提示）
  //   * 冲突消解（同上）
  //   * 原子性（content / detail 校验）
  //   * 禁止写入密钥（detectSecret）
  async write(input: MemoryWriteInput): Promise<MemoryWriteResult> {
    if (input.content.length === 0) throw new Error('memory content cannot be empty');
    if (input.content.length > 300) {
      throw new Error(
        `memory content exceeds 300 chars (got ${input.content.length}); §7.6 守则 3`,
      );
    }
    if (MemoryStore.detectSecret(input.content) || MemoryStore.detectSecret(input.detail ?? '')) {
      throw new Error('memory content contains secret pattern; §7.6 守则 4 / §11.6 拦截');
    }

    const id = newMemoryId();
    const now = this.now();
    const entry = this.repo.create({
      id,
      layer: input.layer,
      kind: input.kind,
      content: input.content,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      scope: input.scope,
      status: input.status ?? 'active',
      confidence: input.confidence ?? 0.5,
      source: input.source,
      tags: input.tags ?? [],
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
    });
    // createdAt/updatedAt 由 repo 填充；reflect 到 entry
    entry.createdAt = (entry.createdAt || now) as IsoTimestamp;
    entry.updatedAt = (entry.updatedAt || now) as IsoTimestamp;

    // Markdown 双写：仅对 longterm / project 有效（working 不双写）
    if (input.layer === 'longterm' || input.layer === 'project') {
      await this.tryWriteMarkdown(entry);
    }
    this.syncFts(entry);

    return { entry, action: 'created' };
  }

  // 二次写入路径：dedupe 命中已有条目后只更新，不创建
  //   用于 §7.6 守则 1「去重」后被裁剪的新候选
  async updateExisting(
    existingId: MemoryId,
    patch: {
      content?: string;
      detail?: string;
      confidence?: number;
      tags?: string[];
      source?: MemoryWriteInput['source'];
    },
  ): Promise<MemoryWriteResult> {
    const existing = this.repo.getById(existingId);
    if (!existing) throw new Error(`memory not found: ${existingId}`);
    this.repo.patch(existingId, {
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
      ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    });
    if (patch.source !== undefined) {
      // source 不在 patch 中显式支持——通过直写 row 实现（仅用于 reflect 替换场景）
      //   本卡不暴露这条路径给外部
    }
    const updated = this.repo.getById(existingId);
    if (!updated) throw new Error(`memory not found after patch: ${existingId}`);
    if (updated.layer === 'longterm' || updated.layer === 'project') {
      await this.tryWriteMarkdown(updated);
    }
    this.syncFts(updated);
    return { entry: updated, action: 'updated', previousId: existingId };
  }

  // ─── 2. read (CRUD) ───────────────────────────────
  getById(id: MemoryId): MemoryEntry | null {
    return this.repo.getById(id);
  }

  // §7.8 面板过滤：repo 未下推 filter 时（如轻量 mock 实现），Store 层兜底过滤，
  //   保证 layer/kind/status/scope/searchText/limit 语义始终成立。
  list(filter: MemoryFilter = {}): MemoryEntry[] {
    const rows = this.repo.list(filter);
    const limit = filter.limit ?? 100;
    return rows.filter((e) => matchesMemoryFilter(e, filter)).slice(0, limit);
  }

  // §7.7 召回：按 layer + scope 取 top K
  //   防御性过滤：仅保留目标 layer、scope 匹配且 status ∈ pinned/active/candidate 的条目
  recall(opts: { layer: MemoryLayer; scope: MemoryScope; limit: number }): MemoryEntry[] {
    const rows = this.repo.recallByLayer(opts.layer, opts.scope, opts.limit);
    return rows
      .filter(
        (e) =>
          e.layer === opts.layer &&
          e.status !== 'rejected' &&
          e.status !== 'archived' &&
          matchesRecallScope(e.scope, opts.scope),
      )
      .slice(0, opts.limit);
  }

  // ─── 3. update / patch (面板用) ────────────────────
  patch(id: MemoryId, patch: Parameters<MemoryRepository['patch']>[1]): MemoryEntry | null {
    this.repo.patch(id, patch);
    const updated = this.repo.getById(id);
    if (updated && (updated.layer === 'longterm' || updated.layer === 'project')) {
      void this.tryWriteMarkdown(updated);
    }
    if (updated) this.syncFts(updated);
    return updated;
  }

  // §7.6 promote / reject / archive
  promote(id: MemoryId): MemoryEntry | null {
    this.repo.promote(id);
    const updated = this.repo.getById(id);
    if (updated) void this.tryWriteMarkdown(updated);
    return updated;
  }

  reject(id: MemoryId): MemoryEntry | null {
    this.repo.reject(id);
    const updated = this.repo.getById(id);
    if (updated) void this.tryWriteMarkdown(updated);
    return updated;
  }

  archive(id: MemoryId): MemoryEntry | null {
    this.repo.archive(id);
    const updated = this.repo.getById(id);
    if (updated) void this.tryWriteMarkdown(updated);
    return updated;
  }

  pin(id: MemoryId): MemoryEntry | null {
    this.repo.pin(id);
    const updated = this.repo.getById(id);
    if (updated) void this.tryWriteMarkdown(updated);
    return updated;
  }

  // ─── 4. remove ─────────────────────────────────────
  async remove(id: MemoryId): Promise<void> {
    const existing = this.repo.getById(id);
    this.repo.remove(id);
    this.fts?.remove(id);
    if (existing && (existing.layer === 'longterm' || existing.layer === 'project')) {
      const path = `${this.root}/memory/${existing.kind}/${id}.md`;
      try {
        await this.writer.removeMemoryMarkdown(path);
      } catch {
        // markdown 删除失败不影响 SQLite 删除的语义
        this.markdownWriteFailures++;
      }
    }
  }

  recordHit(id: MemoryId): void {
    this.repo.recordHit(id);
  }

  // ─── 5. Markdown 双写 ─────────────────────────────
  // FTS 同步失败不能影响 SQLite 主链路：下一次 searchFts 的行数对账会兜底重建。
  private syncFts(entry: MemoryEntry): void {
    if (!this.fts) return;
    try {
      this.fts.upsert(entry);
    } catch {
      // 忽略：索引可重建
    }
  }

  private async tryWriteMarkdown(entry: MemoryEntry): Promise<void> {
    try {
      await this.writer.writeMemoryMarkdown(this.root, entry);
    } catch {
      // 双写失败：仅记录计数器；调用方无感
      this.markdownWriteFailures++;
    }
  }

  // 启动 reconcile：把磁盘上的 Markdown 补回 SQLite（以 Markdown 为准）
  //   §7.4 允许用户手动编辑；M3-21 bootstrap 时调用一次。
  async reconcileFromMarkdown(kinds: readonly MemoryKind[]): Promise<{
    scanned: number;
    added: number;
    errors: number;
  }> {
    let scanned = 0;
    let added = 0;
    let errors = 0;
    for (const kind of kinds) {
      const paths = await this.writer.listMemoryMarkdowns(this.root, kind);
      for (const path of paths) {
        scanned++;
        try {
          const entry = await this.writer.readMemoryMarkdown(path);
          const existing = this.repo.getById(entry.id);
          if (!existing) {
            // 用 source='file_import' 标记
            const created = this.repo.create({
              id: entry.id,
              layer: entry.layer,
              kind: entry.kind,
              content: entry.content,
              ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
              scope: entry.scope,
              status: entry.status,
              confidence: entry.confidence,
              source: { type: 'file_import', path },
              tags: entry.tags,
            });
            this.syncFts(created);
            added++;
          }
        } catch {
          errors++;
          this.markdownReadFailures++;
        }
      }
    }
    return { scanned, added, errors };
  }

  // 调试 / observability
  getDiagnostics(): { markdownWriteFailures: number; markdownReadFailures: number } {
    return {
      markdownWriteFailures: this.markdownWriteFailures,
      markdownReadFailures: this.markdownReadFailures,
    };
  }
}

// ─── 6. 过滤 helper（Store 层兜底；与 MemoryRepository SQL 语义对齐）─────
function includesFilterMatch<T>(allowed: readonly T[] | undefined, value: T): boolean {
  return !allowed || allowed.length === 0 || allowed.includes(value);
}

function matchesSearchText(e: MemoryEntry, q: string): boolean {
  const inContent = e.content.includes(q);
  const inDetail = e.detail?.includes(q) ?? false;
  const inTags = e.tags.some((t) => t.includes(q));
  return inContent || inDetail || inTags;
}

function matchesMemoryFilter(e: MemoryEntry, filter: MemoryFilter): boolean {
  if (!includesFilterMatch(filter.layer, e.layer)) return false;
  if (!includesFilterMatch(filter.kind, e.kind)) return false;
  if (!includesFilterMatch(filter.status, e.status)) return false;
  if (filter.scope?.projectKey && e.scope.projectKey !== filter.scope.projectKey) return false;
  if (filter.scope?.userId && e.scope.userId !== filter.scope.userId) return false;
  const q = filter.searchText?.trim();
  if (q && q.length > 0 && !matchesSearchText(e, q)) return false;
  return true;
}

// recallByLayer 的 scope 语义：
//   * 条目带 projectKey → 只在本项目可见（projectKey 严格匹配）
//   * 条目只有 userId   → 该用户在所有项目可见
//   * 两个维度都没有    → fail closed
//
// v1.84 §B（修 B2）：漏传 scope 时不能全表泄漏，因此必须 fail closed。
// P0 修复：原实现是「projectKey 优先、否则 userId」；桌面端同时传 projectKey + userId 时，
//   userId 级的 longterm 记忆永远看不到。现在保留项目隔离的同时让用户级记忆可见。
function matchesRecallScope(entryScope: MemoryScope, scope: MemoryScope): boolean {
  if (entryScope.projectKey !== undefined) {
    return scope.projectKey !== undefined && entryScope.projectKey === scope.projectKey;
  }
  if (entryScope.userId !== undefined) {
    return scope.userId !== undefined && entryScope.userId === scope.userId;
  }
  return false;
}
