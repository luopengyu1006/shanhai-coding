// SPEC §7.3 / §19 M3-08 — WorkingMemoryInjector 单测
//   覆盖：
//     1. 确定性渲染（同输入两次渲染字节相同）
//     2. 四组件分别组装到 <scratchpad>/<todos>/<file_touches>/<open_questions> 段
//     3. TodoStore 仅 in_progress + pending 前 10 项
//     4. FileTouchSet 仅前 20 条
//     5. PreservedFact 回填：decision→Scratchpad；todo→TodoStore；file_changed→FileTouchSet
//     6. PreservedFact idempotent：同 fact 多次回填不重复
//     7. file_changed 无 filePath 时回退 Scratchpad
//     8. capTokens 裁剪（粗略）

import type {
  FileTouchItem,
  FileTouchOp,
  IsoTimestamp,
  OpenQuestionItem,
  PreservedFact,
  ScratchpadItem,
  SessionId,
  TodoItem,
  WorkingMemorySnapshot,
} from '@shanhai/contracts';
import type { WorkingMemoryPayload } from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { WorkingMemoryService } from './working-memory.ts';
import {
  backfillPreservedFacts,
  defaultInjectorOptions,
  estimateBlockTokens,
  renderWorkingMemoryForInjection,
  WORKING_MEMORY_DEFAULT_MAX_FILE_TOUCHES,
  WORKING_MEMORY_DEFAULT_MAX_TODOS,
} from './working-memory-injector.ts';

const NOW = '2026-09-23T12:00:00.000Z' as IsoTimestamp;
const SID = 'sess_test' as SessionId;

// ─── Mocks ─────────────────────────────────────────────
// Duck-typed minimal interface (the real class extends Repository which has
//   protected db helpers we don't need to mock).
interface MinimalWorkingMemoryRepo {
  upsert(sessionId: SessionId, payload: WorkingMemoryPayload): void;
  remove(sessionId: SessionId, component: WorkingMemoryPayload['component'], itemKey: string): void;
  clear(sessionId: SessionId, component?: WorkingMemoryPayload['component']): void;
  listByComponent(
    sessionId: SessionId,
    component: WorkingMemoryPayload['component'],
  ): WorkingMemoryPayload[];
  recordFileTouch(opts: {
    sessionId: SessionId;
    path: string;
    op: FileTouchOp;
    summary?: string;
    now?: IsoTimestamp;
  }): void;
  listFileTouches(sessionId: SessionId, limit?: number): FileTouchItem[];
}

class InMemoryWorkingMemoryRepository implements MinimalWorkingMemoryRepo {
  private store = new Map<string, Map<string, string>>();
  private fileTouches = new Map<string, Map<string, FileTouchItem>>();
  upsert(sessionId: SessionId, payload: WorkingMemoryPayload): void {
    let m = this.store.get(sessionId);
    if (!m) {
      m = new Map();
      this.store.set(sessionId, m);
    }
    const key =
      payload.component === 'file_touch'
        ? `${(payload.item as FileTouchItem).path}::${(payload.item as FileTouchItem).op}`
        : payload.component === 'scratchpad'
          ? (payload.item as ScratchpadItem).id
          : payload.component === 'todo'
            ? (payload.item as TodoItem).id
            : (payload.item as OpenQuestionItem).id;
    m.set(key, JSON.stringify(payload.item));
  }
  remove(
    sessionId: SessionId,
    _component: WorkingMemoryPayload['component'],
    itemKey: string,
  ): void {
    this.store.get(sessionId)?.delete(itemKey);
  }
  clear(sessionId: SessionId, component?: WorkingMemoryPayload['component']): void {
    if (!component) {
      this.store.delete(sessionId);
      this.fileTouches.delete(sessionId);
      return;
    }
    const m = this.store.get(sessionId);
    if (!m) return;
    for (const k of [...m.keys()]) {
      if (k.startsWith(`${component}:`) || this.matchesComponent(m, k, component)) m.delete(k);
    }
  }
  private matchesComponent(
    _m: Map<string, string>,
    _key: string,
    _c: WorkingMemoryPayload['component'],
  ): boolean {
    return false;
  }
  listByComponent(
    sessionId: SessionId,
    component: WorkingMemoryPayload['component'],
  ): WorkingMemoryPayload[] {
    const m = this.store.get(sessionId);
    if (!m) return [];
    return [...m.values()]
      .map((raw) => JSON.parse(raw) as ScratchpadItem | TodoItem | FileTouchItem | OpenQuestionItem)
      .filter((it) => {
        if (component === 'scratchpad') return 'text' in it;
        if (component === 'todo') return 'content' in it && 'priority' in it;
        if (component === 'file_touch') return 'path' in it && 'op' in it;
        if (component === 'open_question') return 'question' in it;
        return false;
      })
      .map((it) => ({ component, item: it }) as WorkingMemoryPayload);
  }
  recordFileTouch(opts: {
    sessionId: SessionId;
    path: string;
    op: FileTouchItem['op'];
    summary?: string;
  }): void {
    let m = this.fileTouches.get(opts.sessionId);
    if (!m) {
      m = new Map();
      this.fileTouches.set(opts.sessionId, m);
    }
    const key = `${opts.path}::${opts.op}`;
    const existing = m.get(key);
    if (existing) {
      m.set(key, {
        ...existing,
        count: existing.count + 1,
        lastAt: NOW,
        ...(opts.summary ? { summary: opts.summary } : {}),
      });
    } else {
      m.set(key, {
        path: opts.path,
        op: opts.op,
        count: 1,
        lastAt: NOW,
        ...(opts.summary ? { summary: opts.summary } : {}),
      });
    }
  }
  listFileTouches(sessionId: SessionId): FileTouchItem[] {
    return [...(this.fileTouches.get(sessionId)?.values() ?? [])];
  }
}

