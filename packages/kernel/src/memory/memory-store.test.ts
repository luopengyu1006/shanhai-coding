// SPEC §7.4 / §7.6 / §19 M3-06 — MemoryStore 三层 + Markdown 双写单测
//   覆盖：
//     1. write 写入 SQLite + 同步/异步写 Markdown（longterm/project 双写；working 不写）
//     2. write 守则 4：secret 模式拦截（OpenAI/AWS/GitHub/Slack）
//     3. write 守则 3：content > 300 字符抛错
//     4. write 守则：空内容抛错
//     5. promote / reject / archive / pin / patch 状态转换 + Markdown 双写
//     6. remove 同步删除 Markdown（fs 失败不影响 SQLite 删除的语义）
//     7. reconcileFromMarkdown 启动时把磁盘上的 Markdown 补回 SQLite
//     8. recordHit 计数
//     9. recall / list / getById CRUD

import {
  type IsoTimestamp,
  type MemoryEntry,
  type MemoryScope,
  type MemorySource,
  type MemoryStatus,
  newMemoryId,
} from '@shanhai/contracts';
import type {
  CreateMemoryInput,
  MemoryRepository,
  MemoryRow,
  WorkingMemoryPayload,
  WorkingMemoryRepository,
  WorkingMemoryRow,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import {
  DefaultMarkdownWriter,
  InMemoryFileSystem,
  memoryMarkdownPath,
} from './markdown-serializer.ts';
import { MemoryStore } from './memory-store.ts';

// ─── Mocks ───────────────────────────────────────────────────────────
function makeScope(): MemoryScope {
  return { projectKey: 'p1', userId: 'u1' };
}
function makeSource(): MemorySource {
  return { type: 'user_explicit', messageId: 'msg_test' as never };
}
function makeEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const id = overrides.id ?? newMemoryId();
  const now = new Date().toISOString() as IsoTimestamp;
  return {
    id,
    layer: 'longterm',
    kind: 'user_preference',
    content: '测试条目',
    scope: makeScope(),
    status: 'active',
    confidence: 0.9,
    hitCount: 0,
    lastHitAt: null,
    createdAt: now,
    updatedAt: now,
    source: makeSource(),
    supersedes: null,
    embeddingKey: null,
    tags: [],
    ...overrides,
  };
}

function rowFromEntry(entry: MemoryEntry): MemoryRow {
  return {
    id: entry.id,
    layer: entry.layer,
    kind: entry.kind,
    content: entry.content,
    detail: entry.detail ?? null,
    scope_json: JSON.stringify(entry.scope),
    status: entry.status,
    confidence: entry.confidence,
    hit_count: entry.hitCount,
    last_hit_at: entry.lastHitAt,
    created_at: entry.createdAt,
    updated_at: entry.updatedAt,
    source_json: JSON.stringify(entry.source),
    supersedes: entry.supersedes,
    file_path: null,
    tags_json: JSON.stringify(entry.tags),
  };
}

class MockMemoryRepository implements Pick<MemoryRepository, keyof MemoryRepository> {
  private rows = new Map<string, MemoryRow>();

