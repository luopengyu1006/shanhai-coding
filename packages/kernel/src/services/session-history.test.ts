import type { IsoTimestamp, SessionId } from '@shanhai/contracts';
import { asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { SessionHistoryService } from './session-history.ts';

const SID_A = asSessionId('s_a_00000000000000000000000000000');
const SID_B = asSessionId('s_b_00000000000000000000000000000');
const ISO = (s: string): IsoTimestamp => s as IsoTimestamp;

// §19 M5-09 / ADR-0046 — SessionHistoryService 单测
//   鸭子类型依赖：测试内 stub repo + stub events，避免 spawn better-sqlite3。

class StubRepo {
  summaries: Array<{
    id: SessionId;
    title: string;
    projectKey: string;
    status: 'idle' | 'running' | 'awaiting_permission' | 'paused' | 'failed' | 'archived';
    tags: string[];
    parentSessionId: SessionId | null;
    createdAt: IsoTimestamp;
    updatedAt: IsoTimestamp;
    lastEventSeq: number;
  }> = [];

  /** §P2-C — 模拟 SessionRepository.getById，loadSessionWithMeta 兜底用 */
  getById(id: SessionId) {
    return this.summaries.find((s) => s.id === id) ?? null;
  }

  listSummaries(opts?: {
    projectKey?: string;
    includeArchived?: boolean;
    limit?: number;
    titleContains?: string;
  }) {
    let out = [...this.summaries];
    if (!opts?.includeArchived) out = out.filter((s) => s.status !== 'archived');
    if (opts?.projectKey) out = out.filter((s) => s.projectKey === opts.projectKey);
    if (opts?.titleContains) {
      const q = opts.titleContains.toLowerCase();
      out = out.filter((s) => s.title.toLowerCase().includes(q));
    }
    if (opts?.limit) out = out.slice(0, opts.limit);
    return out;
  }

  setTags(id: SessionId, tags: readonly string[]) {
    const cleaned = [...new Set(tags.map((t) => t.trim()).filter((t) => t.length > 0))].sort();
    const found = this.summaries.find((s) => s.id === id);
    if (!found) throw new Error(`session not found: ${id}`);
    found.tags = cleaned;
    return cleaned;
  }
  setArchived(id: SessionId, archived: boolean) {
    const found = this.summaries.find((s) => s.id === id);
    if (!found) throw new Error(`session not found: ${id}`);
    found.status = archived ? 'archived' : 'idle';
  }
  // §P2-D — 给 deleteSessions 测试用：真实按 id 从 summaries 中删
  deleteOne(id: SessionId): number {
    const before = this.summaries.length;
    this.summaries = this.summaries.filter((s) => s.id !== id);
    return before - this.summaries.length;
  }
  deleteMany(opts: { ids?: readonly SessionId[]; includeArchived?: boolean } = {}): number {
    if (opts.ids && opts.ids.length > 0) {
      const set = new Set(opts.ids);
      const before = this.summaries.length;
      this.summaries = this.summaries.filter((s) => !set.has(s.id));
      return before - this.summaries.length;
    }
    if (opts.includeArchived === true) {
      const n = this.summaries.length;
      this.summaries = [];
      return n;
    }
    const before = this.summaries.length;
    this.summaries = this.summaries.filter((s) => s.status !== 'archived');
    return before - this.summaries.length;
  }
  exportEventsJson(id: SessionId) {
    const found = this.summaries.find((s) => s.id === id);
    if (!found) throw new Error(`session not found: ${id}`);
    const json = JSON.stringify({
      version: 1,
      meta: { id: found.id, title: found.title },
      events: [],
    });
    return { json, eventCount: 0, byteSize: Buffer.byteLength(json, 'utf-8') };
  }
}

class StubEvents {
  rows: Array<{
    sessionId: SessionId;
    seq: number;
    type: string;
    runId: string | null;
    at: IsoTimestamp;
    payloadText: string;
    /** §P2-C：与 payloadText 对齐（脱壳后的对象），不过 scanForSearch 直接用 payloadText */
    payload?: unknown;
  }> = [];
  /** §P2-D-fix — 测试 appendUserMessage 用：记录 append 调用 */
  appendedEvents: Array<{ sessionId: SessionId; event: unknown; opts?: unknown }> = [];
  append(
    sessionId: SessionId,
    event: unknown,
    opts?: { eventId?: unknown; at?: IsoTimestamp },
  ): number {
    this.appendedEvents.push({ sessionId, event, opts });
    return this.appendedEvents.length;
  }
  scanForSearch(opts: { projectKey?: string; typePrefix?: string; limit?: number }) {
    let out = [...this.rows];
    if (opts.typePrefix) out = out.filter((r) => r.type.startsWith(opts.typePrefix ?? ''));
    if (opts.limit) out = out.slice(0, opts.limit);
    return out;
  }
  // §P2-D — 给 deleteSessions 测试用：按 id 列表清空 events
  deleteManyForSessions(opts: { ids: readonly SessionId[] }) {
    const set = new Set(opts.ids);
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !set.has(r.sessionId));
    return before - this.rows.length;
  }
  /**
   * §P2-C — 模拟 EventStore.readEventsForSession。
   *   鸭子类型：仅按 sessionId + (fromSeq?, limit?) 过滤；payload 用自身对象（不入 payloadText 解析）
   */
  readEventsForSession(sessionId: SessionId, opts: { fromSeq?: number; limit?: number } = {}) {
    let out = this.rows.filter((r) => r.sessionId === sessionId);
    if (typeof opts.fromSeq === 'number') out = out.filter((r) => r.seq > opts.fromSeq!);
    if (typeof opts.limit === 'number') out = out.slice(0, opts.limit);
    return out.map((r) => ({
      seq: r.seq,
      type: r.type,
      payload: r.payload ?? safeParse(r.payloadText),
      runId: r.runId,
      at: r.at,
    }));
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function setup() {
  const repo = new StubRepo();
  const events = new StubEvents();
  const svc = new SessionHistoryService({
    repo: repo as never,
    events: events as never,
  });
  return { svc, repo, events };
}

describe('SessionHistoryService — list', () => {
  it('excludes archived by default', () => {
    const { svc, repo } = setup();
    repo.summaries = [
      {
        id: SID_A,
        title: 'a',
        projectKey: 'p',
        status: 'idle',
        tags: [],
        parentSessionId: null,
        createdAt: ISO('2026-01-01T00:00:00.000Z'),
        updatedAt: ISO('2026-01-01T00:00:00.000Z'),
        lastEventSeq: 0,
      },
      {
        id: SID_B,
        title: 'b',
        projectKey: 'p',
        status: 'archived',
        tags: [],
        parentSessionId: null,
        createdAt: ISO('2026-01-02T00:00:00.000Z'),
        updatedAt: ISO('2026-01-02T00:00:00.000Z'),
        lastEventSeq: 0,
      },
    ];
    const list = svc.list();
    expect(list.map((s) => s.id)).toEqual([SID_A]);
  });
});

describe('SessionHistoryService — setTags', () => {
  it('cleans, dedupes, sorts', () => {
    const { svc, repo } = setup();
    repo.summaries = [
      {
        id: SID_A,
        title: 'a',
        projectKey: 'p',
        status: 'idle',
        tags: [],
        parentSessionId: null,
        createdAt: ISO('2026-01-01T00:00:00.000Z'),
        updatedAt: ISO('2026-01-01T00:00:00.000Z'),
        lastEventSeq: 0,
      },
    ];
    const result = svc.setTags(SID_A, ['  c  ', 'a', 'c', 'b', '', 'a']);
    expect(result).toEqual(['a', 'b', 'c']);
  });
  it('throws on missing session (delegated to repo)', () => {
    const { svc } = setup();
    expect(() => svc.setTags(asSessionId('missing'), ['x'])).toThrow(/session not found/);
  });
});

describe('SessionHistoryService — setArchived', () => {
  it('flips status to archived then back to idle', () => {
    const { svc, repo } = setup();
    repo.summaries = [
      {
        id: SID_A,
        title: 'a',
        projectKey: 'p',
        status: 'idle',
        tags: [],
        parentSessionId: null,
        createdAt: ISO('2026-01-01T00:00:00.000Z'),
        updatedAt: ISO('2026-01-01T00:00:00.000Z'),
        lastEventSeq: 0,
      },
    ];
    svc.setArchived(SID_A, true);
    expect(repo.summaries[0]?.status).toBe('archived');
    svc.setArchived(SID_A, false);
    expect(repo.summaries[0]?.status).toBe('idle');
  });
});

describe('SessionHistoryService — search', () => {
  it('throws when query is empty', () => {
    const { svc } = setup();
    expect(() => svc.search({ query: '' })).toThrow(/query required/);
  });

  it('returns matching hits with snippet', () => {
    const { svc, events } = setup();
    events.rows = [
      {
        sessionId: SID_A,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:00.000Z'),
        payloadText: JSON.stringify({ content: 'hello world' }),
      },
      {
        sessionId: SID_A,
        seq: 2,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:01.000Z'),
        payloadText: JSON.stringify({ content: 'goodbye world' }),
      },
      {
        sessionId: SID_B,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-02T00:00:00.000Z'),
        payloadText: JSON.stringify({ content: 'unrelated' }),
      },
    ];
    const r = svc.search({ query: 'hello' });
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]?.sessionId).toBe(SID_A);
    expect(r.hits[0]?.seq).toBe(1);
    expect(r.hits[0]?.snippet).toContain('hello');
    expect(r.sessionIds).toEqual([SID_A]);
  });

  it('respects caseInsensitive', () => {
    const { svc, events } = setup();
    events.rows = [
      {
        sessionId: SID_A,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:00.000Z'),
        payloadText: JSON.stringify({ content: 'Hello' }),
      },
    ];
    const noCi = svc.search({ query: 'hello' });
    expect(noCi.hits).toHaveLength(0);
    const ci = svc.search({ query: 'HELLO', caseInsensitive: true });
    expect(ci.hits).toHaveLength(1);
  });

  it('treats regex metachars literally (no false matches)', () => {
    const { svc, events } = setup();
    events.rows = [
      {
        sessionId: SID_A,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:00.000Z'),
        payloadText: JSON.stringify({ content: 'a.b.c' }),
      },
      {
        sessionId: SID_A,
        seq: 2,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:01.000Z'),
        payloadText: JSON.stringify({ content: 'abc' }),
      },
    ];
    // "a.b.c"（按字面）只在 "a.b.c" 内命中；"a.b" 不在 "abc" 内（字面点不匹配）
    const r1 = svc.search({ query: 'a.b.c' });
    expect(r1.hits).toHaveLength(1);
    expect(r1.hits[0]?.seq).toBe(1);
    const r2 = svc.search({ query: 'a.b' });
    expect(r2.hits).toHaveLength(1); // "a.b.c" 包含字面 "a.b"
  });

  it('respects maxResults truncation', () => {
    const { svc, events } = setup();
    events.rows = Array.from({ length: 20 }, (_, i) => ({
      sessionId: SID_A,
      seq: i + 1,
      type: 'message.created',
      runId: null,
      at: ISO('2026-01-01T00:00:00.000Z'),
      payloadText: JSON.stringify({ content: `match ${i}` }),
    }));
    const r = svc.search({ query: 'match', maxResults: 5 });
    expect(r.hits).toHaveLength(5);
  });
});