import type { WorkingMemoryRepository } from '@shanhai/storage';

function makeService(): WorkingMemoryService {
  return new WorkingMemoryService(
    new InMemoryWorkingMemoryRepository() as unknown as WorkingMemoryRepository,
    () => NOW,
  );
}

function makeSnap(overrides: Partial<WorkingMemorySnapshot> = {}): WorkingMemorySnapshot {
  return {
    sessionId: SID,
    scratchpad: [],
    todos: [],
    fileTouches: [],
    openQuestions: [],
    updatedAt: NOW,
    ...overrides,
  };
}

// ─── Tests ─────────────────────────────────────────────
describe('renderWorkingMemoryForInjection', () => {
  it('empty snapshot → empty block', () => {
    const out = renderWorkingMemoryForInjection(makeSnap());
    expect(out.block).toBe('');
    expect(out.tokens).toBe(0);
    expect(out.counts).toEqual({ scratchpad: 0, todos: 0, fileTouches: 0, openQuestions: 0 });
  });

  it('two calls with same input → identical bytes', () => {
    const snap = makeSnap({
      scratchpad: [{ id: 'sp1', text: 'note', updatedAt: NOW }],
      todos: [{ id: 't1', content: 'task', status: 'pending', priority: 'medium', updatedAt: NOW }],
    });
    const a = renderWorkingMemoryForInjection(snap);
    const b = renderWorkingMemoryForInjection(snap);
    expect(a.block).toBe(b.block);
    expect(a.tokens).toBe(b.tokens);
  });

  it('contains all four XML sections when populated', () => {
    const snap = makeSnap({
      scratchpad: [{ id: 'sp', text: 'hypothesis', updatedAt: NOW }],
      todos: [
        { id: 't', content: 'task', status: 'in_progress', priority: 'high', updatedAt: NOW },
      ],
      fileTouches: [{ path: '/x.ts', op: 'write', count: 1, lastAt: NOW }],
      openQuestions: [{ id: 'oq', question: 'why', updatedAt: NOW }],
    });
    const out = renderWorkingMemoryForInjection(snap);
    expect(out.block).toContain('<scratchpad>');
    expect(out.block).toContain('<todos>');
    expect(out.block).toContain('<file_touches>');
    expect(out.block).toContain('<open_questions>');
  });

  it('todos filter: only in_progress + pending', () => {
    const snap = makeSnap({
      todos: [
        { id: 't1', content: 'a', status: 'done', priority: 'medium', updatedAt: NOW },
        { id: 't2', content: 'b', status: 'pending', priority: 'medium', updatedAt: NOW },
        { id: 't3', content: 'c', status: 'cancelled', priority: 'medium', updatedAt: NOW },
        { id: 't4', content: 'd', status: 'in_progress', priority: 'medium', updatedAt: NOW },
      ],
    });
    const out = renderWorkingMemoryForInjection(snap);
    expect(out.counts.todos).toBe(2);
    expect(out.block).toContain('b');
    expect(out.block).toContain('d');
    expect(out.block).not.toContain('a');
    expect(out.block).not.toContain('c');
  });

  it('todos limit default 3（in_progress + 后续 2 项 pending）', () => {
    expect(WORKING_MEMORY_DEFAULT_MAX_TODOS).toBe(3);
    const todos: TodoItem[] = Array.from({ length: 30 }, (_, i) => ({
      id: `t${i}`,
      content: `task ${i}`,
      status: 'pending',
      priority: 'medium',
      updatedAt: NOW,
    }));
    const out = renderWorkingMemoryForInjection(makeSnap({ todos }));
    expect(out.counts.todos).toBe(3);
  });

  // P0-1：统计行让模型知道工作集之外还有已完成历史
  it('todos 块带统计行（含已完成数量）', () => {
    const snap = makeSnap({
      todos: [
        { id: 'a', content: 'done task', status: 'done', priority: 'medium', updatedAt: NOW },
        { id: 'b', content: 'active task', status: 'pending', priority: 'medium', updatedAt: NOW },
      ],
    });
    const out = renderWorkingMemoryForInjection(snap);
    expect(out.block).toContain('统计：进行中 0 / 待办 1 / 已完成 1');
  });

  // P0-1：截断时显式提示，不再让模型以为清单只有 10 条
  it('超出上限时给出未展示提示', () => {
    const todos: TodoItem[] = Array.from({ length: 12 }, (_, i) => ({
      id: `t${i}`,
      content: `task ${i}`,
      status: 'pending',
      priority: 'medium',
      updatedAt: NOW,
    }));
    const out = renderWorkingMemoryForInjection(makeSnap({ todos }));
    expect(out.block).toContain('另有 9 条待办未展示');
  });

  // P0-2：in_progress 优先于 pending，且高优先级排在前面
  it('排序：in_progress 优先，其次 high > medium > low，最后按 position', () => {
    const todos: TodoItem[] = [
      {
        id: 'p1',
        content: 'pending-low',
        status: 'pending',
        priority: 'low',
        position: 0,
        updatedAt: NOW,
      },
      {
        id: 'p2',
        content: 'pending-high',
        status: 'pending',
        priority: 'high',
        position: 1,
        updatedAt: NOW,
      },
      {
        id: 'p3',
        content: 'pending-high-2',
        status: 'pending',
        priority: 'high',
        position: 2,
        updatedAt: NOW,
      },
      {
        id: 'a1',
        content: 'active-low',
        status: 'in_progress',
        priority: 'low',
        position: 3,
        updatedAt: NOW,
      },
    ];
    const block = renderWorkingMemoryForInjection(makeSnap({ todos }), { maxTodos: 10 }).block;
    expect(block.indexOf('active-low')).toBeLessThan(block.indexOf('pending-high'));
    expect(block.indexOf('pending-high')).toBeLessThan(block.indexOf('pending-high-2'));
    expect(block.indexOf('pending-high')).toBeLessThan(block.indexOf('pending-low'));
  });

  it('fileTouches limit default 20', () => {
    expect(WORKING_MEMORY_DEFAULT_MAX_FILE_TOUCHES).toBe(20);
    const touches: FileTouchItem[] = Array.from({ length: 50 }, (_, i) => ({
      path: `/p${i}.ts`,
      op: 'write',
      count: 1,
      lastAt: NOW,
    }));
    const out = renderWorkingMemoryForInjection(makeSnap({ fileTouches: touches }));
    expect(out.counts.fileTouches).toBe(20);
  });

  it('truncates long content', () => {
    const long = 'x'.repeat(500);
    const out = renderWorkingMemoryForInjection(
      makeSnap({ scratchpad: [{ id: 's', text: long, updatedAt: NOW }] }),
    );
    expect(out.block).toContain('…');
    expect(out.block.length).toBeLessThan(500 + 100);
  });

  it('defaultInjectorOptions returns sane defaults', () => {
    const opts = defaultInjectorOptions();
    expect(opts.maxTodos).toBe(3);
    expect(opts.maxFileTouches).toBe(20);
  });

  it('estimates tokens roughly as chars/3', () => {
    expect(estimateBlockTokens('')).toBe(0);
    expect(estimateBlockTokens('a'.repeat(30))).toBe(10);
  });
});

