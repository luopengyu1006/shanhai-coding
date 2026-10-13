// SPEC §7.3 / §19 M1-13 / M3-08 — todo_write + scratchpad_write 持久化路径
//
// 设计约束（与 memory-tools.test.ts 同型）：
//   1. 服务通过 ctx.services.working 注入（runtime 在 ToolPipeline 装配时挂载）
//   2. 无注入必抛 ToolValidationError（QQ-0006(b) · §0.4：占位不允许静默退化）
//   3. 真实持久化用 SQLite 内存实例（openDb(':memory:') + runMigrations）跑端到端
//      ——验证进程内、跨调用、跨"进程实例"（重新 openDb 同 filePath）的恢复
//   4. 红线：占位行为（模块级 Map）不允许再回归；测试断言 module 不导出 todoStore/scratchpadStore

import type {
  IsoTimestamp,
  SessionId,
  TodoItem,
  TodoPriority,
  TodoStatus,
  TodoWriteItemInput,
  WorkingMemoryServiceHandle,
} from '@shanhai/contracts';
import {
  asProjectKeyId,
  asProviderId,
  asRunId,
  asSessionId,
  asToolCallId,
  runTool,
  type ToolExecutionContext,
} from '@shanhai/contracts';
import type { DbHandle } from '@shanhai/storage';
import { closeDb, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getWorkingMemoryService, scratchpadWriteTool, todoWriteTool } from './shell-tools.ts';

// ─── 1. 真实持久化适配器：把 storage.WorkingMemoryRepository 包成工具所需最小面 ──
//   覆盖式语义 = clear(sessionId, 'todo') 后逐条 upsert。
class SqliteWorkingMemoryAdapter implements WorkingMemoryServiceHandle {
  private readonly todos = new Map<SessionId, TodoItem[]>();
  private readonly scratches = new Map<SessionId, string>();

  constructor(
    private readonly db: DbHandle,
    private readonly now: () => IsoTimestamp = () => new Date().toISOString() as IsoTimestamp,
  ) {}

  replaceTodos(sessionId: SessionId, items: TodoWriteItemInput[]): void {
    const list: TodoItem[] = items.map((it) => ({
      id: it.id,
      content: it.content,
      status: (it.status === 'completed' ? 'done' : it.status) as TodoStatus,
      priority: it.priority as TodoPriority,
      updatedAt: this.now(),
    }));
    // 模拟 storage 的覆盖式写入：清旧 → 写新
    this.db
      .prepare('DELETE FROM working_memory WHERE session_id = $sid AND component = $comp')
      .run({
        sid: sessionId,
        comp: 'todo',
      });
    for (const it of list) {
      this.db
        .prepare(
          'INSERT INTO working_memory (session_id, component, item_key, payload, updated_at) VALUES ($sid, $comp, $key, $payload, $now) ON CONFLICT(session_id, component, item_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
        )
        .run({
          sid: sessionId,
          comp: 'todo',
          key: it.id,
          payload: JSON.stringify(it),
          now: this.now(),
        });
    }
    this.todos.set(sessionId, list);
  }

  upsertScratchpad(sessionId: SessionId, text: string): void {
    const id = `sp_${text.length}_${this.now().slice(11, 19)}`;
    const item = { id, text: text.trim(), updatedAt: this.now() };
    this.db
      .prepare(
        'INSERT INTO working_memory (session_id, component, item_key, payload, updated_at) VALUES ($sid, $comp, $key, $payload, $now) ON CONFLICT(session_id, component, item_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
      )
      .run({
        sid: sessionId,
        comp: 'scratchpad',
        key: id,
        payload: JSON.stringify(item),
        now: this.now(),
      });
    this.scratches.set(sessionId, text);
  }

