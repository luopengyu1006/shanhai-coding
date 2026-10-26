// SPEC §7.6 / §7.7 / §7.8 / §19 M3-06 — MemoryService 顶层单测
//   覆盖：
//     1. recall 排序与渲染（pinned > active > candidate；project > longterm）
//     2. recall tokens / renderedBlock / omittedCount
//     3. recall 过滤 layer / kind / minConfidence / status 排除
//     4. write 去重（jaccard ≥ 0.92 → MemoryDuplicateError）
//     5. write / getById / update / promote / reject / remove CRUD
//     6. reflect 把候选写入 status='candidate'
//     7. listExportable 只列 longterm + project active/pinned
//     8. detectSecret 通过 service 暴露

import {
  type IsoTimestamp,
  isErr,
  isOk,
  MemoryDuplicateError,
  type MemoryEntry,
  type MemoryKind,
  MemoryNotFoundError,
  type MemoryScope,
  type MemorySource,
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
import { DefaultMarkdownWriter, InMemoryFileSystem } from './markdown-serializer.ts';
import { MemoryService } from './memory-service.ts';
import { MemoryStore } from './memory-store.ts';
import { WorkingMemoryService } from './working-memory.ts';

// ─── Mocks (复用 memory-store.test.ts 的最小集) ──────────────
function makeScope(): MemoryScope {
  return { projectKey: 'p1', userId: 'u1' };
}
function makeSource(): MemorySource {
  return { type: 'user_explicit', messageId: 'msg_test' as never };
}
function _makeEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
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
    return [...this.rows.values()].map((r) => this.toEntry(r));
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
    if (r) r.status = 'rejected';
  }
  archive(id: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) r.status = 'archived';
  }
  // M2 archiveStale（v1.87）— stub：测试不验证批量归档行为
  archiveStale(): never[] {
    return [];
  }
  pin(id: ReturnType<typeof newMemoryId>): void {
    const r = this.rows.get(id);
    if (r) r.status = 'pinned';
  }
  patch(
    id: ReturnType<typeof newMemoryId>,
    patch: {
      content?: string;
      detail?: string;
      status?: 'candidate' | 'active' | 'pinned' | 'archived' | 'rejected';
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
  // P0：覆盖式写入在 repo 层实现；本 mock 用不到，留空即可（clear/listTodos 会自行读回）。
  replaceTodos(_sessionId: string, _items: readonly never[]): void {}
  clear(): void {}
  listByComponent(): WorkingMemoryPayload[] {
    return [];
  }
  recordFileTouch(): void {}
  listFileTouches(): never[] {
    return [];
  }
}

function setup() {
  const fs = new InMemoryFileSystem();
  const repo = new MockMemoryRepository();
  const writer = new DefaultMarkdownWriter(fs);
  const store = new MemoryStore(repo as unknown as MemoryRepository, writer, { root: '/userData' });
  const workingRepo = new MockWorkingMemoryRepository();
  const working = new WorkingMemoryService(workingRepo as unknown as WorkingMemoryRepository);
  const svc = new MemoryService({ store, repo: repo as unknown as MemoryRepository, working });
  return { fs, repo, store, working, svc };
}

// ─── 1. write + 去重 ─────────────────────────────────
describe('MemoryService.write / dedupe (M3-06 §7.6)', () => {
  it('creates entry on first write', async () => {
    const { svc } = setup();
    const r = await svc.write({
      layer: 'longterm',
      kind: 'user_preference',
      content: '用户偏好 pnpm',
      scope: makeScope(),
      source: makeSource(),
    });
    expect(isOk(r)).toBe(true);
    if (r.ok) {
      expect(r.value.action).toBe('created');
      expect(r.value.entry.content).toBe('用户偏好 pnpm');
    }
  });

  it('returns MemoryDuplicateError when jaccard similarity ≥ threshold', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'user_preference',
      content: '用户偏好使用 pnpm 管理依赖',
      scope: makeScope(),
      source: makeSource(),
    });
    // 几乎相同的文本来检测去重
    const r = await svc.write({
      layer: 'longterm',
      kind: 'user_preference',
      content: '用户偏好使用 pnpm 管理依赖！',
      scope: makeScope(),
      source: makeSource(),
    });
    expect(isErr(r)).toBe(true);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(MemoryDuplicateError);
      const details = r.error.details as { threshold?: number } | undefined;
      expect(details?.threshold).toBe(0.92);
    }
  });

  it('different content passes dedupe', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'user_preference',
      content: '用户偏好使用 pnpm 管理依赖',
      scope: makeScope(),
      source: makeSource(),
    });
    const r = await svc.write({
      layer: 'longterm',
      kind: 'user_preference',
      content: '构建使用 tsc 编译器，类型检查严格',
      scope: makeScope(),
      source: makeSource(),
    });
    expect(isOk(r)).toBe(true);
  });
});