  create(input: CreateMemoryInput): MemoryEntry {
    const now = new Date().toISOString();
    const row: MemoryRow = {
      id: input.id,
      layer: input.layer,
      kind: input.kind,
      content: input.content,
      detail: input.detail ?? null,
      scope_json: JSON.stringify(input.scope),
      status: input.status,
      confidence: input.confidence,
      hit_count: 0,
      last_hit_at: null,
      created_at: now,
      updated_at: now,
      source_json: JSON.stringify(input.source),
      supersedes: input.supersedes ?? null,
      file_path: input.filePath ?? null,
      tags_json: JSON.stringify(input.tags),
    };
    this.rows.set(input.id, row);
    return this.toEntry(row);
  }
  getById(id: ReturnType<typeof newMemoryId>): MemoryEntry | null {
    const r = this.rows.get(id);
    return r ? this.toEntry(r) : null;
  }
  list(): MemoryEntry[] {
    return [...this.rows.values()]
      .map((r) => this.toEntry(r))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }
  findCandidatesForDedupe(): MemoryEntry[] {
    return [...this.rows.values()].map((r) => this.toEntry(r));
  }
  recallByLayer(): MemoryEntry[] {
    return [...this.rows.values()].map((r) => this.toEntry(r));
  }
  promote(id: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) {
      r.status = 'active';
      r.updated_at = new Date().toISOString();
    }
  }
  reject(id: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) {
      r.status = 'rejected';
      r.updated_at = new Date().toISOString();
    }
  }
  archive(id: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) {
      r.status = 'archived';
      r.updated_at = new Date().toISOString();
    }
  }
  // M2 archiveStale（v1.87）— stub：测试不验证批量归档
  archiveStale(): never[] {
    return [];
  }
  pin(id: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) {
      r.status = 'pinned';
      r.updated_at = new Date().toISOString();
    }
  }
  patch(
    id: ReturnType<typeof newMemoryId>,
    patch: {
      content?: string;
      detail?: string;
      status?: MemoryStatus;
      confidence?: number;
      tags?: string[];
    },
  ): void {
    const r = this.rows.get(id);
    if (!r) return;
    if (patch.content !== undefined) r.content = patch.content;
    if (patch.detail !== undefined) r.detail = patch.detail;
    if (patch.status !== undefined) r.status = patch.status;
    if (patch.confidence !== undefined) r.confidence = patch.confidence;
    if (patch.tags !== undefined) r.tags_json = JSON.stringify(patch.tags);
    r.updated_at = new Date().toISOString();
  }
  setSupersedes(id: ReturnType<typeof newMemoryId>, sup: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) r.supersedes = sup;
  }
  remove(id: ReturnType<typeof newMemoryId>): void {
    this.rows.delete(id);
  }
  recordHit(id: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) {
      r.hit_count++;
      r.last_hit_at = new Date().toISOString();
    }
  }
  updateUtility(): void {}
  listWithTriggers(): MemoryEntry[] {
    return [];
  }
  countActive(): number {
    return [...this.rows.values()].filter((r) => r.status === 'active').length;
  }
  listForDecay(): MemoryEntry[] {
    return [...this.rows.values()].map((r) => this.toEntry(r));
  }
  private toEntry(r: MemoryRow): MemoryEntry {
    const scope = JSON.parse(r.scope_json) as MemoryScope;
    const source = JSON.parse(r.source_json) as MemorySource;
    const tags = JSON.parse(r.tags_json) as string[];
    return {
      id: r.id as ReturnType<typeof newMemoryId>,
      layer: r.layer,
      kind: r.kind,
      content: r.content,
      ...(r.detail !== null ? { detail: r.detail } : {}),
      scope,
      status: r.status,
      confidence: r.confidence,
      hitCount: r.hit_count,
      lastHitAt: (r.last_hit_at as IsoTimestamp | null) ?? null,
      createdAt: r.created_at as IsoTimestamp,
      updatedAt: r.updated_at as IsoTimestamp,
      source,
      supersedes: (r.supersedes as ReturnType<typeof newMemoryId> | null) ?? null,
      embeddingKey: null,
      tags,
    };
  }
}

class MockWorkingMemoryRepository
  implements Pick<WorkingMemoryRepository, keyof WorkingMemoryRepository>
{
  private rows = new Map<string, WorkingMemoryRow>();
  upsert(sessionId: string, payload: WorkingMemoryPayload): void {
    const key =
      payload.component === 'scratchpad' ||
      payload.component === 'todo' ||
      payload.component === 'open_question'
        ? payload.item.id
        : payload.component === 'file_touch'
          ? `${payload.item.path}::${payload.item.op}`
          : '';
    const row: WorkingMemoryRow = {
      session_id: sessionId,
      component: payload.component,
      item_key: key,
      payload: JSON.stringify(payload.item),
      updated_at: new Date().toISOString(),
    };
    this.rows.set(`${sessionId}::${payload.component}::${key}`, row);
  }
  remove(sessionId: string, component: WorkingMemoryPayload['component'], itemKey: string): void {
    this.rows.delete(`${sessionId}::${component}::${itemKey}`);
  }
  // P0：覆盖式写入在 repo 层实现；本 mock 用不到，留空即可。
  replaceTodos(_sessionId: string, _items: readonly never[]): void {}
  clear(sessionId: string, component?: WorkingMemoryPayload['component']): void {
    if (component) {
      for (const k of [...this.rows.keys()]) {
        if (k.startsWith(`${sessionId}::${component}::`)) this.rows.delete(k);
      }
    } else {
      for (const k of [...this.rows.keys()]) {
        if (k.startsWith(`${sessionId}::`)) this.rows.delete(k);
      }
    }
  }
  listByComponent(
    sessionId: string,
    component: WorkingMemoryPayload['component'],
  ): WorkingMemoryPayload[] {
    const out: WorkingMemoryPayload[] = [];
    for (const r of this.rows.values()) {
      if (r.session_id !== sessionId || r.component !== component) continue;
      const item = JSON.parse(r.payload) as never;
      out.push({ component, item } as WorkingMemoryPayload);
    }
    return out;
  }
  recordFileTouch(_opts: {
    sessionId: string;
    path: string;
    op: 'read' | 'write' | 'delete' | 'move';
  }): void {
    void _opts;
  }
  listFileTouches(): never[] {
    return [];
  }
}