describe('backfillPreservedFacts', () => {
  it('decision → Scratchpad', () => {
    const svc = makeService();
    const facts: PreservedFact[] = [{ kind: 'decision', text: 'use pnpm', refs: [] }];
    const r = backfillPreservedFacts(svc, { sessionId: SID, facts });
    expect(r.scratchpadAdded).toBe(1);
    expect(svc.listScratchpad(SID)).toHaveLength(1);
    expect(svc.listScratchpad(SID)[0]?.text).toBe('use pnpm');
  });

  it('todo → 跳过（不再生成幽灵活跃待办）', () => {
    const svc = makeService();
    const facts: PreservedFact[] = [{ kind: 'todo', text: 'migrate db', refs: [] }];
    const r = backfillPreservedFacts(svc, { sessionId: SID, facts });
    expect(r.todosAdded).toBe(0);
    expect(r.todosSkipped).toBe(1);
    expect(svc.listTodos(SID)).toHaveLength(0);
  });

  it('file_changed → FileTouchSet with file path', () => {
    const svc = makeService();
    const facts: PreservedFact[] = [
      {
        kind: 'file_changed',
        text: 'patched foo.ts',
        refs: [{ filePath: '/abs/foo.ts' }],
      },
    ];
    const r = backfillPreservedFacts(svc, { sessionId: SID, facts });
    expect(r.fileTouchesAdded).toBe(1);
    expect(svc.listFileTouches(SID)[0]?.path).toBe('/abs/foo.ts');
    expect(svc.listFileTouches(SID)[0]?.summary).toBe('patched foo.ts');
  });

  it('file_changed without filePath → Scratchpad fallback', () => {
    const svc = makeService();
    const facts: PreservedFact[] = [{ kind: 'file_changed', text: 'misc edit', refs: [] }];
    const r = backfillPreservedFacts(svc, { sessionId: SID, facts });
    expect(r.fileTouchesAdded).toBe(0);
    expect(r.scratchpadAdded).toBe(1);
  });

  it('idempotent: same fact twice → only first adds', () => {
    const svc = makeService();
    const facts: PreservedFact[] = [{ kind: 'decision', text: 'use pnpm', refs: [] }];
    const r1 = backfillPreservedFacts(svc, { sessionId: SID, facts });
    const r2 = backfillPreservedFacts(svc, { sessionId: SID, facts });
    expect(r1.scratchpadAdded).toBe(1);
    expect(r2.scratchpadSkipped).toBe(1);
    expect(r2.scratchpadAdded).toBe(0);
    expect(svc.listScratchpad(SID)).toHaveLength(1);
  });

  it('mixed facts batch', () => {
    const svc = makeService();
    const facts: PreservedFact[] = [
      { kind: 'decision', text: 'd1', refs: [] },
      { kind: 'todo', text: 't1', refs: [] },
      { kind: 'file_changed', text: 'edit', refs: [{ filePath: '/a.ts' }] },
      { kind: 'constraint', text: 'no any', refs: [] },
      { kind: 'api_contract', text: 'POST /users', refs: [] },
      { kind: 'user_preference', text: 'tabs', refs: [] },
      { kind: 'error_resolved', text: 'fixed NPE', refs: [] },
    ];
    const r = backfillPreservedFacts(svc, { sessionId: SID, facts });
    expect(r.scratchpadAdded).toBe(5); // decision + constraint + api_contract + user_preference + error_resolved
    expect(r.todosAdded).toBe(0);
    expect(r.todosSkipped).toBe(1);
    expect(r.fileTouchesAdded).toBe(1);
  });

  it('long Scratchpad text gets truncated to 300 chars', () => {
    const svc = makeService();
    const long = 'x'.repeat(500);
    backfillPreservedFacts(svc, {
      sessionId: SID,
      facts: [{ kind: 'decision', text: long, refs: [] }],
    });
    const sp = svc.listScratchpad(SID)[0];
    expect(sp?.text.length).toBeLessThanOrEqual(300);
  });
});