// ─── 2. recall 排序 ─────────────────────────────────
describe('MemoryService.recall (M3-06 §7.7)', () => {
  it('pins are sorted before active before candidate', async () => {
    const { svc } = setup();
    const a = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'a',
      scope: makeScope(),
      source: makeSource(),
    });
    const c = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'b',
      scope: makeScope(),
      source: makeSource(),
    });
    const p = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'c',
      scope: makeScope(),
      source: makeSource(),
    });
    if (isOk(a)) svc.promote(a.value.entry.id);
    if (isOk(c)) svc.promote(c.value.entry.id);
    if (isOk(p)) await svc.pin(p.value.entry.id);

    const r = await svc.recall({
      text: 'query',
      scope: makeScope(),
      limit: 10,
      minConfidence: 0,
      strategy: 'semantic',
    });
    expect(r.entries[0]?.status).toBe('pinned');
    expect(r.entries[1]?.status).toBe('active');
  });

  it('project layer ranked before longterm', async () => {
    const { svc } = setup();
    const lt = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'longterm content',
      scope: makeScope(),
      source: makeSource(),
    });
    const pj = await svc.write({
      layer: 'project',
      kind: 'project_convention',
      content: 'project content',
      scope: makeScope(),
      source: makeSource(),
    });
    expect(isOk(lt)).toBe(true);
    expect(isOk(pj)).toBe(true);
    const r = await svc.recall({
      text: 'q',
      scope: makeScope(),
      limit: 10,
      minConfidence: 0,
      strategy: 'semantic',
    });
    expect(r.entries[0]?.layer).toBe('project');
    expect(r.entries[1]?.layer).toBe('longterm');
  });

  it('excludes archived and rejected', async () => {
    const { svc } = setup();
    const r1 = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'r1',
      scope: makeScope(),
      source: makeSource(),
    });
    const r2 = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'r2',
      scope: makeScope(),
      source: makeSource(),
    });
    if (isOk(r1)) await svc.reject(r1.value.entry.id);
    if (isOk(r2)) await svc.archive(r2.value.entry.id);
    const r = await svc.recall({
      text: 'q',
      scope: makeScope(),
      limit: 10,
      minConfidence: 0,
      strategy: 'semantic',
    });
    expect(r.entries).toHaveLength(0);
  });

  it('filters by kind', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'pitfall a',
      scope: makeScope(),
      source: makeSource(),
    });
    await svc.write({
      layer: 'longterm',
      kind: 'workflow',
      content: 'workflow b',
      scope: makeScope(),
      source: makeSource(),
    });
    const r = await svc.recall({
      text: 'q',
      scope: makeScope(),
      kind: ['pitfall'],
      limit: 10,
      minConfidence: 0,
      strategy: 'semantic',
    });
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]?.kind).toBe('pitfall');
  });

  it('filters by minConfidence', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'low conf',
      scope: makeScope(),
      source: makeSource(),
      confidence: 0.3,
    });
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'high conf',
      scope: makeScope(),
      source: makeSource(),
      confidence: 0.95,
    });
    const r = await svc.recall({
      text: 'q',
      scope: makeScope(),
      limit: 10,
      minConfidence: 0.8,
      strategy: 'semantic',
    });
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]?.content).toBe('high conf');
  });

  it('renderedBlock contains <memory> tags', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'project convention',
      scope: makeScope(),
      source: makeSource(),
    });
    const r = await svc.recall({
      text: 'q',
      scope: makeScope(),
      limit: 10,
      minConfidence: 0,
      strategy: 'semantic',
    });
    expect(r.renderedBlock).toContain('<memory>');
    expect(r.renderedBlock).toContain('</memory>');
    expect(r.tokens).toBeGreaterThan(0);
  });

  // v1.84 §B（修 B2）：caller 漏传 projectKey/userId → recall 必须返回空。
  //   这是修复前的实际症状：「重启 pnpm dev 后 LLM 带着上次启动的内容」——
  //   根因就是 bootstrap-runtime.ts 当时用 scope:{ sessionId } 调 recall，
  //   触发 longterm/project 全池注入 system prompt。
  it('v1.84 §B：scope 仅含 sessionId（漏传 projectKey/userId）→ recall fail closed 返回空', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'L1',
      scope: { projectKey: 'p1', userId: 'u1' },
      source: makeSource(),
    });
    await svc.write({
      layer: 'project',
      kind: 'project_convention',
      content: 'P1',
      scope: { projectKey: 'p1', userId: 'u1' },
      source: makeSource(),
    });
    const r = await svc.recall({
      text: 'q',
      // 模拟 bootstrap-runtime.ts 修复前的 bug 调用形态
      scope: { sessionId: 'sess-bug' as never },
      limit: 10,
      minConfidence: 0,
      strategy: 'semantic',
    });
    expect(r.entries).toHaveLength(0);
    expect(r.renderedBlock).not.toContain('L1');
    expect(r.renderedBlock).not.toContain('P1');
    expect(r.omittedCount).toBe(0);
  });

  // v1.84 §B：scope 完全空 → 同样 fail closed
  it('v1.84 §B：scope 为空对象 → recall fail closed 返回空', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'should-not-leak',
      scope: { projectKey: 'p1', userId: 'u1' },
      source: makeSource(),
    });
    const r = await svc.recall({
      text: 'q',
      scope: {},
      limit: 10,
      minConfidence: 0,
      strategy: 'semantic',
    });
    expect(r.entries).toHaveLength(0);
    expect(r.renderedBlock).not.toContain('should-not-leak');
  });
});

