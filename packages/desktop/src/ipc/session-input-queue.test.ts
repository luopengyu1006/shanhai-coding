import type { PendingInput, SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { type PendingInputStore, SessionInputQueue } from './session-input-queue.ts';

const SID = 'sess-1' as SessionId;
const SID2 = 'sess-2' as SessionId;

function makeQueue(): SessionInputQueue {
  let n = 0;
  return new SessionInputQueue({
    now: () => '2026-10-22T00:00:00.000Z',
    newId: () => `p-${++n}`,
  });
}

/** 内存假实现：模拟 PendingInputRepository（避免单测依赖 better-sqlite3）。 */
function makeMemoryStore(seed: PendingInput[] = []): PendingInputStore & {
  rows: Map<string, PendingInput>;
} {
  const rows = new Map<string, PendingInput>(seed.map((x) => [x.id, x]));
  return {
    rows,
    listAll() {
      const bySession = new Map<SessionId, PendingInput[]>();
      for (const item of rows.values()) {
        const list = bySession.get(item.sessionId);
        if (list) list.push(item);
        else bySession.set(item.sessionId, [item]);
      }
      return [...bySession.entries()].map(([sessionId, items]) => ({ sessionId, items }));
    },
    insert(item) {
      rows.set(item.id, item);
    },
    remove(id) {
      rows.delete(id);
    },
    removeBySession(sessionId) {
      for (const [id, item] of rows) if (item.sessionId === sessionId) rows.delete(id);
    },
    removeAll() {
      rows.clear();
    },
  };
}

describe('SessionInputQueue（P1 运行中排队）', () => {
  it('enqueue / list 保持 FIFO，且按 session 隔离', () => {
    const q = makeQueue();
    const a = q.enqueue(SID, 'first');
    const b = q.enqueue(SID, 'second');
    q.enqueue(SID2, 'other');

    expect(a.id).toBe('p-1');
    expect(a.sessionId).toBe(SID);
    expect(a.text).toBe('first');
    expect(q.list(SID).map((x) => x.text)).toEqual(['first', 'second']);
    expect(q.list(SID2).map((x) => x.text)).toEqual(['other']);
    expect(b.createdAt).toBe('2026-10-22T00:00:00.000Z');
  });

  it('shift 出队；空队列返 undefined 并清掉 session key', () => {
    const q = makeQueue();
    q.enqueue(SID, 'only');
    expect(q.shift(SID)?.text).toBe('only');
    expect(q.shift(SID)).toBeUndefined();
    expect(q.has(SID)).toBe(false);
    expect(q.list(SID)).toEqual([]);
  });

  it('unshift 把失败派发的条目放回队首（保留用户输入）', () => {
    const q = makeQueue();
    const first = q.enqueue(SID, 'first');
    q.enqueue(SID, 'second');
    const head = q.shift(SID);
    expect(head?.text).toBe('first');
    q.unshift(SID, head ?? first);
    expect(q.list(SID).map((x) => x.text)).toEqual(['first', 'second']);
  });

  it('cancel 精确删除；未命中返回 false', () => {
    const q = makeQueue();
    const a = q.enqueue(SID, 'a');
    q.enqueue(SID, 'b');
    expect(q.cancel(SID, a.id)).toBe(true);
    expect(q.list(SID).map((x) => x.text)).toEqual(['b']);
    expect(q.cancel(SID, 'not-exist')).toBe(false);
  });

  it('clear / clearAll 返回清理结果', () => {
    const q = makeQueue();
    q.enqueue(SID, 'a');
    q.enqueue(SID, 'b');
    q.enqueue(SID2, 'c');
    expect(q.clear(SID)).toBe(2);
    expect(q.list(SID)).toEqual([]);
    expect(q.clearAll()).toEqual([SID2]);
    expect(q.list(SID2)).toEqual([]);
  });
});

describe('SessionInputQueue（P2 落盘 / 重启恢复）', () => {
  it('enqueue / cancel / shift 写穿到 store', () => {
    const store = makeMemoryStore();
    let n = 0;
    const q = new SessionInputQueue({
      now: () => '2026-10-23T00:00:00.000Z',
      newId: () => `p-${++n}`,
      store,
    });

    const a = q.enqueue(SID, 'a');
    const b = q.enqueue(SID, 'b');
    expect([...store.rows.keys()]).toEqual([a.id, b.id]);

    q.cancel(SID, a.id);
    expect(store.rows.has(a.id)).toBe(false);

    q.shift(SID);
    expect(store.rows.has(b.id)).toBe(false);
    expect(store.rows.size).toBe(0);
  });

  it('clear / clearAll 同步清空 store', () => {
    const store = makeMemoryStore();
    let n = 0;
    const q = new SessionInputQueue({ newId: () => `p-${++n}`, store });
    q.enqueue(SID, 'a');
    q.enqueue(SID2, 'b');
    q.clear(SID);
    expect(store.rows.size).toBe(1);
    q.clearAll();
    expect(store.rows.size).toBe(0);
  });

  it('构造时从 store 恢复队列并打 restored 标记（按会话分组）', () => {
    const store = makeMemoryStore([
      { id: 'old-1', sessionId: SID, text: '上次没发出去', createdAt: '2026-10-22T00:00:00.000Z' },
      { id: 'old-2', sessionId: SID2, text: '另一个会话', createdAt: '2026-10-22T00:00:01.000Z' },
    ]);
    const q = new SessionInputQueue({ store });

    expect(q.list(SID).map((x) => x.text)).toEqual(['上次没发出去']);
    expect(q.list(SID)[0]?.restored).toBe(true);
    expect(q.isRestored(SID)).toBe(true);
    expect(q.restoredSessionIds().sort()).toEqual([SID, SID2].sort());
    // 恢复只读，不该改动磁盘
    expect(store.rows.size).toBe(2);
  });

  it('恢复的条目被派发后不再是 restored', () => {
    const store = makeMemoryStore([
      { id: 'old-1', sessionId: SID, text: 'x', createdAt: '2026-10-22T00:00:00.000Z' },
    ]);
    const q = new SessionInputQueue({ store });
    q.shift(SID);
    expect(q.isRestored(SID)).toBe(false);
    expect(q.restoredSessionIds()).toEqual([]);
  });

  it('store 抛错时不影响内存队列（§0.1 hard rule 10）', () => {
    const broken: PendingInputStore = {
      listAll: () => {
        throw new Error('db down');
      },
      insert: () => {
        throw new Error('db down');
      },
      remove: () => {
        throw new Error('db down');
      },
      removeBySession: () => {
        throw new Error('db down');
      },
      removeAll: () => {
        throw new Error('db down');
      },
    };
    let n = 0;
    const q = new SessionInputQueue({ newId: () => `p-${++n}`, store: broken });
    expect(() => q.enqueue(SID, 'still works')).not.toThrow();
    expect(q.list(SID).map((x) => x.text)).toEqual(['still works']);
    expect(() => q.shift(SID)).not.toThrow();
    expect(() => q.clearAll()).not.toThrow();
  });
});
