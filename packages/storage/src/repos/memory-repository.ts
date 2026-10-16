// SPEC §7.1-7.8 / §12.1 / §19 M3-06 — MemoryRepository 三层记忆存储
//   memory 表（§7.4 longterm + §7.5 project + §7.3 working 视情况）：
//     id / layer / kind / content / detail / scope_json / status / confidence /
//     hit_count / last_hit_at / created_at / updated_at / source_json /
//     supersedes / file_path / tags_json
//   working_memory 表（§7.3 四组件）：
//     session_id / component / item_key / payload / updated_at
//   session_file_touch 表（§7.3 FileTouchSet）：
//     session_id / path / op / count / last_at / summary
//
// §3.2 DI：Repository 注入到 kernel/MemoryService；不直接持有业务逻辑。

import type {
  FileTouchItem,
  FileTouchOp,
  IsoTimestamp,
  MemoryEntry,
  MemoryFilter,
  MemoryId,
  MemoryKind,
  MemoryLayer,
  MemoryScope,
  MemorySource,
  MemoryStatus,
  OpenQuestionItem,
  ScratchpadItem,
  SessionId,
  TodoItem,
  TodoPriority,
  TodoStatus,
} from '@shanhai/contracts';
import { Repository } from './repository.ts';

// ─── 1. memory 表行结构（§12.1）─────────────────────
export interface MemoryRow {
  id: string;
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  detail: string | null;
  scope_json: string;
  status: MemoryStatus;
  confidence: number;
  hit_count: number;
  last_hit_at: string | null;
  created_at: string;
  updated_at: string;
  source_json: string;
  supersedes: string | null;
  file_path: string | null;
  tags_json: string;
}

function rowToMemoryEntry(row: MemoryRow): MemoryEntry {
  const scope = JSON.parse(row.scope_json) as MemoryScope;
  const source = JSON.parse(row.source_json) as MemorySource;
  const tags = JSON.parse(row.tags_json) as string[];
  return {
    id: row.id as MemoryId,
    layer: row.layer,
    kind: row.kind,
    content: row.content,
    ...(row.detail !== null ? { detail: row.detail } : {}),
    scope,
    status: row.status,
    confidence: row.confidence,
    hitCount: row.hit_count,
    lastHitAt: (row.last_hit_at as IsoTimestamp | null) ?? null,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
    source,
    supersedes: (row.supersedes as MemoryId | null) ?? null,
    embeddingKey: null,
    tags,
  };
}

export interface CreateMemoryInput {
  id: MemoryId;
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  detail?: string;
  scope: MemoryScope;
  status: MemoryStatus;
  confidence: number;
  source: MemorySource;
  supersedes?: MemoryId | null;
  filePath?: string | null;
  tags: string[];
}

// ─── 2. MemoryRepository ────────────────────────────────
export class MemoryRepository extends Repository {
  create(input: CreateMemoryInput): MemoryEntry {
    const now = new Date().toISOString();
    this.run(
      `INSERT INTO memory (
        id, layer, kind, content, detail, scope_json, status, confidence,
        hit_count, last_hit_at, created_at, updated_at, source_json,
        supersedes, file_path, tags_json
      ) VALUES (
        $id, $layer, $kind, $content, $detail, $scope_json, $status, $confidence,
        0, NULL, $now, $now, $source_json,
        $supersedes, $file_path, $tags_json
      )`,
      {
        $id: input.id,
        $layer: input.layer,
        $kind: input.kind,
        $content: input.content,
        $detail: input.detail ?? null,
        $scope_json: JSON.stringify(input.scope),
        $status: input.status,
        $confidence: input.confidence,
        $now: now,
        $source_json: JSON.stringify(input.source),
        $supersedes: input.supersedes ?? null,
        $file_path: input.filePath ?? null,
        $tags_json: JSON.stringify(input.tags),
      },
    );
    const row = this.get<MemoryRow>('SELECT * FROM memory WHERE id = $id', { $id: input.id });
    if (!row) throw new Error('memory entry not found after insert');
    return rowToMemoryEntry(row);
  }

  getById(id: MemoryId): MemoryEntry | null {
    const row = this.get<MemoryRow>('SELECT * FROM memory WHERE id = $id', { $id: id });
    return row ? rowToMemoryEntry(row) : null;
  }