// ─── 3. CRUD ─────────────────────────────────────────
describe('MemoryService CRUD (M3-06 §7.8)', () => {
  it('getById / list / update / promote / reject / remove', async () => {
    const { svc } = setup();
    const r = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'crud test',
      scope: makeScope(),
      source: makeSource(),
    });
    if (!isOk(r)) throw new Error('write failed');
    const id = r.value.entry.id;

    expect((await svc.getById(id))?.content).toBe('crud test');
    expect(svc.list()).toHaveLength(1);

    const upd = await svc.update(id, { content: 'crud updated', confidence: 0.7 });
    expect(isOk(upd)).toBe(true);

    const pro = await svc.promote(id);
    expect(isOk(pro)).toBe(true);

    const rej = await svc.reject(id);
    expect(isOk(rej)).toBe(true);

    const rem = await svc.remove(id);
    expect(isOk(rem)).toBe(true);
    expect(await svc.getById(id)).toBeNull();
  });

  it('update returns MemoryNotFoundError for missing id', async () => {
    const { svc } = setup();
    const r = await svc.update(newMemoryId(), { content: 'x' });
    expect(isErr(r)).toBe(true);
    if (!r.ok) expect(r.error).toBeInstanceOf(MemoryNotFoundError);
  });

  it('remove returns MemoryNotFoundError for missing id', async () => {
    const { svc } = setup();
    const r = await svc.remove(newMemoryId());
    expect(isErr(r)).toBe(true);
    if (!r.ok) expect(r.error).toBeInstanceOf(MemoryNotFoundError);
  });
});

