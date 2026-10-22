// P2 — memory_pack 持久化
//
//   * 一个 scope 同时最多一条 published；发布新版本时旧版本原子转 retired
//   * 内容寻址：id 由 kernel 的 PackCompiler 计算（scope|compilerVersion|contentHash）
//   * 历史版本保留，便于「回滚到上一个 pack」与审计

import type { IsoTimestamp, TokenCount } from '@shanhai/contracts';
import type { DbHandle } from '../db/connection.ts';
import { Repository } from './repository.ts';

export type MemoryPackStatus = 'published' | 'retired';

export interface MemoryPackEntryRef {
  id: string;
  contentHash: string;
}

export interface MemoryPackRecord {
  id: string;
  scopeKey: string;
  version: number;
  contentHash: string;
  entries: MemoryPackEntryRef[];
  renderedText: string;
  tokens: TokenCount;
  entryCount: number;
  publishedSessionId: string | null;
  status: MemoryPackStatus;
  // true = 用户回滚后锁定的版本；自动 epoch 不得覆盖
  pinned: boolean;
  compiledAt: IsoTimestamp;
  publishedAt: IsoTimestamp;
}

export interface PublishMemoryPackInput {
  id: string;
  scopeKey: string;
  version: number;
  contentHash: string;
  entries: readonly MemoryPackEntryRef[];
  renderedText: string;
  tokens: number;
  publishedSessionId?: string;
  compiledAt: IsoTimestamp;
  publishedAt: IsoTimestamp;
}

interface MemoryPackRow {
  id: string;
  scope_key: string;
  version: number;
  content_hash: string;
  entries_json: string;
  rendered_text: string;
  tokens: number;
  entry_count: number;
  published_session_id: string | null;
  status: MemoryPackStatus;
  pinned?: number;
  compiled_at: string;
  published_at: string;
}

function rowToRecord(row: MemoryPackRow): MemoryPackRecord {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    version: row.version,
    contentHash: row.content_hash,
    entries: JSON.parse(row.entries_json) as MemoryPackEntryRef[],
    renderedText: row.rendered_text,
    tokens: row.tokens as TokenCount,
    entryCount: row.entry_count,
    publishedSessionId: row.published_session_id,
    status: row.status,
    pinned: row.pinned === 1,
    compiledAt: row.compiled_at as IsoTimestamp,
    publishedAt: row.published_at as IsoTimestamp,
  };
}

export class MemoryPackRepository extends Repository {
  constructor(db: DbHandle) {
    super(db);
  }

  getPublished(scopeKey: string): MemoryPackRecord | null {
    const row = this.get<MemoryPackRow>(
      `SELECT * FROM memory_pack
        WHERE scope_key = $scope AND status = 'published'
        ORDER BY version DESC LIMIT 1`,
      { $scope: scopeKey },
    );
    return row ? rowToRecord(row) : null;
  }

  getById(id: string): MemoryPackRecord | null {
    const row = this.get<MemoryPackRow>('SELECT * FROM memory_pack WHERE id = $id', { $id: id });
    return row ? rowToRecord(row) : null;
  }

  getByVersion(scopeKey: string, version: number): MemoryPackRecord | null {
    const row = this.get<MemoryPackRow>(
      'SELECT * FROM memory_pack WHERE scope_key = $scope AND version = $version',
      { $scope: scopeKey, $version: version },
    );
    return row ? rowToRecord(row) : null;
  }

  // P4：回滚到历史版本 —— 把目标版本重新置为 published，当前 published 退役。
  //   不插入新行、不改 version，所以 cache 前缀会回到旧字节（这正是回滚的目的）。
  activate(scopeKey: string, version: number): MemoryPackRecord | null {
    const target = this.getByVersion(scopeKey, version);
    if (!target) return null;
    const tx = this.db.transaction(() => {
      this.run(
        `UPDATE memory_pack SET status = 'retired', pinned = 0
          WHERE scope_key = $scope AND status = 'published'`,
        { $scope: scopeKey },
      );
      this.run(`UPDATE memory_pack SET status = 'published', pinned = 1 WHERE id = $id`, {
        $id: target.id,
      });
    });
    tx();
    return this.getById(target.id);
  }

  list(scopeKey: string, limit = 20): MemoryPackRecord[] {
    const rows = this.all<MemoryPackRow>(
      `SELECT * FROM memory_pack WHERE scope_key = $scope
        ORDER BY version DESC LIMIT $limit`,
      { $scope: scopeKey, $limit: limit },
    );
    return rows.map(rowToRecord);
  }

  nextVersion(scopeKey: string): number {
    const row = this.get<{ v: number | null }>(
      'SELECT MAX(version) AS v FROM memory_pack WHERE scope_key = $scope',
      { $scope: scopeKey },
    );
    return (row?.v ?? 0) + 1;
  }

  // 发布新版本：旧 published → retired，新版本 → published（同一事务）
  publish(input: PublishMemoryPackInput): MemoryPackRecord {
    const now = input.publishedAt;
    const tx = this.db.transaction(() => {
      this.run(
        `UPDATE memory_pack SET status = 'retired', pinned = 0
          WHERE scope_key = $scope AND status = 'published'`,
        { $scope: input.scopeKey },
      );
      this.run(
        `INSERT INTO memory_pack
          (id, scope_key, version, content_hash, entries_json, rendered_text, tokens,
           entry_count, published_session_id, status, pinned, compiled_at, published_at)
         VALUES ($id, $scope, $version, $hash, $entries, $text, $tokens,
           $count, $session, 'published', 0, $compiled, $published)`,
        {
          $id: input.id,
          $scope: input.scopeKey,
          $version: input.version,
          $hash: input.contentHash,
          $entries: JSON.stringify(input.entries),
          $text: input.renderedText,
          $tokens: input.tokens,
          $count: input.entries.length,
          $session: input.publishedSessionId ?? null,
          $compiled: input.compiledAt,
          $published: now,
        },
      );
    });
    tx();
    const record = this.getById(input.id);
    if (!record) throw new Error(`memory pack publish failed: ${input.id}`);
    return record;
  }

  // 所有条目被删除 / 全部归档时，显式下线当前 pack（不插入新版本）
  retirePublished(scopeKey: string): boolean {
    const result = this.run(
      `UPDATE memory_pack SET status = 'retired', pinned = 0
        WHERE scope_key = $scope AND status = 'published'`,
      { $scope: scopeKey },
    );
    return result.changes > 0;
  }
}
