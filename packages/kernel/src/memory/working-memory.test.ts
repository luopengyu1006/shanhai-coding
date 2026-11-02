// SPEC §7.3 / §19 M3-06 — WorkingMemoryService 四组件单测
//   覆盖：
//     1. Scratchpad upsert / list / clear（≤ 300 字限制）
//     2. TodoStore upsert / updateStatus / remove / list（压缩视图只 in_progress + pending）
//     3. FileTouchSet record / list（自动 +1）
//     4. OpenQuestions upsert / resolve / list
//     5. snapshot 完整 4 组件快照
//     6. renderWorkingMemory 输出 §7.3 压缩视图
//     7. clearAll 全清

import type { FileTouchItem, IsoTimestamp, SessionId, TodoItem } from '@shanhai/contracts';
import type {
  WorkingMemoryPayload,
  WorkingMemoryRepository,
  WorkingMemoryRow,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { WorkingMemoryService } from './working-memory.ts';

// ─── Mocks ──────────────────────────────────────────────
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
  replaceTodos(
    sessionId: string,
    items: readonly TodoItem[],
    opts: { pruneCompleted?: boolean } = {},
  ): void {
    if (opts.pruneCompleted === true) {
      this.clear(sessionId, 'todo');
    } else {
      for (const p of this.listByComponent(sessionId, 'todo')) {
        const it = p.item as TodoItem;
        if (it.archived !== true && it.status !== 'done' && it.status !== 'cancelled') {
          this.remove(sessionId, 'todo', it.id);
        }
      }
    }
    for (const it of items) this.upsert(sessionId, { component: 'todo', item: it });
  }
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
  recordFileTouch(opts: {
    sessionId: string;
    path: string;
    op: 'read' | 'write' | 'delete' | 'move';
    summary?: string;
  }): void {
    const key = `${opts.path}::${opts.op}`;
    const existing = this.rows.get(`${opts.sessionId}::file_touch::${key}`);
    if (existing) {
      const parsed = JSON.parse(existing.payload) as FileTouchItem;
      parsed.count++;
      parsed.lastAt = new Date().toISOString() as IsoTimestamp;
      // 与真实 storage repo 对齐：summary = COALESCE(excluded.summary, summary)
      if (opts.summary !== undefined) parsed.summary = opts.summary;
      existing.payload = JSON.stringify(parsed);
      existing.updated_at = new Date().toISOString();
    } else {
      const item: FileTouchItem = {
        path: opts.path,
        op: opts.op,
        count: 1,
        lastAt: new Date().toISOString() as IsoTimestamp,
        ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
      };
      this.upsert(opts.sessionId, { component: 'file_touch', item });
    }
  }
  listFileTouches(sessionId: string): FileTouchItem[] {
    const out: FileTouchItem[] = [];
    for (const r of this.rows.values()) {
      if (r.session_id !== sessionId || r.component !== 'file_touch') continue;
      const item = JSON.parse(r.payload) as FileTouchItem;
      out.push(item);
    }
    return out.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
  }
}

function setup(): { repo: MockWorkingMemoryRepository; svc: WorkingMemoryService } {
  const repo = new MockWorkingMemoryRepository();
  const svc = new WorkingMemoryService(repo as unknown as WorkingMemoryRepository);
  return { repo, svc };
}

const SESSION = 'sess1' as SessionId;