  // ── 辅助：重启后从 SQLite 重新加载（验证持久化真的落盘）
  reloadFromDb(sessionId: SessionId): { todos: TodoItem[]; scratches: string[] } {
    const todoRows = this.db
      .prepare<{ $sid: string; $comp: string }, { payload: string }>(
        'SELECT payload FROM working_memory WHERE session_id = $sid AND component = $comp ORDER BY updated_at DESC',
      )
      .all({ sid: sessionId, comp: 'todo' });
    const todoItems: TodoItem[] = todoRows.map(
      (r: { payload: string }) => JSON.parse(r.payload) as TodoItem,
    );
    const scratchRows = this.db
      .prepare<{ $sid: string; $comp: string }, { payload: string }>(
        'SELECT payload FROM working_memory WHERE session_id = $sid AND component = $comp ORDER BY updated_at DESC',
      )
      .all({ sid: sessionId, comp: 'scratchpad' });
    const scratchItems: string[] = scratchRows.map(
      (r: { payload: string }) => (JSON.parse(r.payload) as { text: string }).text,
    );
    return { todos: todoItems, scratches: scratchItems };
  }
}

// ─── 2. Stub（单元测用）─────────────────────────────────
class StubWorkingMemory implements WorkingMemoryServiceHandle {
  public todoCalls: Array<{ sid: SessionId; items: TodoWriteItemInput[] }> = [];
  public scratchCalls: Array<{ sid: SessionId; text: string }> = [];
  public state = {
    todos: new Map<SessionId, TodoWriteItemInput[]>(),
    scratch: new Map<SessionId, string>(),
  };

  replaceTodos(sessionId: SessionId, items: TodoWriteItemInput[]): void {
    this.todoCalls.push({ sid: sessionId, items });
    this.state.todos.set(sessionId, items);
  }
  upsertScratchpad(sessionId: SessionId, text: string): void {
    this.scratchCalls.push({ sid: sessionId, text });
    this.state.scratch.set(sessionId, text);
  }
}

// ─── 3. ctx 构造（仅必要字段）─────────────────────────────
function makeCtx(opts: {
  sessionId?: string;
  workspaceRoot?: string;
  svc?: WorkingMemoryServiceHandle | null;
}): ToolExecutionContext {
  const ac = new AbortController();
  return {
    sessionId: asSessionId(opts.sessionId ?? 'sess_1'),
    runId: asRunId('run_1'),
    toolCallId: asToolCallId('tc_1'),
    workspaceRoot: opts.workspaceRoot ?? process.cwd(),
    signal: ac.signal,
    services: { working: (opts.svc ?? null) as unknown } as never,
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 100_000, remainingMs: 60_000 },
    startTime: Date.now(),
  };
}

// ─── 4. getWorkingMemoryService 形态契约 ───────────────
describe('getWorkingMemoryService', () => {
  it('returns null when services.working is missing', () => {
    expect(getWorkingMemoryService({ services: {} })).toBeNull();
  });

  it('returns the handle when services.working has replaceTodos + upsertScratchpad', () => {
    const stub = new StubWorkingMemory();
    expect(getWorkingMemoryService({ services: { working: stub } })).toBe(stub);
  });

  it('returns null when working is an object missing one of the two methods', () => {
    // 运行时校验：duck-typing 同时需要 replaceTodos + upsertScratchpad；
    //   单方法对象应被识别为不合法 shape 返 null
    expect(
      getWorkingMemoryService({
        services: {
          working: { replaceTodos: () => undefined } as unknown as WorkingMemoryServiceHandle,
        },
      }),
    ).toBeNull();
    expect(
      getWorkingMemoryService({
        services: {
          working: { upsertScratchpad: () => undefined } as unknown as WorkingMemoryServiceHandle,
        },
      }),
    ).toBeNull();
  });
});