describe('SessionHistoryService — §P2-D-fix appendUserMessage', () => {
  it('空文本 → no-op，不调 append', () => {
    const { events } = setup();
    const { svc } = setup();
    void events;
    const seq = svc.appendUserMessage(SID_A, '', ISO('2026-10-14T10:00:00.000Z'));
    expect(seq).toBe(0);
  });

  it('非空文本 → 调 append 一次，event type/message.role/at/message.id 全部正确', () => {
    const { svc, events } = setup();
    const at = ISO('2026-10-14T10:00:00.000Z');
    const seq = svc.appendUserMessage(SID_A, '你好', at);
    expect(seq).toBe(1);
    expect(events.appendedEvents).toHaveLength(1);
    const call = events.appendedEvents[0]!;
    expect(call.sessionId).toBe(SID_A);
    const ev = call.event as {
      type: string;
      runId: string | null;
      message: { role: string; parts: Array<{ type: string; text: string }> };
      at: string;
    };
    expect(ev.type).toBe('message.appended');
    expect(ev.runId).toBeNull();
    expect(ev.message.role).toBe('user');
    expect(ev.message.parts).toEqual([{ type: 'text', text: '你好' }]);
    expect(ev.at).toBe(at);
    expect(typeof (ev.message as unknown as { id?: string }).id).toBe('string');
    expect((ev.message as unknown as { id: string }).id.length).toBeGreaterThan(0);
  });
});

