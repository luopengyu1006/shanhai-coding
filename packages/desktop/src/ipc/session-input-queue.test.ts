import type { SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { SessionInputQueue } from './session-input-queue.ts';

const SID = 'sess-1' as SessionId;
const SID2 = 'sess-2' as SessionId;

function makeQueue(): SessionInputQueue {
  let n = 0;
  return new SessionInputQueue({
    now: () => '2026-10-22T00:00:00.000Z',
    newId: () => `p-${++n}`,
  });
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