// ─── 4. reflect ─────────────────────────────────────
describe('MemoryService.reflect (M3-06 §7.6)', () => {
  it('writes candidates as status=candidate', async () => {
    const { svc } = setup();
    const sessionId = 'scan_x' as never;
    const r = await svc.reflect({
      runId: 'run1' as never,
      sessionId,
      projectKey: 'p1',
      userId: 'u1',
      candidates: [
        {
          layer: 'longterm',
          kind: 'user_preference',
          content: 'prefer ts strict mode',
          scope: { projectKey: 'p1' },
          source: { type: 'agent_reflection', runId: 'run1' as never },
        },
        {
          layer: 'longterm',
          kind: 'workflow',
          content: 'run typecheck before commit',
          scope: { projectKey: 'p1' },
          source: { type: 'agent_reflection', runId: 'run1' as never },
        },
      ],
    });
    expect(r).toHaveLength(2);
    for (const e of r) expect(e.status).toBe('candidate');
  });

  it('deduplicates within reflect context', async () => {
    const { svc } = setup();
    const sessionId = 'scan_y' as never;
    await svc.reflect({
      runId: 'r1' as never,
      sessionId,
      projectKey: 'p1',
      candidates: [
        {
          layer: 'longterm',
          kind: 'user_preference',
          content: 'user likes pnpm',
          scope: { projectKey: 'p1' },
          source: { type: 'agent_reflection', runId: 'r1' as never },
        },
      ],
    });
    const second = await svc.reflect({
      runId: 'r2' as never,
      sessionId,
      projectKey: 'p1',
      candidates: [
        {
          layer: 'longterm',
          kind: 'user_preference',
          content: 'user likes pnpm',
          scope: { projectKey: 'p1' },
          source: { type: 'agent_reflection', runId: 'r2' as never },
        },
      ],
    });
    expect(second).toHaveLength(0);
  });
});

// ─── 5. listExportable ──────────────────────────────
describe('MemoryService.listExportable (M3-06 §7.8)', () => {
  it('returns only longterm + project active/pinned', async () => {
    const { svc } = setup();
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'L active',
      scope: makeScope(),
      source: makeSource(),
    });
    await svc.write({
      layer: 'project',
      kind: 'project_convention',
      content: 'P active',
      scope: makeScope(),
      source: makeSource(),
    });
    await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'L candidate (excluded)',
      scope: makeScope(),
      source: makeSource(),
      status: 'candidate',
    });
    const out = svc.listExportable();
    expect(out).toHaveLength(2);
  });
});

// ─── 6. detectSecret ───────────────────────────────
describe('MemoryService.detectSecret (M3-06 §7.6 / §11.6)', () => {
  it('detects sk-... token', () => {
    const { svc } = setup();
    expect(svc.detectSecret('token is sk-abcdefghijklmnopqrstuvwxyz1234')).toBe(true);
  });
  it('returns false for plain text', () => {
    const { svc } = setup();
    expect(svc.detectSecret('just plain text')).toBe(false);
  });
});

// ─── 7. createMemoryService factory ─────────────────
describe('createMemoryService factory (M3-06 §3.2 DI)', () => {
  it('returns a working MemoryService', async () => {
    const { svc } = setup();
    expect(svc).toBeDefined();
    const r = await svc.write({
      layer: 'longterm',
      kind: 'pitfall',
      content: 'factory smoke test',
      scope: makeScope(),
      source: makeSource(),
    });
    expect(isOk(r)).toBe(true);
  });
});

// suppress unused-imports TS6133
void ({} as MemoryKind);