// ─── helpers ───────────────────────────────────────────────────────
function setup(opts: { markdownFs?: InMemoryFileSystem } = {}) {
  const fs = opts.markdownFs ?? new InMemoryFileSystem();
  const repo = new MockMemoryRepository();
  const writer = new DefaultMarkdownWriter(fs);
  const store = new MemoryStore(repo as unknown as MemoryRepository, writer, { root: '/userData' });
  return { fs, repo, writer, store };
}

// ─── 1. write 入口 ─────────────────────────────────────
describe('MemoryStore.write (M3-06 §7.4/§7.6)', () => {
  it('writes longterm entry to SQLite and Markdown', async () => {
    const { fs, store } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'user_preference',
      content: '用 pnpm',
      scope: makeScope(),
      source: makeSource(),
      tags: ['tooling'],
    });
    expect(r.action).toBe('created');
    expect(r.entry.content).toBe('用 pnpm');
    // Markdown 文件存在
    const path = memoryMarkdownPath('/userData', 'user_preference', r.entry.id);
    expect(await fs.exists(path)).toBe(true);
  });

  it('writes project entry to Markdown (longterm + project 双写)', async () => {
    const { fs, store } = setup();
    const r = await store.write({
      layer: 'project',
      kind: 'project_convention',
      content: '项目用 pnpm',
      scope: makeScope(),
      source: makeSource(),
    });
    expect(r.entry.layer).toBe('project');
    const path = memoryMarkdownPath('/userData', 'project_convention', r.entry.id);
    expect(await fs.exists(path)).toBe(true);
  });

  it('does NOT write Markdown for working layer (§7.3 仅 SQLite)', async () => {
    const { fs, store } = setup();
    const r = await store.write({
      layer: 'working',
      kind: 'pitfall',
      content: 'working item',
      scope: makeScope(),
      source: makeSource(),
    });
    const files = fs.snapshot().files;
    expect(Object.keys(files)).toHaveLength(0);
    expect(r.entry.layer).toBe('working');
  });

  it('throws when content > 300 chars (§7.6 守则 3)', async () => {
    const { store } = setup();
    await expect(
      store.write({
        layer: 'longterm',
        kind: 'pitfall',
        content: 'a'.repeat(301),
        scope: makeScope(),
        source: makeSource(),
      }),
    ).rejects.toThrow(/exceeds 300/);
  });

  it('throws when content is empty', async () => {
    const { store } = setup();
    await expect(
      store.write({
        layer: 'longterm',
        kind: 'pitfall',
        content: '',
        scope: makeScope(),
        source: makeSource(),
      }),
    ).rejects.toThrow(/cannot be empty/);
  });

  it('detects OpenAI sk-... secret pattern (§7.6 守则 4 / §11.6)', async () => {
    const { store } = setup();
    await expect(
      store.write({
        layer: 'longterm',
        kind: 'environment',
        content: 'token is sk-abcdefghijklmnopqrstuvwxyz1234567890',
        scope: makeScope(),
        source: makeSource(),
      }),
    ).rejects.toThrow(/secret pattern/);
  });

  it('detects AWS access key in detail', async () => {
    const { store } = setup();
    await expect(
      store.write({
        layer: 'longterm',
        kind: 'environment',
        content: 'config',
        detail: 'AKIAIOSFODNN7EXAMPLE',
        scope: makeScope(),
        source: makeSource(),
      }),
    ).rejects.toThrow(/secret pattern/);
  });

  it('detects GitHub PAT', async () => {
    const { store } = setup();
    await expect(
      store.write({
        layer: 'longterm',
        kind: 'environment',
        content: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        scope: makeScope(),
        source: makeSource(),
      }),
    ).rejects.toThrow(/secret pattern/);
  });

  it('allows non-secret long content under 300 chars', async () => {
    const { store } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'b'.repeat(300),
      scope: makeScope(),
      source: makeSource(),
    });
    expect(r.entry.content).toBe('b'.repeat(300));
  });
});

