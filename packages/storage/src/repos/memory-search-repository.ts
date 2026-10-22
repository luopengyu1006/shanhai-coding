// P1 — 记忆检索索引：FTS5 倒排 + 向量 BLOB
//
// 设计：
//   * FTS5 使用 unicode61 tokenizer（不依赖 trigram 编译选项），
//     中文按「汉字 bigram」、英文按「词」在 JS 侧预分词后写入 content_tokens。
//     —— SQLite 的 unicode61 不会切分中文，整句会被当成一个 token。
//   * 索引同步走 MemoryStore（upsert / remove），本 repo 不感知业务写入时机；
//     `ensureFtsIndexed` 用行数对账兜底（面板 / 外部写入 / 历史数据升级）。
//   * 向量以 Float32 BLOB 落库，检索时在 Node 侧算余弦；sqlite-vec 就绪后可平滑替换。
//
// §3.2 DI：本 repo 只做存储与倒排查询，不依赖 kernel；kernel 的 RecallEngine 消费它。

import { randomUUID } from 'node:crypto';
import type {
  MemoryEntry,
  MemoryExposureView,
  MemoryId,
  MemoryLayer,
  MemoryRecallChannelScores,
  MemoryScope,
  MemoryStatus,
} from '@shanhai/contracts';
import type { DbHandle } from '../db/connection.ts';
import { type MemoryRow, rowToMemoryEntry } from './memory-repository.ts';
import { Repository } from './repository.ts';

// ─── 1. 分词（FTS 写入与查询共用）─────────────────────
//   中文：连续汉字段落切成 bigram（长度 1 保留单字）
//   英文：小写字母/数字/下划线，长度 ≥ 2 才保留
//   例：「用 pnpm 管理依赖」→ ['pnpm','用管','管理','理依','依赖']
export function tokenizeForMemoryFts(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const out: string[] = [];
  const re = /[\p{Script=Han}]+|[a-z0-9_]+/gu;
  for (const match of normalized.matchAll(re)) {
    const chunk = match[0];
    if (/^\p{Script=Han}+$/u.test(chunk)) {
      if (chunk.length === 1) {
        out.push(chunk);
      } else {
        for (let i = 0; i < chunk.length - 1; i += 1) {
          out.push(chunk.slice(i, i + 2));
        }
      }
      continue;
    }
    if (chunk.length >= 2) out.push(chunk);
  }
  return out;
}

// 查询侧分词：与写入共用规则，但去重 + 限量。
//   * 用户粘贴长文本时，几十个 bigram 的 OR 查询会让 FTS5 变慢
//   * 重复 token 对 bm25 没有意义
export const MAX_FTS_QUERY_TOKENS = 32;
// FTS 行数对账节流窗口
export const FTS_ENSURE_INTERVAL_MS = 60_000;

export function tokenizeForMemoryFtsQuery(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokenizeForMemoryFts(text)) {
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= MAX_FTS_QUERY_TOKENS) break;
  }
  return out;
}