// ─── 1. Scratchpad ────────────────────────────────────
describe('WorkingMemoryService.scratchpad (M3-06 §7.3)', () => {
  it('upsertScratchpad + list', () => {
    const { svc } = setup();
    const sp = svc.upsertScratchpad(SESSION, '测试假设');
    expect(sp.text).toBe('测试假设');
    expect(svc.listScratchpad(SESSION)).toHaveLength(1);
  });

  it('rejects empty text', () => {
    const { svc } = setup();
    expect(() => svc.upsertScratchpad(SESSION, '   ')).toThrow(/cannot be empty/);
  });

  it('rejects text > 300 chars', () => {
    const { svc } = setup();
    expect(() => svc.upsertScratchpad(SESSION, 'a'.repeat(301))).toThrow(/exceeds 300/);
  });

  it('clearScratchpad empties component', () => {
    const { svc } = setup();
    svc.upsertScratchpad(SESSION, 'a');
    svc.upsertScratchpad(SESSION, 'b');
    svc.clearScratchpad(SESSION);
    expect(svc.listScratchpad(SESSION)).toHaveLength(0);
  });

  it('trims whitespace before saving', () => {
    const { svc } = setup();
    const sp = svc.upsertScratchpad(SESSION, '  hello  ');
    expect(sp.text).toBe('hello');
  });

  // P2-10：旧 id 用「文本长度 + 时分秒」→ 同长度文本同一秒内会互相覆盖
  it('同长度文本在同一时间戳下生成不同 id', () => {
    const repo = new MockWorkingMemoryRepository();
    const fixed = (): IsoTimestamp => '2026-01-01T00:00:00.000Z' as IsoTimestamp;
    const svc = new WorkingMemoryService(repo as unknown as WorkingMemoryRepository, fixed);
    svc.upsertScratchpad(SESSION, 'aaa');
    svc.upsertScratchpad(SESSION, 'bbb');
    const list = svc.listScratchpad(SESSION);
    expect(list).toHaveLength(2);
    expect(new Set(list.map((x) => x.id)).size).toBe(2);

    // todo / open_question 同样不能碰撞（之前仍是「长度 + 时分秒」）
    svc.upsertTodo(SESSION, 'same len');
    svc.upsertTodo(SESSION, 'other len');
    svc.upsertOpenQuestion(SESSION, 'why?');
    svc.upsertOpenQuestion(SESSION, 'why!');
    const todos = svc.listTodos(SESSION);
    expect(todos).toHaveLength(2);
    expect(new Set(todos.map((x) => x.id)).size).toBe(2);
    // 追加的 todo 有递增 position，排序不依赖 id
    expect(todos.map((x) => x.position)).toEqual([0, 1]);
    const oqs = svc.listOpenQuestions(SESSION);
    expect(oqs).toHaveLength(2);
    expect(new Set(oqs.map((x) => x.id)).size).toBe(2);
  });
});