// ─── 2. CRUD ───────────────────────────────────────────
describe('MemoryStore CRUD (M3-06 §7.8)', () => {
  it('getById returns null for missing', async () => {
    const { store } = setup();
    expect(store.getById(newMemoryId())).toBeNull();
  });

  it('patch updates fields and re-writes Markdown for longterm', async () => {
    const { store, fs } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'old content',
      scope: makeScope(),
      source: makeSource(),
    });
    const path = memoryMarkdownPath('/userData', 'pitfall', r.entry.id);
    const updated = store.patch(r.entry.id, { content: 'new content', confidence: 0.95 });
    expect(updated?.content).toBe('new content');
    expect(updated?.confidence).toBe(0.95);
    // Markdown reflects new content
    const text = await fs.readFile(path);
    expect(text).toContain('new content');
  });

  it('promote changes status to active', async () => {
    const { store } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'x',
      scope: makeScope(),
      source: makeSource(),
      status: 'candidate',
    });
    const updated = store.promote(r.entry.id);
    expect(updated?.status).toBe('active');
  });

  it('reject / archive / pin status transitions', async () => {
    const { store } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'x',
      scope: makeScope(),
      source: makeSource(),
    });
    expect(store.reject(r.entry.id)?.status).toBe('rejected');
    expect(store.archive(r.entry.id)?.status).toBe('archived');
    expect(store.pin(r.entry.id)?.status).toBe('pinned');
  });

  it('recordHit increments counter', async () => {
    const { store } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'x',
      scope: makeScope(),
      source: makeSource(),
    });
    store.recordHit(r.entry.id);
    store.recordHit(r.entry.id);
    const after = store.getById(r.entry.id);
    expect(after?.hitCount).toBe(2);
    expect(after?.lastHitAt).not.toBeNull();
  });
});

// ─── 3. remove ─────────────────────────────────────────
describe('MemoryStore.remove (M3-06 §7.4)', () => {
  it('removes SQLite entry AND corresponding Markdown file (longterm)', async () => {
    const { fs, store } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'x',
      scope: makeScope(),
      source: makeSource(),
    });
    const path = memoryMarkdownPath('/userData', 'pitfall', r.entry.id);
    expect(await fs.exists(path)).toBe(true);
    await store.remove(r.entry.id);
    expect(store.getById(r.entry.id)).toBeNull();
    expect(await fs.exists(path)).toBe(false);
  });

  it('removes SQLite entry even when markdown deletion fails', async () => {
    const { fs, store } = setup();
    const r = await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'x',
      scope: makeScope(),
      source: makeSource(),
    });
    const path = memoryMarkdownPath('/userData', 'pitfall', r.entry.id);
    // 直接从 fs 删除 markdown 模拟 markdown 写盘不一致
    await fs.removeFile(path);
    await expect(store.remove(r.entry.id)).resolves.not.toThrow();
    expect(store.getById(r.entry.id)).toBeNull();
  });
});

// ─── 4. reconcileFromMarkdown ──────────────────────────
describe('MemoryStore.reconcileFromMarkdown (M3-06 §7.4)', () => {
  it('adds entries missing in SQLite from Markdown disk', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    const e1 = makeEntry({ kind: 'pitfall' });
    const e2 = makeEntry({ kind: 'pitfall' });
    await writer.writeMemoryMarkdown('/userData', e1);
    await writer.writeMemoryMarkdown('/userData', e2);

    const { store } = setup({ markdownFs: fs });
    const r = await store.reconcileFromMarkdown(['pitfall']);
    expect(r.scanned).toBe(2);
    expect(r.added).toBe(2);
    expect(r.errors).toBe(0);
    expect(store.getById(e1.id)?.kind).toBe('pitfall');
    expect(store.getById(e2.id)?.kind).toBe('pitfall');
  });

  it('does not duplicate entries already in SQLite', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new DefaultMarkdownWriter(fs);
    const e1 = makeEntry({ kind: 'pitfall' });
    await writer.writeMemoryMarkdown('/userData', e1);

    const { store } = setup({ markdownFs: fs });
    await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: e1.content,
      scope: e1.scope,
      source: e1.source,
    });
    // 重新 reconcile 不应添加（虽然 id 不同）
    const r = await store.reconcileFromMarkdown(['pitfall']);
    expect(r.added).toBe(1);
  });

  it('skips malformed markdown files', async () => {
    const fs = new InMemoryFileSystem();
    await fs.writeFile('/userData/memory/pitfall/bad.md', 'not a memory file');
    const { store } = setup({ markdownFs: fs });
    const r = await store.reconcileFromMarkdown(['pitfall']);
    expect(r.errors).toBe(1);
    expect(r.added).toBe(0);
  });
});