// ─── 2. 向量编解码 ────────────────────────────────────
export function encodeVector(vec: readonly number[]): Buffer {
  const f32 = new Float32Array(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function decodeVector(buf: Uint8Array): Float32Array {
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(copy);
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

// ─── 3. 查询输入 ──────────────────────────────────────
export interface FtsHit {
  id: MemoryId;
  // bm25 原始值（越小越相关）；调用方只用排序位次
  rawScore: number;
}

export interface ListCandidatesOptions {
  layers: readonly MemoryLayer[];
  scope: MemoryScope;
  statuses?: readonly MemoryStatus[];
  limit: number;
}

export interface SearchFtsOptions {
  scope: MemoryScope;
  limit: number;
  // P4：归档条目做影子召回时需要放宽状态过滤
  statuses?: readonly MemoryStatus[];
}

// ─── 4. MemorySearchRepository ────────────────────────
export class MemorySearchRepository extends Repository {
  // 行数对账的节流：检索是高频路径，不能每次 searchFts 都 COUNT(*) 两张表
  private lastEnsureAtMs = -Infinity;

  constructor(db: DbHandle) {
    super(db);
  }

  // ─── 4.1 FTS 同步 ──────────────────────────────────
  upsert(entry: MemoryEntry): void {
    this.upsertTokens(entry.id, entry.content, entry.detail ?? null);
  }

  remove(id: MemoryId): void {
    this.run('DELETE FROM memory_fts WHERE id = $id', { $id: id });
  }

  private upsertTokens(id: string, content: string, detail: string | null): void {
    this.run('DELETE FROM memory_fts WHERE id = $id', { $id: id });
    this.run('INSERT INTO memory_fts (id, content_tokens, detail_tokens) VALUES ($id, $c, $d)', {
      $id: id,
      $c: tokenizeForMemoryFts(content).join(' '),
      $d: detail ? tokenizeForMemoryFts(detail).join(' ') : '',
    });
  }

  /**
   * 行数对账：memory 与 memory_fts 行数不一致 → 全量重建。
   *   - 历史库升级后第一次检索
   *   - 面板 / 外部工具绕过 MemoryStore 写入
   *   - 索引写入中途失败
   * 2000 条以内的重建是毫秒级；不必为上万条优化（longtermMaxActive 默认 2000）。
   */
  ensureFtsIndexed(): { rebuilt: boolean; indexed: number } {
    const mem = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory');
    const fts = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_fts');
    const memCount = mem?.n ?? 0;
    const ftsCount = fts?.n ?? 0;
    if (memCount === ftsCount) return { rebuilt: false, indexed: ftsCount };

    // 2000 条以内的重建一次性包进事务，避免 4000 次 autocommit 拖慢启动。
    const rebuild = this.db.transaction(() => {
      this.run('DELETE FROM memory_fts');
      const rows = this.all<{ id: string; content: string; detail: string | null }>(
        'SELECT id, content, detail FROM memory',
      );
      for (const row of rows) {
        this.upsertTokens(row.id, row.content, row.detail);
      }
      return rows.length;
    });
    const indexed = rebuild();
    return { rebuilt: true, indexed };
  }

  /**
   * searchFts 用的节流版本：60 秒内只对账一次。
   *   - 正常使用时 memory 与 memory_fts 由 MemoryStore 同步写入，行数不会漂移
   *   - 外部写入/升级只可能偶尔发生，晚 60 秒重建完全可以接受
   * 返回 null 表示本轮跳过检查。
   */
  maybeEnsureFtsIndexed(nowMs = Date.now()): { rebuilt: boolean; indexed: number } | null {
    if (nowMs - this.lastEnsureAtMs < FTS_ENSURE_INTERVAL_MS) return null;
    this.lastEnsureAtMs = nowMs;
    return this.ensureFtsIndexed();
  }

  // ─── 4.2 FTS 查询 ──────────────────────────────────
  searchFts(query: string, opts: SearchFtsOptions): FtsHit[] {
    const tokens = tokenizeForMemoryFtsQuery(query);
    if (tokens.length === 0) return [];
    this.maybeEnsureFtsIndexed();

    // 每个 token 加引号，防止 FTS5 语法注入；token 只含汉字/字母/数字/下划线。
    const match = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    const { clause, params } = buildScopeClause(opts.scope);
    if (clause === null) return [];
    params['$q'] = match;
    params['$limit'] = opts.limit;
    const statuses = opts.statuses ?? (['pinned', 'active', 'candidate'] as const);
    const statusPlaceholders = statuses.map((_, i) => `$status${i}`).join(',');
    statuses.forEach((s, i) => {
      params[`$status${i}`] = s;
    });

    const rows = this.all<{ id: string; raw_score: number }>(
      `SELECT m.id AS id, bm25(memory_fts) AS raw_score
         FROM memory_fts
         JOIN memory m ON m.id = memory_fts.id
        WHERE memory_fts MATCH $q
          AND m.status IN (${statusPlaceholders})
          AND ${clause}
        ORDER BY raw_score ASC
        LIMIT $limit`,
      params,
    );
    return rows.map((r) => ({ id: r.id as MemoryId, rawScore: r.raw_score }));
  }

  // ─── 4.3 候选池 ────────────────────────────────────
  listCandidates(opts: ListCandidatesOptions): MemoryEntry[] {
    const { clause, params } = buildScopeClause(opts.scope);
    if (clause === null) return [];
    const layers = opts.layers.length > 0 ? opts.layers : (['longterm', 'project'] as const);
    const statuses =
      opts.statuses && opts.statuses.length > 0
        ? [...opts.statuses]
        : (['pinned', 'active', 'candidate'] as MemoryStatus[]);

    const layerPlaceholders = layers.map((_, i) => `$layer${i}`).join(',');
    layers.forEach((l, i) => {
      params[`$layer${i}`] = l;
    });
    const statusPlaceholders = statuses.map((_, i) => `$status${i}`).join(',');
    statuses.forEach((s, i) => {
      params[`$status${i}`] = s;
    });
    params['$limit'] = opts.limit;

    const rows = this.all<MemoryRow>(
      `SELECT m.* FROM memory m
        WHERE m.layer IN (${layerPlaceholders})
          AND status IN (${statusPlaceholders})
          AND ${clause}
        ORDER BY
          CASE status WHEN 'pinned' THEN 0 WHEN 'active' THEN 1 WHEN 'candidate' THEN 2 ELSE 3 END,
          updated_at DESC
        LIMIT $limit`,
      params,
    );
    return rows.map(rowToMemoryEntry);
  }

  // ─── 4.4 向量 ──────────────────────────────────────
  hasVector(entryId: MemoryId): boolean {
    const row = this.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM memory_vec WHERE entry_id = $id',
      { $id: entryId },
    );
    return (row?.n ?? 0) > 0;
  }

  upsertVector(entryId: MemoryId, model: string, dims: number, vector: readonly number[]): void {
    this.run(
      `INSERT INTO memory_vec (entry_id, model, dims, vector, updated_at)
       VALUES ($id, $model, $dims, $vec, $now)
       ON CONFLICT(entry_id) DO UPDATE SET
         model = excluded.model,
         dims = excluded.dims,
         vector = excluded.vector,
         updated_at = excluded.updated_at`,
      {
        $id: entryId,
        $model: model,
        $dims: dims,
        $vec: encodeVector(vector),
        $now: new Date().toISOString(),
      },
    );
  }

  getVectors(ids: readonly MemoryId[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    if (ids.length === 0) return out;
    const placeholders = ids.map((_, i) => `$id${i}`).join(',');
    const params: Record<string, unknown> = {};
    ids.forEach((id, i) => {
      params[`$id${i}`] = id;
    });
    const rows = this.all<{ entry_id: string; vector: Uint8Array }>(
      `SELECT entry_id, vector FROM memory_vec WHERE entry_id IN (${placeholders})`,
      params,
    );
    for (const row of rows) out.set(row.entry_id, decodeVector(row.vector));
    return out;
  }

  listEntryIdsWithoutVector(limit: number): MemoryId[] {
    const rows = this.all<{ id: string }>(
      `SELECT m.id AS id
         FROM memory m
         LEFT JOIN memory_vec v ON v.entry_id = m.id
        WHERE v.entry_id IS NULL
          AND m.status IN ('pinned','active','candidate')
        LIMIT $limit`,
      { $limit: limit },
    );
    return rows.map((r) => r.id as MemoryId);
  }

  // ─── 4.5 曝光日志写入（P0）───────────────────────────
  logExposures(
    rows: ReadonlyArray<{
      runId?: string;
      sessionId: string;
      entryId: string;
      turnIndex: number;
      zone: string;
      rank: number;
      score: number;
      channels: { fts: number; vector: number; prior: number };
      tokens: number;
      injected: boolean;
    }>,
  ): void {
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    // better-sqlite3 命名参数用 @name + 裸键，避免依赖 Repository 的 $ 前缀归一化。
    const insert = this.db.prepare(
      `INSERT INTO memory_exposure
       (id, run_id, session_id, entry_id, turn_index, zone, rank, score, channels_json, tokens, injected, created_at)
       VALUES (@id, @run, @session, @entry, @turn, @zone, @rank, @score, @channels, @tokens, @injected, @now)`,
    );
    const writeAll = this.db.transaction(() => {
      for (const row of rows) {
        insert.run({
          id: randomUUID(),
          run: row.runId ?? null,
          session: row.sessionId,
          entry: row.entryId,
          turn: row.turnIndex,
          zone: row.zone,
          rank: row.rank,
          score: row.score,
          channels: JSON.stringify(row.channels),
          tokens: row.tokens,
          injected: row.injected ? 1 : 0,
          now,
        });
      }
    });
    writeAll();
  }

  // ─── 4.6 曝光读取（P3「为什么注入」/ 归因）──────────
  listExposuresByEntry(entryId: MemoryId, limit = 10): MemoryExposureView[] {
    const rows = this.all<{
      run_id: string | null;
      session_id: string;
      turn_index: number;
      zone: string;
      rank: number;
      score: number;
      channels_json: string;
      tokens: number;
      injected: number;
      created_at: string;
    }>(
      `SELECT run_id, session_id, turn_index, zone, rank, score, channels_json,
              tokens, injected, created_at
         FROM memory_exposure
        WHERE entry_id = $id
        ORDER BY created_at DESC, rowid DESC
        LIMIT $limit`,
      { $id: entryId, $limit: limit },
    );
    return rows.map((row) => ({
      runId: row.run_id,
      sessionId: row.session_id,
      turnIndex: row.turn_index,
      zone: row.zone,
      rank: row.rank,
      score: row.score,
      channels: parseChannels(row.channels_json),
      tokens: row.tokens,
      injected: row.injected === 1,
      createdAt: row.created_at as MemoryExposureView['createdAt'],
    }));
  }

  listRunExposureEntryIds(runId: string): MemoryId[] {
    const rows = this.all<{ entry_id: string }>(
      `SELECT DISTINCT entry_id FROM memory_exposure
        WHERE run_id = $run AND injected = 1`,
      { $run: runId },
    );
    return rows.map((r) => r.entry_id as MemoryId);
  }

  // P4：归档复活判定 —— 最近 N 天内的影子召回曝光次数
  countExposuresSince(entryId: MemoryId, sinceIso: string, zone?: string): number {
    const row = this.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM memory_exposure
        WHERE entry_id = $id AND created_at >= $since
        ${zone ? 'AND zone = $zone' : ''}`,
      { $id: entryId, $since: sinceIso, ...(zone ? { $zone: zone } : {}) },
    );
    return row?.n ?? 0;
  }

  latestRunForSession(sessionId: string, excludeRunId?: string): string | null {
    const row = this.get<{ run_id: string }>(
      `SELECT run_id FROM memory_exposure
        WHERE session_id = $session
          AND run_id IS NOT NULL
          AND injected = 1
          ${excludeRunId ? 'AND run_id != $exclude' : ''}
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1`,
      {
        $session: sessionId,
        ...(excludeRunId ? { $exclude: excludeRunId } : {}),
      },
    );
    return row?.run_id ?? null;
  }

  // ─── 4.7 归因信号落库（P3）──────────────────────────
  logOutcomes(
    rows: ReadonlyArray<{
      runId?: string;
      sessionId: string;
      entryId: string;
      signal: string;
      reward: number;
      weight: number;
      evidence?: Record<string, unknown>;
    }>,
  ): void {
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    const insert = this.db.prepare(
      `INSERT INTO memory_outcome
       (id, run_id, session_id, entry_id, signal, reward, weight, evidence_json, created_at)
       VALUES (@id, @run, @session, @entry, @signal, @reward, @weight, @evidence, @now)`,
    );
    const writeAll = this.db.transaction(() => {
      for (const row of rows) {
        insert.run({
          id: randomUUID(),
          run: row.runId ?? null,
          session: row.sessionId,
          entry: row.entryId,
          signal: row.signal,
          reward: row.reward,
          weight: row.weight,
          evidence: row.evidence ? JSON.stringify(row.evidence) : null,
          now,
        });
      }
    });
    writeAll();
  }

  // ─── 4.8 观测数据保留策略 ───────────────────────────
  //   曝光/归因是 append-only 日志，长期使用会无限增长；
  //   只保留最近窗口即可支撑 utility EMA 与「为什么注入」。
  pruneExposures(beforeIso: string, limit = 5000): number {
    const info = this.run(
      `DELETE FROM memory_exposure
        WHERE rowid IN (
          SELECT rowid FROM memory_exposure
           WHERE created_at < $before
           ORDER BY created_at ASC
           LIMIT $limit
        )`,
      { $before: beforeIso, $limit: limit },
    );
    return info.changes;
  }

  pruneOutcomes(beforeIso: string, limit = 5000): number {
    const info = this.run(
      `DELETE FROM memory_outcome
        WHERE rowid IN (
          SELECT rowid FROM memory_outcome
           WHERE created_at < $before
           ORDER BY created_at ASC
           LIMIT $limit
        )`,
      { $before: beforeIso, $limit: limit },
    );
    return info.changes;
  }
}

function parseChannels(json: string): MemoryRecallChannelScores {
  try {
    const parsed = JSON.parse(json) as Partial<MemoryRecallChannelScores>;
    return {
      fts: Number(parsed.fts ?? 0),
      vector: Number(parsed.vector ?? 0),
      prior: Number(parsed.prior ?? 0),
    };
  } catch {
    return { fts: 0, vector: 0, prior: 0 };
  }
}

// ─── 5. scope SQL ────────────────────────────────────
function buildScopeClause(scope: MemoryScope): {
  clause: string | null;
  params: Record<string, unknown>;
} {
  const params: Record<string, unknown> = {};
  if (scope.projectKey && scope.userId) {
    params['$proj'] = scope.projectKey;
    params['$user'] = scope.userId;
    return {
      clause: `(
        (json_extract(m.scope_json,'$.projectKey') IS NOT NULL
          AND json_extract(m.scope_json,'$.projectKey') = $proj)
        OR (json_extract(m.scope_json,'$.projectKey') IS NULL
          AND json_extract(m.scope_json,'$.userId') = $user)
      )`,
      params,
    };
  }
  if (scope.projectKey) {
    params['$proj'] = scope.projectKey;
    return { clause: `json_extract(m.scope_json,'$.projectKey') = $proj`, params };
  }
  if (scope.userId) {
    params['$user'] = scope.userId;
    return {
      clause: `json_extract(m.scope_json,'$.projectKey') IS NULL
        AND json_extract(m.scope_json,'$.userId') = $user`,
      params,
    };
  }
  return { clause: null, params };
}