// ─── §P2-D — 删除会话（events + sessions 两表） ───────────────────────

describe('SessionHistoryService — §P2-D deleteSessions', () => {
  function seedTwo(repo: StubRepo, events: StubEvents) {
    repo.summaries = [
      {
        id: SID_A,
        title: 'a',
        projectKey: 'p',
        status: 'idle',
        tags: [],
        parentSessionId: null,
        createdAt: ISO('2026-01-01T00:00:00.000Z'),
        updatedAt: ISO('2026-01-01T00:00:00.000Z'),
        lastEventSeq: 0,
      },
      {
        id: SID_B,
        title: 'b',
        projectKey: 'p',
        status: 'idle',
        tags: [],
        parentSessionId: null,
        createdAt: ISO('2026-01-02T00:00:00.000Z'),
        updatedAt: ISO('2026-01-02T00:00:00.000Z'),
        lastEventSeq: 0,
      },
    ];
    events.rows = [
      {
        sessionId: SID_A,
        seq: 1,
        type: 'x',
        runId: null,
        at: ISO('2026-01-01T00:00:00.000Z'),
        payloadText: '',
      },
      {
        sessionId: SID_B,
        seq: 1,
        type: 'x',
        runId: null,
        at: ISO('2026-01-02T00:00:00.000Z'),
        payloadText: '',
      },
    ];
  }

  it('按 ids 删：sessions + events 一起清', () => {
    const { svc, repo, events } = setup();
    seedTwo(repo, events);
    const deleted = svc.deleteSessions({ ids: [SID_A] });
    expect(deleted).toBe(1);
    expect(repo.summaries.map((s) => s.id)).toEqual([SID_B]);
    expect(events.rows.map((e) => e.sessionId)).toEqual([SID_B]);
  });

  it('空 ids + 非 deleteAll → 0 changes，repo/events 都不动', () => {
    const { svc, repo, events } = setup();
    seedTwo(repo, events);
    const deleted = svc.deleteSessions({ ids: [] });
    expect(deleted).toBe(0);
    expect(repo.summaries).toHaveLength(2);
    expect(events.rows).toHaveLength(2);
  });

  it('deleteAll 默认排除 archived', () => {
    const { svc, repo, events } = setup();
    seedTwo(repo, events);
    repo.summaries[0]!.status = 'archived';
    const deleted = svc.deleteSessions({ deleteAll: true });
    // list 默认排除 archived → targets 只含 SID_B → 删 SID_B；SID_A 保留
    expect(deleted).toBe(1);
    expect(repo.summaries.map((s) => s.id)).toEqual([SID_B]);
  });

  it('deleteAll + includeArchived:true → 全清', () => {
    const { svc, repo, events } = setup();
    seedTwo(repo, events);
    repo.summaries[0]!.status = 'archived';
    const deleted = svc.deleteSessions({ deleteAll: true, includeArchived: true });
    expect(deleted).toBe(2);
    expect(repo.summaries).toHaveLength(0);
  });
});