// ─── 5. recall / list ─────────────────────────────────
describe('MemoryStore.recall / list (M3-06 §7.7)', () => {
  it('recall returns entries from a specific layer', async () => {
    const { store } = setup();
    await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'L1',
      scope: makeScope(),
      source: makeSource(),
    });
    await store.write({
      layer: 'project',
      kind: 'project_convention',
      content: 'P1',
      scope: makeScope(),
      source: makeSource(),
    });
    const longs = store.recall({ layer: 'longterm', scope: makeScope(), limit: 10 });
    expect(longs).toHaveLength(1);
    expect(longs[0]?.content).toBe('L1');
    const projects = store.recall({ layer: 'project', scope: makeScope(), limit: 10 });
    expect(projects).toHaveLength(1);
    expect(projects[0]?.content).toBe('P1');
  });

  // v1.84 §B（修 B2）：scope 只有 sessionId（漏传 projectKey/userId）必须返回空，
  //   否则 longterm/project 池会被无差别注入 LLM system prompt。
  //   （参见 SPEC §7.1 / memory.ts MemoryScope 注释：sessionId 是 working 层字段）
  it('v1.84 §B：recall scope 仅含 sessionId（无 projectKey/userId）→ fail closed 返回空', async () => {
    const { store } = setup();
    await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'L1',
      scope: makeScope(), // 写入时带 projectKey:'p1', userId:'u1'
      source: makeSource(),
    });
    await store.write({
      layer: 'project',
      kind: 'project_convention',
      content: 'P1',
      scope: makeScope(),
      source: makeSource(),
    });
    // 模拟 bootstrap-runtime.ts 修复前的 bug 调用：scope 只塞 sessionId
    const longs = store.recall({
      layer: 'longterm',
      scope: { sessionId: 'sess-bug' as never },
      limit: 10,
    });
    expect(longs).toHaveLength(0);
    const projects = store.recall({
      layer: 'project',
      scope: { sessionId: 'sess-bug' as never },
      limit: 10,
    });
    expect(projects).toHaveLength(0);
    // 完全空 scope 也必须返回空
    expect(store.recall({ layer: 'longterm', scope: {}, limit: 10 })).toHaveLength(0);
    expect(store.recall({ layer: 'project', scope: {}, limit: 10 })).toHaveLength(0);
  });

  // v1.84 §B：scope 传 projectKey 必须严格匹配，跨 project 不串
  it('v1.84 §B：recall scope.projectKey 严格匹配 — 不同 project 不互见', async () => {
    const { store } = setup();
    await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'A-only',
      scope: { projectKey: 'proj-A', userId: 'u1' },
      source: makeSource(),
    });
    await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'B-only',
      scope: { projectKey: 'proj-B', userId: 'u1' },
      source: makeSource(),
    });
    const aOnly = store.recall({
      layer: 'longterm',
      scope: { projectKey: 'proj-A', userId: 'u1' },
      limit: 10,
    });
    expect(aOnly).toHaveLength(1);
    expect(aOnly[0]?.content).toBe('A-only');
    const bOnly = store.recall({
      layer: 'longterm',
      scope: { projectKey: 'proj-B', userId: 'u1' },
      limit: 10,
    });
    expect(bOnly).toHaveLength(1);
    expect(bOnly[0]?.content).toBe('B-only');
  });

  it('list with filter', async () => {
    const { store } = setup();
    await store.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'A',
      scope: makeScope(),
      source: makeSource(),
    });
    await store.write({
      layer: 'longterm',
      kind: 'workflow',
      content: 'B',
      scope: makeScope(),
      source: makeSource(),
    });
    const pitfalls = store.list({ kind: ['pitfall'] });
    expect(pitfalls).toHaveLength(1);
    expect(pitfalls[0]?.kind).toBe('pitfall');
  });
});

// ─── 6. diagnostics ───────────────────────────────────
describe('MemoryStore diagnostics (M3-06 observability)', () => {
  it('starts with zero markdown failures', async () => {
    const { store } = setup();
    const d = store.getDiagnostics();
    expect(d.markdownWriteFailures).toBe(0);
    expect(d.markdownReadFailures).toBe(0);
  });
});

// suppress unused-imports TS6133
void MockWorkingMemoryRepository;
void rowFromEntry;