// ─── 2. TodoStore ──────────────────────────────────────
describe('WorkingMemoryService.todo (M3-06 §7.3)', () => {
  it('upsertTodo + list', () => {
    const { svc } = setup();
    const t = svc.upsertTodo(SESSION, 'task 1');
    expect(t.content).toBe('task 1');
    expect(t.status).toBe('pending');
    expect(svc.listTodos(SESSION)).toHaveLength(1);
  });

  it('upsertTodo with priority + status', () => {
    const { svc } = setup();
    const t = svc.upsertTodo(SESSION, 'task high', { priority: 'high', status: 'in_progress' });
    expect(t.priority).toBe('high');
    expect(t.status).toBe('in_progress');
  });

  it('updateTodoStatus changes status', () => {
    const { svc } = setup();
    const t = svc.upsertTodo(SESSION, 'task a');
    svc.updateTodoStatus(SESSION, t.id, 'done');
    const after = svc.listTodos(SESSION).find((x) => x.id === t.id);
    expect(after?.status).toBe('done');
  });

  it('updateTodoStatus throws on missing id', () => {
    const { svc } = setup();
    expect(() => svc.updateTodoStatus(SESSION, 'nope', 'done')).toThrow(/todo not found/);
  });

  it('removeTodo removes by id', () => {
    const { svc } = setup();
    const t = svc.upsertTodo(SESSION, 'to remove');
    svc.removeTodo(SESSION, t.id);
    expect(svc.listTodos(SESSION)).toHaveLength(0);
  });

  it('rejects empty content', () => {
    const { svc } = setup();
    expect(() => svc.upsertTodo(SESSION, '   ')).toThrow(/cannot be empty/);
  });

  // P0-1 / P0-2：覆盖式写入 —— position 落库、listTodos 按 position 而非 updated_at 排序
  it('replaceTodos 保留 done 历史且 listTodos 按写入顺序返回', () => {
    const { svc } = setup();
    svc.replaceTodos(SESSION, [
      { id: 'a', content: 'A', status: 'done', priority: 'low' },
      { id: 'b', content: 'B', status: 'pending', priority: 'medium' },
    ]);
    svc.replaceTodos(SESSION, [
      { id: 'c', content: 'C', status: 'in_progress', priority: 'high' },
      { id: 'b', content: 'B', status: 'pending', priority: 'medium' },
    ]);
    expect(svc.listTodos(SESSION).map((t) => t.id)).toEqual(['c', 'b', 'a']);
    expect(svc.listTodos(SESSION).map((t) => t.position)).toEqual([0, 1, 0]);
  });

  it('replaceTodos pruneCompleted 清空历史', () => {
    const { svc } = setup();
    svc.replaceTodos(SESSION, [{ id: 'a', content: 'A', status: 'done', priority: 'low' }]);
    svc.replaceTodos(SESSION, [], { pruneCompleted: true });
    expect(svc.listTodos(SESSION)).toHaveLength(0);
  });

  it('replaceTodos trims content 并拒绝空文本', () => {
    const { svc } = setup();
    svc.replaceTodos(SESSION, [
      { id: 'a', content: '  padded  ', status: 'pending', priority: 'low' },
    ]);
    expect(svc.listTodos(SESSION)[0]?.content).toBe('padded');
    expect(() =>
      svc.replaceTodos(SESSION, [{ id: 'b', content: '   ', status: 'pending', priority: 'low' }]),
    ).toThrow(/cannot be empty/);
  });

  // 方案 A：增量推进
  it('patchTodos 按 id 改状态，未知 id 显式报错', () => {
    const { svc } = setup();
    svc.replaceTodos(SESSION, [
      { id: 'a', content: 'A', status: 'in_progress', priority: 'high' },
      { id: 'b', content: 'B', status: 'pending', priority: 'medium' },
    ]);
    svc.patchTodos(SESSION, [
      { id: 'a', status: 'done' },
      { id: 'b', status: 'in_progress' },
    ]);
    const after = svc.listTodos(SESSION);
    expect(after.find((t) => t.id === 'a')?.status).toBe('done');
    expect(after.find((t) => t.id === 'b')?.status).toBe('in_progress');
    expect(() => svc.patchTodos(SESSION, [{ id: 'nope', status: 'done' }])).toThrow(
      /todo not found/,
    );
  });

  it('patchTodos 拒绝同时出现两个 in_progress', () => {
    const { svc } = setup();
    svc.replaceTodos(SESSION, [
      { id: 'a', content: 'A', status: 'pending', priority: 'high' },
      { id: 'b', content: 'B', status: 'pending', priority: 'medium' },
    ]);
    expect(() =>
      svc.patchTodos(SESSION, [
        { id: 'a', status: 'in_progress' },
        { id: 'b', status: 'in_progress' },
      ]),
    ).toThrow(/at most one/);
  });

  // 方案 B：代际切换
  it('startNewPlanEpoch 归档旧代际未完成项，保留完成历史', () => {
    const { svc } = setup();
    svc.replaceTodos(SESSION, [
      { id: 'done', content: 'done', status: 'done', priority: 'low' },
      { id: 'active', content: 'active', status: 'in_progress', priority: 'high' },
      { id: 'next', content: 'next', status: 'pending', priority: 'medium' },
    ]);
    const change = svc.startNewPlanEpoch(SESSION);
    expect(change).toEqual({ epoch: 1, archived: 2 });
    const all = svc.listTodos(SESSION);
    expect(all.find((t) => t.id === 'active')?.archived).toBe(true);
    expect(all.find((t) => t.id === 'next')?.archived).toBe(true);
    expect(all.find((t) => t.id === 'done')?.archived).toBeUndefined();
    // 新计划写入当前代际；归档项不会被 replaceTodos 顺手删掉
    svc.replaceTodos(SESSION, [{ id: 'new', content: 'new', status: 'pending', priority: 'high' }]);
    expect(svc.listTodos(SESSION).find((t) => t.id === 'new')?.planEpoch).toBe(1);
    expect(svc.listTodos(SESSION).find((t) => t.id === 'next')).toBeDefined();
  });

  it('空清单时不推进代际', () => {
    const { svc } = setup();
    expect(svc.startNewPlanEpoch(SESSION)).toEqual({ epoch: 0, archived: 0 });
  });

  it('replaceTodos 标记 source=model', () => {
    const { svc } = setup();
    svc.replaceTodos(SESSION, [{ id: 'a', content: 'A', status: 'pending', priority: 'low' }]);
    expect(svc.listTodos(SESSION)[0]?.source).toBe('model');
  });
});