  // §7.6 去重 / §7.7 召回 / §7.8 面板通用查询
  list(filter: MemoryFilter = {}): MemoryEntry[] {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.layer && filter.layer.length > 0) {
      where.push(`layer IN (${filter.layer.map((_, i) => `$layer${i}`).join(',')})`);
      filter.layer.forEach((l, i) => {
        params[`$layer${i}`] = l;
      });
    }
    if (filter.kind && filter.kind.length > 0) {
      where.push(`kind IN (${filter.kind.map((_, i) => `$kind${i}`).join(',')})`);
      filter.kind.forEach((k, i) => {
        params[`$kind${i}`] = k;
      });
    }
    if (filter.status && filter.status.length > 0) {
      where.push(`status IN (${filter.status.map((_, i) => `$status${i}`).join(',')})`);
      filter.status.forEach((s, i) => {
        params[`$status${i}`] = s;
      });
    }
    if (filter.scope?.projectKey) {
      where.push(`json_extract(scope_json,'$.projectKey') = $proj`);
      params['$proj'] = filter.scope.projectKey;
    }
    if (filter.scope?.userId) {
      where.push(`json_extract(scope_json,'$.userId') = $user`);
      params['$user'] = filter.scope.userId;
    }
    if (filter.searchText && filter.searchText.trim().length > 0) {
      where.push('(content LIKE $search OR detail LIKE $search OR tags_json LIKE $search)');
      params['$search'] = `%${filter.searchText.trim()}%`;
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = filter.limit ?? 100;
    params['$limit'] = limit;
    const rows = this.all<MemoryRow>(
      `SELECT * FROM memory ${whereClause} ORDER BY updated_at DESC LIMIT $limit`,
      params,
    );
    return rows.map(rowToMemoryEntry);
  }

  // §7.6 去重：返回同 scope + 同 kind 下的活跃条目（向量相似度判定在 kernel 层做）
  findCandidatesForDedupe(opts: {
    kind: MemoryKind;
    scope: MemoryScope;
    statuses?: MemoryStatus[];
    limit?: number;
  }): MemoryEntry[] {
    const statuses = opts.statuses ?? ['active', 'candidate', 'pinned'];
    const where: string[] = ['kind = $kind'];
    const params: Record<string, unknown> = {
      $kind: opts.kind,
      $status0: statuses[0],
    };
    if (statuses.length === 1) {
      where.push('status = $status0');
    } else {
      where.push(`status IN (${statuses.map((_, i) => `$status${i}`).join(',')})`);
      statuses.forEach((s, i) => {
        params[`$status${i}`] = s;
      });
    }
    if (opts.scope.projectKey) {
      where.push(`json_extract(scope_json,'$.projectKey') = $proj`);
      params['$proj'] = opts.scope.projectKey;
    }
    if (opts.scope.userId) {
      where.push(`json_extract(scope_json,'$.userId') = $user`);
      params['$user'] = opts.scope.userId;
    }
    params['$limit'] = opts.limit ?? 200;
    const rows = this.all<MemoryRow>(
      `SELECT * FROM memory WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT $limit`,
      params,
    );
    return rows.map(rowToMemoryEntry);
  }

  // §7.7 recall 排序：先 status 优先级（pinned > active > candidate > archived），
  //   再 updated_at DESC
  recallByLayer(layer: MemoryLayer, scope: MemoryScope, limit: number): MemoryEntry[] {
    // v1.84 §B（修 B2）：fail-closed —— 任何 scope 维度都没传时直接返回空。
    //   原 else-if 链在没有 projectKey/userId 时不加 WHERE，导致整张 memory 表被全捞。
    //   配合 memory-store.matchesRecallScope 的 fail closed（双保险），
    //   caller 漏传 scope → recall 必返回空 → 不污染 LLM system prompt。
    if (!scope.projectKey && !scope.userId) return [];
    const params: Record<string, unknown> = {
      $layer: layer,
      $limit: limit,
    };
    const where: string[] = ['layer = $layer'];
    if (scope.projectKey) {
      where.push(`json_extract(scope_json,'$.projectKey') = $proj`);
      params['$proj'] = scope.projectKey;
    } else if (scope.userId) {
      where.push(`json_extract(scope_json,'$.userId') = $user`);
      params['$user'] = scope.userId;
    }
    const rows = this.all<MemoryRow>(
      `SELECT * FROM memory WHERE ${where.join(' AND ')}
         AND status IN ('pinned','active','candidate')
       ORDER BY
         CASE status WHEN 'pinned' THEN 0 WHEN 'active' THEN 1 WHEN 'candidate' THEN 2 ELSE 3 END,
         updated_at DESC
       LIMIT $limit`,
      params,
    );
    return rows.map(rowToMemoryEntry);
  }

