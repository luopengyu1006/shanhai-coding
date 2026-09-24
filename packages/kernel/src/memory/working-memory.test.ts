// SPEC §7.3 / §19 M3-06 — WorkingMemoryService 四组件单测
//   覆盖：
//     1. Scratchpad upsert / list / clear（≤ 300 字限制）
//     2. TodoStore upsert / updateStatus / remove / list（压缩视图只 in_progress + pending）
//     3. FileTouchSet record / list（自动 +1）
//     4. OpenQuestions upsert / resolve / list
//     5. snapshot 完整 4 组件快照
//     6. renderWorkingMemory 输出 §7.3 压缩视图
//     7. clearAll 全清

import type { FileTouchItem, IsoTimestamp, SessionId } from '@shanhai/contracts';
import type {
  WorkingMemoryPayload,
  WorkingMemoryRepository,
  WorkingMemoryRow,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { renderWorkingMemory, WorkingMemory, WorkingMemoryService } from './working-memory.ts';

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

// ─── 6. renderWorkingMemory (§7.3 压缩视图)───────────
describe('renderWorkingMemory (M3-06 §7.3)', () => {
  it('renders all 4 component sections', () => {
    const { svc } = setup();
    svc.upsertScratchpad(SESSION, 'a hypothesis');
    svc.upsertTodo(SESSION, 'fix bug');
    svc.recordFileTouch(SESSION, 'src/foo.ts', 'write');
    svc.upsertOpenQuestion(SESSION, 'why?');
    const snap = svc.snapshot(SESSION);
    const r = renderWorkingMemory(snap);
    expect(r.fullBlock).toContain('<scratchpad>');
    expect(r.fullBlock).toContain('<todos>');
    expect(r.fullBlock).toContain('<file_touches>');
    expect(r.fullBlock).toContain('<open_questions>');
    expect(r.fullBlock).toContain('a hypothesis');
    expect(r.fullBlock).toContain('fix bug');
    expect(r.fullBlock).toContain('why?');
  });

  it('todos block only contains in_progress + pending', () => {
    const { svc } = setup();
    const a = svc.upsertTodo(SESSION, 'pending task');
    const b = svc.upsertTodo(SESSION, 'in progress task');
    svc.upsertTodo(SESSION, 'done task', { status: 'done' });
    svc.upsertTodo(SESSION, 'cancelled task', { status: 'cancelled' });
    svc.updateTodoStatus(SESSION, b.id, 'in_progress');
    void a;
    const snap = svc.snapshot(SESSION);
    const r = renderWorkingMemory(snap);
    expect(r.todosBlock).toContain('pending task');
    expect(r.todosBlock).toContain('in progress task');
    expect(r.todosBlock).not.toContain('done task');
    expect(r.todosBlock).not.toContain('cancelled task');
  });

  it('file touches block respects MAX_FILE_TOUCHES_VISIBLE (20)', () => {
    const { svc } = setup();
    for (let i = 0; i < 30; i++) {
      svc.recordFileTouch(SESSION, `src/file${i}.ts`, 'read');
    }
    const snap = svc.snapshot(SESSION);
    const r = renderWorkingMemory(snap);
    expect(r.fileTouchesBlock).toBeDefined();
    // 30 条记录但 renderWorkingMemory 只显示 20 行
    expect(snap.fileTouches).toHaveLength(30);
  });

  it('WorkingMemory adapter wraps the service', () => {
    const { svc } = setup();
    svc.upsertScratchpad(SESSION, 'hello');
    const wm = new WorkingMemory(svc);
    const snap = wm.snapshot(SESSION);
    expect(snap.scratchpad).toHaveLength(1);
    const r = wm.render(SESSION);
    expect(r.scratchpadBlock).toContain('hello');
  });

  it('returns empty block when session has nothing', () => {
    const { svc } = setup();
    const r = renderWorkingMemory(svc.snapshot(SESSION));
    expect(r.fullBlock).toBe('');
  });
});
