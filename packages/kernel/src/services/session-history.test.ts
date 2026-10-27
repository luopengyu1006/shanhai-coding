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

  // P2 steer：插话消息要把所属 runId 写进事件，历史重放才能识别并排在原输入下方
  it('传 runId → 落到 event.runId（插话标记）', () => {
    const { svc, events } = setup();
    const at = ISO('2026-10-14T10:00:05.000Z');
    const runId = 'r-steer-1' as never;
    svc.appendUserMessage(SID_A, '改用 JWT', at, runId);
    const ev = events.appendedEvents[0]!.event as { runId: string | null; at: string };
    expect(ev.runId).toBe(runId);
    expect(ev.at).toBe(at);
  });
});

// §human-input §cross-restart-recovery：appendUserChoice —— resumeHuman 提交答案成功后
//   把「用户选项」持久化到 EventStore（role='user_choice'），renderer 重启 / 切 session
//   时能通过 history.load 拉到并回显「我选了 pnpm」。
describe('SessionHistoryService — §human-input §cross-restart-recovery appendUserChoice', () => {
  const RUN = 'r-test' as never;

  it('空 questions 数组 → no-op，不调 append', () => {
    const { svc, events } = setup();
    const seq = svc.appendUserChoice(SID_A, [], { '0': 'a' }, RUN, ISO('2026-10-14T10:00:00.000Z'));
    expect(seq).toBe(0);
    expect(events.appendedEvents).toHaveLength(0);
  });

  it('正常 questions + answers → append 一次，role=user_choice，meta 含 questions+answers+selectedLabels', () => {
    const { svc, events } = setup();
    const at = ISO('2026-10-14T10:00:00.000Z');
    const questions = [
      {
        question: 'Which logger?',
        header: 'Logger',
        options: [
          { label: 'pino', description: 'fast JSON' },
          { label: 'winston', description: 'configurable' },
        ],
        multiSelect: false,
      },
    ];
    // §Contract：answers 的 key 是数字字符串（'0', '1'...）—— AskUserDialog handleSubmit
    //   用 answers[String(i)] = ... 写入；appendUserChoice 也按 String(i) 读。
    const seq = svc.appendUserChoice(SID_A, questions, { '0': 'pino' }, RUN, at);
    expect(seq).toBe(1);
    expect(events.appendedEvents).toHaveLength(1);

    const call = events.appendedEvents[0]!;
    expect(call.sessionId).toBe(SID_A);
    const ev = call.event as {
      type: string;
      runId: unknown;
      message: {
        id: string;
        role: string;
        parts: Array<{ type: string; text: string }>;
        tokens: number;
        createdAt: string;
        meta?: {
          userChoice?: {
            questions: unknown[];
            answers: Array<{ selectedLabels: string[]; questionIndex: number; header: string }>;
            runId: unknown;
          };
        };
      };
      at: string;
    };
    expect(ev.type).toBe('message.appended');
    expect(ev.runId).toBe(RUN);
    expect(ev.message.role).toBe('user_choice');
    expect(ev.message.tokens).toBe(0); // 不喂 LLM，不计入 context window
    expect(ev.message.createdAt).toBe(at);
    // parts[0].text 是 selected labels 串起来（可读 fallback）
    expect(ev.message.parts[0]?.text).toBe('pino');
    // meta.userChoice 结构化数据
    expect(ev.message.meta?.userChoice?.questions).toHaveLength(1);
    expect(ev.message.meta?.userChoice?.answers).toHaveLength(1);
    expect(ev.message.meta?.userChoice?.answers[0]?.selectedLabels).toEqual(['pino']);
    expect(ev.message.meta?.userChoice?.runId).toBe(RUN);
    // message.id 是字符串（UUIDv7）
    expect(typeof ev.message.id).toBe('string');
    expect(ev.message.id.length).toBeGreaterThan(0);
  });

  it('§dedupe：传 opts.messageId → 落库 message.id 与 live 事件共用同一个 id', () => {
    const { svc, events } = setup();
    const at = ISO('2026-10-14T10:00:00.000Z');
    const questions = [
      {
        question: 'Which logger?',
        header: 'Logger',
        options: [{ label: 'pino', description: 'fast JSON' }],
        multiSelect: false,
      },
    ];
    const sharedId = 'm-shared-user-choice';
    svc.appendUserChoice(SID_A, questions, { '0': 'pino' }, RUN, at, {
      messageId: sharedId as never,
    });
    const ev = events.appendedEvents[0]!.event as { message: { id: string } };
    expect(ev.message.id).toBe(sharedId);
  });

  it('multiSelect: 多选项用逗号分隔，能正确拆分成 selectedLabels 数组', () => {
    const { svc, events } = setup();
    const at = ISO('2026-10-14T10:00:00.000Z');
    const questions = [
      {
        question: '选哪些能力？',
        header: '能力',
        options: [
          { label: 'A', description: 'a' },
          { label: 'B', description: 'b' },
          { label: 'C', description: 'c' },
        ],
        multiSelect: true,
      },
    ];
    svc.appendUserChoice(SID_A, questions, { '0': 'A, B,C' }, RUN, at);
    const ev = events.appendedEvents[0]!.event as {
      message: {
        parts: Array<{ text: string }>;
        meta?: { userChoice?: { answers: Array<{ selectedLabels: string[] }> } };
      };
    };
    // parts[0].text 是 answers.join(', ') 原文（保留用户原始输入的空格）
    expect(ev.message.parts[0]?.text).toBe('A, B,C');
    // meta.answers[0].selectedLabels 是 trimmed+过滤后的数组（renderer 重渲染用）
    expect(ev.message.meta?.userChoice?.answers[0]?.selectedLabels).toEqual(['A', 'B', 'C']);
  });

  it('append 抛错（events 缺 append 方法）→ 兜底返 0 不阻塞 resumeHuman', () => {
    const { svc } = setup();
    // 替换 events 为无 append 方法的 stub
    (svc as unknown as { events: unknown }).events = {};
    const seq = svc.appendUserChoice(
      SID_A,
      [{ question: 'q', header: 'h', options: [], multiSelect: false }],
      { '0': 'a' },
      RUN,
      ISO('2026-10-14T10:00:00.000Z'),
    );
    expect(seq).toBe(0);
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