// ─── 3. FileTouchSet ──────────────────────────────────
describe('WorkingMemoryService.fileTouch (M3-06 §7.3)', () => {
  it('recordFileTouch + list', () => {
    const { svc } = setup();
    svc.recordFileTouch(SESSION, 'src/foo.ts', 'read');
    const list = svc.listFileTouches(SESSION);
    expect(list).toHaveLength(1);
    expect(list[0]?.path).toBe('src/foo.ts');
    expect(list[0]?.count).toBe(1);
  });

  it('recordFileTouch twice increments count', () => {
    const { svc } = setup();
    svc.recordFileTouch(SESSION, 'src/foo.ts', 'read');
    svc.recordFileTouch(SESSION, 'src/foo.ts', 'read');
    const list = svc.listFileTouches(SESSION);
    expect(list).toHaveLength(1);
    expect(list[0]?.count).toBe(2);
  });

  it('summary is preserved', () => {
    const { svc } = setup();
    svc.recordFileTouch(SESSION, 'src/foo.ts', 'read', 'fixed bug');
    expect(svc.listFileTouches(SESSION)[0]?.summary).toBe('fixed bug');
  });
});

// ─── 4. OpenQuestions ─────────────────────────────────
describe('WorkingMemoryService.openQuestion (M3-06 §7.3)', () => {
  it('upsert + list', () => {
    const { svc } = setup();
    const q = svc.upsertOpenQuestion(SESSION, '需要询问用户 X？');
    expect(q.question).toBe('需要询问用户 X？');
    expect(svc.listOpenQuestions(SESSION)).toHaveLength(1);
  });

  it('upsert with context', () => {
    const { svc } = setup();
    const q = svc.upsertOpenQuestion(SESSION, 'how?', 'because');
    expect(q.context).toBe('because');
  });

  it('resolveOpenQuestion removes the question', () => {
    const { svc } = setup();
    const q = svc.upsertOpenQuestion(SESSION, 'to resolve');
    svc.resolveOpenQuestion(SESSION, q.id);
    expect(svc.listOpenQuestions(SESSION)).toHaveLength(0);
  });

  it('rejects empty question', () => {
    const { svc } = setup();
    expect(() => svc.upsertOpenQuestion(SESSION, '   ')).toThrow(/cannot be empty/);
  });
});

// ─── 5. snapshot + clearAll ───────────────────────────
describe('WorkingMemoryService.snapshot / clearAll (M3-06 §7.3)', () => {
  it('snapshot returns all 4 components', () => {
    const { svc } = setup();
    svc.upsertScratchpad(SESSION, 'a');
    svc.upsertTodo(SESSION, 'task');
    svc.recordFileTouch(SESSION, 'x.ts', 'write');
    svc.upsertOpenQuestion(SESSION, 'why?');
    const snap = svc.snapshot(SESSION);
    expect(snap.sessionId).toBe(SESSION);
    expect(snap.scratchpad).toHaveLength(1);
    expect(snap.todos).toHaveLength(1);
    expect(snap.fileTouches).toHaveLength(1);
    expect(snap.openQuestions).toHaveLength(1);
    expect(snap.updatedAt).toBeDefined();
  });

  it('clearAll wipes all components', () => {
    const { svc } = setup();
    svc.upsertScratchpad(SESSION, 'a');
    svc.upsertTodo(SESSION, 'task');
    svc.recordFileTouch(SESSION, 'x.ts', 'write');
    svc.upsertOpenQuestion(SESSION, 'why?');
    svc.clearAll(SESSION);
    const snap = svc.snapshot(SESSION);
    expect(snap.scratchpad).toHaveLength(0);
    expect(snap.todos).toHaveLength(0);
    expect(snap.fileTouches).toHaveLength(0);
    expect(snap.openQuestions).toHaveLength(0);
  });
});

// ─── 6. renderWorkingMemory 已下线 ─────────────────────
//   渲染统一走 working-memory-injector.ts 的 renderWorkingMemoryForInjection
//   （测试见 working-memory-injector.test.ts），避免两套渲染逻辑漂移。