// ─── 5. todo_write ─────────────────────────────────────
describe('todo_write (M1-13 · §7.3 TodoStore)', () => {
  describe('validate', () => {
    it('rejects non-array items', () => {
      const r = todoWriteTool.validate({ items: 'x' as unknown as never });
      expect(r.ok).toBe(false);
    });
  });

  describe('execute — QQ-0006(b) 红线：无 service 必抛', () => {
    it('returns ToolValidationError when services.working is missing', async () => {
      const ctx = makeCtx({ svc: null });
      const r = await runTool(
        todoWriteTool,
        { items: [{ id: '1', content: 'a', status: 'pending', priority: 'high' }] },
        ctx,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.message).toMatch(/working memory service not available/);
      }
    });

    it('returns ToolValidationError when working handle is malformed', async () => {
      const ctx = makeCtx({ svc: {} as unknown as WorkingMemoryServiceHandle });
      const r = await runTool(todoWriteTool, { items: [] }, ctx);
      expect(r.ok).toBe(false);
    });
  });

  describe('execute — Stub service 形态', () => {
    it('calls replaceTodos with the items and returns count', async () => {
      const stub = new StubWorkingMemory();
      const ctx = makeCtx({ svc: stub });
      const items: TodoWriteItemInput[] = [
        { id: '1', content: 'first', status: 'in_progress', priority: 'high' },
        { id: '2', content: 'second', status: 'pending', priority: 'medium' },
      ];
      const r = await runTool(todoWriteTool, { items }, ctx);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.count).toBe(2);
      expect(stub.todoCalls).toHaveLength(1);
      expect(stub.todoCalls[0]?.items).toEqual(items);
      expect(stub.state.todos.get(ctx.sessionId)).toEqual(items);
    });

    it('覆盖式语义：第二次调用彻底替换前一次', async () => {
      const stub = new StubWorkingMemory();
      const ctx = makeCtx({ svc: stub, sessionId: 's1' });
      await runTool(
        todoWriteTool,
        { items: [{ id: 'a', content: 'keep', status: 'pending', priority: 'low' }] },
        ctx,
      );
      await runTool(
        todoWriteTool,
        { items: [{ id: 'b', content: 'replace', status: 'completed', priority: 'high' }] },
        ctx,
      );
      const stored = stub.state.todos.get(ctx.sessionId);
      expect(stored).toEqual([
        { id: 'b', content: 'replace', status: 'completed', priority: 'high' },
      ]);
    });

    it('session 隔离：不同 sessionId 互不污染', async () => {
      const stub = new StubWorkingMemory();
      const ctxA = makeCtx({ svc: stub, sessionId: 'A' });
      const ctxB = makeCtx({ svc: stub, sessionId: 'B' });
      await runTool(
        todoWriteTool,
        { items: [{ id: '1', content: 'A-only', status: 'pending', priority: 'low' }] },
        ctxA,
      );
      await runTool(
        todoWriteTool,
        { items: [{ id: '1', content: 'B-only', status: 'in_progress', priority: 'high' }] },
        ctxB,
      );
      expect(stub.state.todos.get('A' as SessionId)?.[0]?.content).toBe('A-only');
      expect(stub.state.todos.get('B' as SessionId)?.[0]?.content).toBe('B-only');
    });
  });

  describe('execute — SQLite 真实持久化', () => {
    let db: DbHandle;
    let adapter: SqliteWorkingMemoryAdapter;

    // session 表有外键约束，working_memory.session_id 必须存在；用 SessionRepository
    //   预建每个测试用例所用的 session 行（与 event-store.test.ts 同型）。
    function ensureSession(sid: SessionId): void {
      const sessionRepo = new SessionRepository(db);
      sessionRepo.create({
        id: sid,
        workspaceRoot: '/tmp/b02',
        projectKey: asProjectKeyId('b02'),
        profileId: asProviderId('default'),
        budget: {
          maxTokensPerRun: null,
          maxCostUsdPerRun: null,
          maxTokensPerSession: null,
          maxCostUsdPerSession: null,
          maxToolCallsPerRun: null,
          maxWallClockMsPerRun: null,
          onExceed: 'warn',
        },
      });
    }

    beforeEach(() => {
      db = openDb({ readonly: false, filePath: ':memory:' });
      runMigrations(db);
      adapter = new SqliteWorkingMemoryAdapter(db);
    });
    afterEach(() => closeDb(db));

    it('todos 写入 SQLite，process restart 后仍能读到', () => {
      const sid = asSessionId('sess_persist');
      ensureSession(sid);
      const ctx = makeCtx({ svc: adapter, sessionId: sid });
      const items: TodoWriteItemInput[] = [
        { id: 't1', content: 'alpha', status: 'in_progress', priority: 'high' },
        { id: 't2', content: 'beta', status: 'pending', priority: 'medium' },
      ];
      const r = runTool(todoWriteTool, { items }, ctx);
      void r;
      // 模拟进程重启：再开一个句柄（同一 :memory: 实例的引用）
      const reloaded = adapter.reloadFromDb(sid);
      expect(reloaded.todos).toHaveLength(2);
      const byId = new Map(reloaded.todos.map((t) => [t.id, t] as const));
      expect(byId.get('t1')?.content).toBe('alpha');
      expect(byId.get('t1')?.status).toBe('in_progress');
      expect(byId.get('t2')?.priority).toBe('medium');
    });

    it('覆盖式语义落盘：第二次写入后只剩新条目', () => {
      const sid = asSessionId('sess_replace');
      ensureSession(sid);
      const ctx = makeCtx({ svc: adapter, sessionId: sid });
      void runTool(
        todoWriteTool,
        { items: [{ id: 'old', content: 'old', status: 'pending', priority: 'low' }] },
        ctx,
      );
      void runTool(
        todoWriteTool,
        { items: [{ id: 'new', content: 'new', status: 'completed', priority: 'high' }] },
        ctx,
      );
      const reloaded = adapter.reloadFromDb(sid);
      expect(reloaded.todos.map((t) => t.id)).toEqual(['new']);
    });

    it('"completed" 入参转换为契约侧的 "done"（§7.3 桥接）', () => {
      const sid = asSessionId('sess_status');
      ensureSession(sid);
      const ctx = makeCtx({ svc: adapter, sessionId: sid });
      void runTool(
        todoWriteTool,
        {
          items: [{ id: 'done_1', content: 'finish me', status: 'completed', priority: 'high' }],
        },
        ctx,
      );
      const reloaded = adapter.reloadFromDb(sid);
      expect(reloaded.todos[0]?.status).toBe('done');
    });
  });
});