// ─── §P2-C — 重启恢复 / 切到历史会话的按需加载 ───────────────────────

describe('SessionHistoryService — §P2-C loadBySession', () => {
  it('全量拉一个 sid 的 events + 末位置 lastSeq', () => {
    const { svc, events } = setup();
    events.rows = [
      {
        sessionId: SID_A,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:00.000Z'),
        payloadText: '',
        payload: { content: 'hi' },
      },
      {
        sessionId: SID_A,
        seq: 2,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:01.000Z'),
        payloadText: '',
        payload: { content: 'world' },
      },
      {
        sessionId: SID_B,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-02T00:00:00.000Z'),
        payloadText: '',
        payload: { content: 'other sid' },
      },
    ];
    const r = svc.loadBySession(SID_A);
    expect(r.events).toHaveLength(2);
    expect(r.lastSeq).toBe(2);
    expect(r.events[0]?.payload).toEqual({ content: 'hi' });
  });

  it('fromSeq 增量：只拉 seq > fromSeq 的', () => {
    const { svc, events } = setup();
    events.rows = Array.from({ length: 5 }, (_, i) => ({
      sessionId: SID_A,
      seq: i + 1,
      type: 'message.created',
      runId: null,
      at: ISO('2026-01-01T00:00:00.000Z'),
      payloadText: '',
      payload: { content: `m${i}` },
    }));
    const r = svc.loadBySession(SID_A, { fromSeq: 2 });
    expect(r.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(r.lastSeq).toBe(5);
  });

  it('limit 截断', () => {
    const { svc, events } = setup();
    events.rows = Array.from({ length: 10 }, (_, i) => ({
      sessionId: SID_A,
      seq: i + 1,
      type: 'message.created',
      runId: null,
      at: ISO('2026-01-01T00:00:00.000Z'),
      payloadText: '',
      payload: { content: `m${i}` },
    }));
    const r = svc.loadBySession(SID_A, { limit: 3 });
    expect(r.events).toHaveLength(3);
    expect(r.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(r.lastSeq).toBe(3);
  });

  it('不存在 sid → events=[] + lastSeq=0，不抛', () => {
    const { svc } = setup();
    const r = svc.loadBySession(asSessionId('s_nonexistent'));
    expect(r.events).toHaveLength(0);
    expect(r.lastSeq).toBe(0);
  });
});

describe('SessionHistoryService — §P2-C loadSessionWithMeta', () => {
  it('返 events + meta（含 title/createdAt/updatedAt）', () => {
    const { svc, repo, events } = setup();
    repo.summaries = [
      {
        id: SID_A,
        title: 'hello',
        projectKey: 'p',
        status: 'idle',
        tags: [],
        parentSessionId: null,
        createdAt: ISO('2026-01-01T00:00:00.000Z'),
        updatedAt: ISO('2026-01-02T00:00:00.000Z'),
        lastEventSeq: 5,
      },
    ];
    events.rows = [
      {
        sessionId: SID_A,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:00.000Z'),
        payloadText: '',
        payload: { content: 'a' },
      },
    ];
    const r = svc.loadSessionWithMeta(SID_A);
    expect(r.events).toHaveLength(1);
    expect(r.meta).not.toBeNull();
    expect(r.meta?.title).toBe('hello');
    expect(r.meta?.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(r.meta?.updatedAt).toBe('2026-01-02T00:00:00.000Z');
    expect(r.lastSeq).toBe(1);
  });

  it('session 元数据缺失 → meta=null（兜底），events 仍按 events 列返', () => {
    const { svc, events } = setup();
    events.rows = [
      {
        sessionId: SID_A,
        seq: 1,
        type: 'message.created',
        runId: null,
        at: ISO('2026-01-01T00:00:00.000Z'),
        payloadText: '',
        payload: { content: 'a' },
      },
    ];
    const r = svc.loadSessionWithMeta(SID_A);
    expect(r.meta).toBeNull();
    expect(r.events).toHaveLength(1);
  });
});