  // §7.6 状态转换
  promote(id: MemoryId): void {
    const now = new Date().toISOString();
    this.run('UPDATE memory SET status = $status, updated_at = $now WHERE id = $id', {
      $status: 'active',
      $now: now,
      $id: id,
    });
  }

  reject(id: MemoryId): void {
    const now = new Date().toISOString();
    this.run('UPDATE memory SET status = $status, updated_at = $now WHERE id = $id', {
      $status: 'rejected',
      $now: now,
      $id: id,
    });
  }

  // §7.6 守则 2：supersedes 旧条目 → archive
  archive(id: MemoryId): void {
    const now = new Date().toISOString();
    this.run('UPDATE memory SET status = $status, updated_at = $now WHERE id = $id', {
      $status: 'archived',
      $now: now,
      $id: id,
    });
  }

  // M2-清库存：批量归档符合规则的垃圾候选。
  //   规则（v1.87 默认）：hit_count=0 AND status='candidate' AND content 清理后字符 < 16。
  //   命中后 status='archived'，updated_at 同步刷新以维持 recallByLayer 排序不变。
  //   返回被归档的 id 列表（便于 IPC 回报数量）。
  archiveStale(opts: { minContentChars?: number; statuses?: MemoryStatus[] } = {}): MemoryId[] {
    const minChars = opts.minContentChars ?? 16;
    const statuses = opts.statuses ?? ['candidate'];
    const placeholders = statuses.map((_, i) => `$s${i}`).join(',');
    const params: Record<string, unknown> = {
      $min: minChars,
      $now: new Date().toISOString(),
      $archived: 'archived',
    };
    statuses.forEach((s, i) => {
      params[`$s${i}`] = s;
    });
    // SQLite 没有 LENGTH(中文) 等价于 JS 字符串长度的概念 —— 用 LENGTH 函数得到的字节数不靠谱，
    //   因此用 length(content)（字符数）。SQLite 默认 length() 返回字符数。
    const rows = this.all<{ id: string }>(
      `SELECT id FROM memory
         WHERE status IN (${placeholders})
           AND hit_count = 0
           AND length(content) < $min`,
      params,
    );
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id as MemoryId);
    const idPlaceholders = ids.map((_, i) => `$id${i}`).join(',');
    const updateParams: Record<string, unknown> = {
      $now: params['$now'],
      $archived: 'archived',
    };
    ids.forEach((id, i) => {
      updateParams[`$id${i}`] = id;
    });
    this.run(
      `UPDATE memory SET status = $archived, updated_at = $now WHERE id IN (${idPlaceholders})`,
      updateParams,
    );
    return ids;
  }

  pin(id: MemoryId): void {
    const now = new Date().toISOString();
    this.run('UPDATE memory SET status = $status, updated_at = $now WHERE id = $id', {
      $status: 'pinned',
      $now: now,
      $id: id,
    });
  }

  // §7.6 partial update（用于面板 / reflect 后再调整）
  patch(
    id: MemoryId,
    patch: {
      content?: string;
      detail?: string;
      status?: MemoryStatus;
      confidence?: number;
      tags?: string[];
    },
  ): void {
    const now = new Date().toISOString();
    const sets: string[] = ['updated_at = $now'];
    const params: Record<string, unknown> = { $now: now, $id: id };
    if (patch.content !== undefined) {
      sets.push('content = $content');
      params['$content'] = patch.content;
    }
    if (patch.detail !== undefined) {
      sets.push('detail = $detail');
      params['$detail'] = patch.detail;
    }
    if (patch.status !== undefined) {
      sets.push('status = $status');
      params['$status'] = patch.status;
    }
    if (patch.confidence !== undefined) {
      sets.push('confidence = $confidence');
      params['$confidence'] = patch.confidence;
    }
    if (patch.tags !== undefined) {
      sets.push('tags_json = $tags');
      params['$tags'] = JSON.stringify(patch.tags);
    }
    this.run(`UPDATE memory SET ${sets.join(', ')} WHERE id = $id`, params);
  }

  // §7.6 守则 2：supersedes 设置
  setSupersedes(id: MemoryId, supersedesId: MemoryId): void {
    this.run('UPDATE memory SET supersedes = $sup WHERE id = $id', {
      $sup: supersedesId,
      $id: id,
    });
  }

  remove(id: MemoryId): void {
    this.run('DELETE FROM memory WHERE id = $id', { $id: id });
  }

  // §7.7 hit tracking：召回命中后 ++
  recordHit(id: MemoryId): void {
    const now = new Date().toISOString();
    this.run(`UPDATE memory SET hit_count = hit_count + 1, last_hit_at = $now WHERE id = $id`, {
      $now: now,
      $id: id,
    });
  }

  // §16.2 longtermMaxActive 容量统计
  countActive(layer: MemoryLayer, scope: MemoryScope): number {
    const params: Record<string, unknown> = { $layer: layer };
    const where: string[] = ['layer = $layer', `status = 'active'`];
    if (scope.projectKey) {
      where.push(`json_extract(scope_json,'$.projectKey') = $proj`);
      params['$proj'] = scope.projectKey;
    }
    if (scope.userId) {
      where.push(`json_extract(scope_json,'$.userId') = $user`);
      params['$user'] = scope.userId;
    }
    const row = this.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM memory WHERE ${where.join(' AND ')}`,
      params,
    );
    return row?.n ?? 0;
  }

  // §7.6/M3-15 衰减评估：列出 active + pinned 条目按 hit_count + last_hit_at 排序
  listForDecay(layer: MemoryLayer, scope: MemoryScope, limit: number): MemoryEntry[] {
    const params: Record<string, unknown> = {
      $layer: layer,
      $limit: limit,
    };
    const where: string[] = ['layer = $layer', `status IN ('active','pinned')`];
    if (scope.projectKey) {
      where.push(`json_extract(scope_json,'$.projectKey') = $proj`);
      params['$proj'] = scope.projectKey;
    }
    if (scope.userId) {
      where.push(`json_extract(scope_json,'$.userId') = $user`);
      params['$user'] = scope.userId;
    }
    const rows = this.all<MemoryRow>(
      `SELECT * FROM memory WHERE ${where.join(' AND ')}
       ORDER BY (hit_count * 1.0 / (1 + (julianday('now') - julianday(COALESCE(last_hit_at, updated_at))))) ASC
       LIMIT $limit`,
      params,
    );
    return rows.map(rowToMemoryEntry);
  }
}

// ─── 3. working_memory 表（§7.3 四组件）─────────────
export interface WorkingMemoryRow {
  session_id: string;
  component: 'scratchpad' | 'todo' | 'file_touch' | 'open_question';
  item_key: string;
  payload: string;
  updated_at: string;
}

export type WorkingMemoryPayload =
  | { component: 'scratchpad'; item: ScratchpadItem }
  | { component: 'todo'; item: TodoItem }
  | { component: 'file_touch'; item: FileTouchItem }
  | { component: 'open_question'; item: OpenQuestionItem };

export class WorkingMemoryRepository extends Repository {
  upsert(sessionId: SessionId, payload: WorkingMemoryPayload): void {
    const now = new Date().toISOString();
    const key =
      payload.component === 'scratchpad' ||
      payload.component === 'todo' ||
      payload.component === 'open_question'
        ? payload.item.id
        : payload.component === 'file_touch'
          ? `${payload.item.path}::${payload.item.op}`
          : '';
    if (!key) throw new Error('working memory item requires a key');
    this.run(
      `INSERT INTO working_memory (session_id, component, item_key, payload, updated_at)
       VALUES ($sid, $comp, $key, $payload, $now)
       ON CONFLICT(session_id, component, item_key) DO UPDATE SET
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
      {
        $sid: sessionId,
        $comp: payload.component,
        $key: key,
        $payload: JSON.stringify(payload.item),
        $now: now,
      },
    );
  }

  remove(
    sessionId: SessionId,
    component: WorkingMemoryPayload['component'],
    itemKey: string,
  ): void {
    this.run(
      'DELETE FROM working_memory WHERE session_id = $sid AND component = $comp AND item_key = $key',
      { $sid: sessionId, $comp: component, $key: itemKey },
    );
  }

  clear(sessionId: SessionId, component?: WorkingMemoryPayload['component']): void {
    if (component) {
      this.run('DELETE FROM working_memory WHERE session_id = $sid AND component = $comp', {
        $sid: sessionId,
        $comp: component,
      });
    } else {
      this.run('DELETE FROM working_memory WHERE session_id = $sid', { $sid: sessionId });
    }
  }

  listByComponent(
    sessionId: SessionId,
    component: WorkingMemoryPayload['component'],
  ): WorkingMemoryPayload[] {
    const rows = this.all<WorkingMemoryRow>(
      `SELECT * FROM working_memory WHERE session_id = $sid AND component = $comp ORDER BY updated_at DESC`,
      { $sid: sessionId, $comp: component },
    );
    const out: WorkingMemoryPayload[] = [];
    for (const r of rows) {
      const item = JSON.parse(r.payload) as
        | ScratchpadItem
        | TodoItem
        | FileTouchItem
        | OpenQuestionItem;
      switch (component) {
        case 'scratchpad':
          out.push({ component, item: item as ScratchpadItem });
          break;
        case 'todo':
          out.push({ component, item: item as TodoItem });
          break;
        case 'file_touch':
          out.push({ component, item: item as FileTouchItem });
          break;
        case 'open_question':
          out.push({ component, item: item as OpenQuestionItem });
          break;
      }
    }
    return out;
  }

  // §7.3「本会话触碰文件」面板用
  recordFileTouch(opts: {
    sessionId: SessionId;
    path: string;
    op: FileTouchOp;
    summary?: string;
    now?: IsoTimestamp;
  }): void {
    const now = opts.now ?? (new Date().toISOString() as IsoTimestamp);
    this.run(
      `INSERT INTO session_file_touch (session_id, path, op, count, last_at, summary)
       VALUES ($sid, $path, $op, 1, $now, $summary)
       ON CONFLICT(session_id, path, op) DO UPDATE SET
         count = count + 1,
         last_at = excluded.last_at,
         summary = COALESCE(excluded.summary, summary)`,
      {
        $sid: opts.sessionId,
        $path: opts.path,
        $op: opts.op,
        $now: now,
        $summary: opts.summary ?? null,
      },
    );
  }

  listFileTouches(sessionId: SessionId, limit = 100): FileTouchItem[] {
    const rows = this.all<{
      path: string;
      op: FileTouchOp;
      count: number;
      last_at: string;
      summary: string | null;
    }>(
      `SELECT path, op, count, last_at, summary FROM session_file_touch
       WHERE session_id = $sid ORDER BY last_at DESC LIMIT $limit`,
      { $sid: sessionId, $limit: limit },
    );
    return rows.map((r) => {
      const base: FileTouchItem = {
        path: r.path,
        op: r.op,
        count: r.count,
        lastAt: r.last_at as IsoTimestamp,
      };
      return r.summary !== null ? { ...base, summary: r.summary } : base;
    });
  }
}