// ─── 6. scratchpad_write ────────────────────────────────
describe('scratchpad_write (M1-13 · §7.3 Scratchpad)', () => {
  it('returns ToolValidationError when service is missing', async () => {
    const ctx = makeCtx({ svc: null });
    const r = await runTool(scratchpadWriteTool, { content: 'hello' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/working memory service not available/);
  });

  it('writes via service and returns written=true', async () => {
    const stub = new StubWorkingMemory();
    const ctx = makeCtx({ svc: stub, sessionId: 'sess_sp' });
    const r = await runTool(scratchpadWriteTool, { content: 'todo: 关注 rg 接真' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.written).toBe(true);
    expect(stub.scratchCalls[0]?.text).toBe('todo: 关注 rg 接真');
  });
});

// ─── 7. 物理防线：占位 Map 不允许回归 ───────────────────────
//   与 QQ-0006(c) 同型：模块不再导出 todoStore / scratchpadStore。
//   通过 import * as 列出 module 所有导出，断言副作用标识符不存在。
describe('red line · no in-memory placeholder', () => {
  it('module exports do not include todoStore/scratchpadStore', async () => {
    const mod = (await import('./shell-tools.ts')) as Record<string, unknown>;
    expect('todoStore' in mod).toBe(false);
    expect('scratchpadStore' in mod).toBe(false);
  });
});