// ─── 4. 记忆状态守卫 ─────────────────────────────────────
export function ensureValidStatus(status: string): asserts status is MemoryStatus {
  const allowed: MemoryStatus[] = ['candidate', 'active', 'pinned', 'archived', 'rejected'];
  if (!allowed.includes(status as MemoryStatus)) {
    throw new Error(`invalid memory status: ${status}`);
  }
}

export function ensureValidLayer(layer: string): asserts layer is MemoryLayer {
  const allowed: MemoryLayer[] = ['working', 'longterm', 'project'];
  if (!allowed.includes(layer as MemoryLayer)) {
    throw new Error(`invalid memory layer: ${layer}`);
  }
}

export function ensureValidKind(kind: string): asserts kind is MemoryKind {
  const allowed: MemoryKind[] = [
    'user_preference',
    'correction',
    'code_style',
    'project_convention',
    'architecture_fact',
    'api_contract',
    'workflow',
    'pitfall',
    'decision',
    'environment',
  ];
  if (!allowed.includes(kind as MemoryKind)) {
    throw new Error(`invalid memory kind: ${kind}`);
  }
}

export function ensureValidTodoStatus(s: string): asserts s is TodoStatus {
  const allowed: TodoStatus[] = ['pending', 'in_progress', 'done', 'cancelled'];
  if (!allowed.includes(s as TodoStatus)) {
    throw new Error(`invalid todo status: ${s}`);
  }
}

export function ensureValidTodoPriority(p: string): asserts p is TodoPriority {
  const allowed: TodoPriority[] = ['low', 'medium', 'high'];
  if (!allowed.includes(p as TodoPriority)) {
    throw new Error(`invalid todo priority: ${p}`);
  }
}

export function ensureValidFileTouchOp(op: string): asserts op is FileTouchOp {
  const allowed: FileTouchOp[] = ['read', 'write', 'delete', 'move'];
  if (!allowed.includes(op as FileTouchOp)) {
    throw new Error(`invalid file touch op: ${op}`);
  }
}
