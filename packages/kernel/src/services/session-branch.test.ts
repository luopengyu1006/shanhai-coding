// ============================================================================
// services/session-branch.test.ts — §branch 会话分支单测
//
//   覆盖三条主线：
//     ① 切点定位：只允许对**已结束**的 run 分支；切点 = 该 run 的最后一条事件
//     ② 事件 → LLM 上下文重建：user / assistant / tool 三类消息 + tool 配对
//     ③ 端到端 branch()：建新会话（parent 指向源）→ 复制事件前缀 → 落 transcript
//        → 复制会话级状态
//
//   鸭子类型依赖：测试内 stub sessions / events / transcript，避免 spawn better-sqlite3
//   （与 session-history.test.ts 同型）。
// ============================================================================

import {
  asSessionId,
  type IsoTimestamp,
  type LlmMessage,
  type SessionId,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  findBranchCutSeq,
  rebuildTranscriptFromEvents,
  rewriteSessionId,
  type SessionBranchEventLike,
  SessionBranchService,
} from './session-branch.ts';

const SID_SRC = asSessionId('s_src_0000000000000000000000000000');
const SID_NEW = asSessionId('s_new_0000000000000000000000000000');
const ISO = (s: string): IsoTimestamp => s as IsoTimestamp;

// ───── stubs ──────────────────────────────────────────────────────────────────

class StubSessions {
  rows = new Map<SessionId, Record<string, unknown>>();
  created: Array<Record<string, unknown>> = [];
  copied: Array<{ source: SessionId; target: SessionId }> = [];

  constructor() {
    this.rows.set(SID_SRC, {
      id: SID_SRC,
      title: '源会话',
      workspaceRoot: 'D:/work',
      projectKey: 'proj-1',
      profileId: 'dev',
      activeSkill: 'skill-a',
      activeModelId: 'model-x',
      budget: { inputTokens: 0 },
    });
  }

  getById(id: SessionId): unknown {
    return this.rows.get(id) ?? null;
  }

  create(input: Record<string, unknown>): unknown {
    this.created.push(input);
    const row = { ...input, status: 'idle' };
    this.rows.set(input['id'] as SessionId, row);
    return row;
  }

  copySessionScopedData(source: SessionId, target: SessionId): void {
    this.copied.push({ source, target });
  }
}

class StubEvents {
  rows: Array<SessionBranchEventLike & { sessionId: SessionId }> = [];
  appended: Array<{ sessionId: SessionId; event: unknown }> = [];

  readEventsForSession(sessionId: SessionId): SessionBranchEventLike[] {
    return this.rows
      .filter((r) => r.sessionId === sessionId)
      .map(({ seq, type, payload, runId, at }) => ({ seq, type, payload, runId, at }));
  }

  append(sessionId: SessionId, event: unknown): number {
    this.appended.push({ sessionId, event });
    return this.appended.length;
  }
}

class StubTranscript {
  saved = new Map<SessionId, LlmMessage[]>();

  save(sessionId: SessionId, messages: readonly LlmMessage[]): { ok: boolean } {
    this.saved.set(sessionId, [...messages]);
    return { ok: true };
  }
}

function setup(): {
  svc: SessionBranchService;
  sessions: StubSessions;
  events: StubEvents;
  transcript: StubTranscript;
} {
  const sessions = new StubSessions();
  const events = new StubEvents();
  const transcript = new StubTranscript();
  const svc = new SessionBranchService({
    sessions: sessions as never,
    events: events as never,
    transcript: transcript as never,
  });
  return { svc, sessions, events, transcript };
}

/** 造一条 message.appended 事件。 */
function msgEvent(
  seq: number,
  runId: string | null,
  role: string,
  parts: Array<Record<string, unknown>>,
): SessionBranchEventLike & { sessionId: SessionId } {
  return {
    sessionId: SID_SRC,
    seq,
    type: 'message.appended',
    runId,
    at: ISO(`2026-01-01T00:00:0${seq}.000Z`),
    payload: { message: { role, parts } },
  };
}

// ───── ① 切点定位 ─────────────────────────────────────────────────────────────

describe('findBranchCutSeq — §branch 切点', () => {
  it('取该 run 的最后一条事件 seq', () => {
    const events: SessionBranchEventLike[] = [
      { seq: 1, type: 'run.started', payload: null, runId: 'r1', at: ISO('x') },
      { seq: 2, type: 'message.appended', payload: null, runId: 'r1', at: ISO('x') },
      { seq: 3, type: 'run.completed', payload: null, runId: 'r1', at: ISO('x') },
      { seq: 4, type: 'run.started', payload: null, runId: 'r2', at: ISO('x') },
    ];
    expect(findBranchCutSeq(events, 'r1')).toBe(3);
  });

  it('run 未结束 → 返 0（不允许在工具链中途切）', () => {
    const events: SessionBranchEventLike[] = [
      { seq: 1, type: 'run.started', payload: null, runId: 'r1', at: ISO('x') },
      { seq: 2, type: 'message.appended', payload: null, runId: 'r1', at: ISO('x') },
    ];
    expect(findBranchCutSeq(events, 'r1')).toBe(0);
  });

  it('run 不存在 → 返 0', () => {
    expect(findBranchCutSeq([], 'r-nope')).toBe(0);
  });
});

// ───── ② 事件 → LLM 上下文重建 ────────────────────────────────────────────────

describe('rebuildTranscriptFromEvents — §branch 上下文重建', () => {
  it('user / assistant 文本按事件顺序还原', () => {
    const events: SessionBranchEventLike[] = [
      msgEvent(1, null, 'user', [{ type: 'text', text: '你好' }]),
      msgEvent(2, 'r1', 'assistant', [{ type: 'text', text: '在。' }]),
    ];
    const out = rebuildTranscriptFromEvents(events);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ role: 'user', content: '你好' });
    expect(out[1]).toMatchObject({ role: 'assistant', content: '在。' });
  });

  it('user_choice 不进 LLM 上下文（纯 UI 回显）', () => {
    const events: SessionBranchEventLike[] = [
      msgEvent(1, null, 'user_choice', [{ type: 'text', text: '我选了 pnpm' }]),
    ];
    expect(rebuildTranscriptFromEvents(events)).toHaveLength(0);
  });

  it('tool 结果与 assistant.toolCalls 配对（按位置，不按 id）', () => {
    // assistant 声明 1 个 tool_use（模型给的 llm id = 'call_abc'）
    // 事件里的 toolCallId 是 kernel 自建的 'k-1' —— 两者不同，必须按位置配对
    const events: SessionBranchEventLike[] = [
      msgEvent(1, 'r1', 'assistant', [
        { type: 'text', text: '' },
        { type: 'tool_use', id: 'call_abc', name: 'read_file', input: { path: 'a.ts' } },
      ]),
      {
        seq: 2,
        type: 'tool.call.requested',
        payload: { toolCallId: 'k-1', name: 'read_file' },
        runId: 'r1',
        at: ISO('x'),
      },
      {
        seq: 3,
        type: 'tool.call.completed',
        payload: { toolCallId: 'k-1', result: { kind: 'inline', text: 'file body' } },
        runId: 'r1',
        at: ISO('x'),
      },
    ];
    const out = rebuildTranscriptFromEvents(events);
    expect(out).toHaveLength(2);
    expect(out[0]?.toolCalls?.[0]).toMatchObject({ id: 'call_abc', name: 'read_file' });
    expect(out[1]).toMatchObject({
      role: 'tool',
      content: 'file body',
      toolCallId: 'call_abc',
      name: 'read_file',
    });
  });

  it('externalized 工具结果带上 artifact 读全文指引', () => {
    const events: SessionBranchEventLike[] = [
      msgEvent(1, 'r1', 'assistant', [{ type: 'tool_use', id: 'call_1', name: 'grep', input: {} }]),
      {
        seq: 2,
        type: 'tool.call.requested',
        payload: { toolCallId: 'k-1', name: 'grep' },
        runId: 'r1',
        at: ISO('x'),
      },
      {
        seq: 3,
        type: 'tool.call.completed',
        payload: {
          toolCallId: 'k-1',
          result: { kind: 'externalized', artifactId: 'art-1', summary: '大文件', preview: 'pre' },
        },
        runId: 'r1',
        at: ISO('x'),
      },
    ];
    const out = rebuildTranscriptFromEvents(events);
    const toolMsg = out.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('artifact art-1');
    expect(toolMsg?.content).toContain('artifact_read');
  });

  it('用户图片 part 透传为多模态 part', () => {
    const events: SessionBranchEventLike[] = [
      msgEvent(1, null, 'user', [
        { type: 'text', text: '看图' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ]),
    ];
    const out = rebuildTranscriptFromEvents(events);
    expect(out[0]?.parts).toEqual([
      { type: 'text', text: '看图' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ]);
  });
});

// ───── payload sessionId 改写 ─────────────────────────────────────────────────

describe('rewriteSessionId — §branch', () => {
  it('payload 带源 sessionId 时改写成新会话', () => {
    const out = rewriteSessionId({ type: 'run.started', sessionId: SID_SRC }, SID_SRC, SID_NEW);
    expect(out).toMatchObject({ sessionId: SID_NEW });
  });

  it('payload 不带 sessionId 时原样返回', () => {
    const payload = { type: 'message.appended' };
    expect(rewriteSessionId(payload, SID_SRC, SID_NEW)).toBe(payload);
  });
});

// ───── ③ 端到端 branch() ──────────────────────────────────────────────────────

describe('SessionBranchService.branch — §branch 端到端', () => {
  it('建新会话（parent 指向源）+ 复制事件前缀 + 落 transcript + 复制会话级状态', () => {
    const { svc, sessions, events, transcript } = setup();
    events.rows = [
      msgEvent(1, null, 'user', [{ type: 'text', text: '第一个问题' }]),
      msgEvent(2, 'r1', 'assistant', [{ type: 'text', text: '第一个结论' }]),
      {
        sessionId: SID_SRC,
        seq: 3,
        type: 'run.completed',
        payload: null,
        runId: 'r1',
        at: ISO('x'),
      },
      msgEvent(4, null, 'user', [{ type: 'text', text: '第二个问题（不应被复制）' }]),
    ];

    const outcome = svc.branch({
      sourceSessionId: SID_SRC,
      runId: 'r1',
      newSessionId: SID_NEW,
    });

    expect(outcome.sessionId).toBe(SID_NEW);
    expect(outcome.parentSessionId).toBe(SID_SRC);
    expect(outcome.title).toBe('源会话 · 分支');
    // 只复制到切点（含结论本身），切点之后的事件不复制
    expect(outcome.copiedEvents).toBe(3);
    expect(events.appended).toHaveLength(3);
    for (const a of events.appended) expect(a.sessionId).toBe(SID_NEW);

    // 新会话继承模型 / 目录 / profile
    const created = sessions.created[0] as Record<string, unknown>;
    expect(created['parentSessionId']).toBe(SID_SRC);
    expect(created['workspaceRoot']).toBe('D:/work');
    expect(created['activeModelId']).toBe('model-x');
    expect(created['activeSkill']).toBe('skill-a');

    // LLM 上下文重建到切点
    const saved = transcript.saved.get(SID_NEW);
    expect(saved).toBeDefined();
    expect(saved?.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(saved?.[0]?.content).toBe('第一个问题');
    expect(saved?.[1]?.content).toBe('第一个结论');

    // 会话级状态（todo / 文件账本）也复制
    expect(sessions.copied).toEqual([{ source: SID_SRC, target: SID_NEW }]);
  });

  it('源会话不存在 → 抛错（显式失败）', () => {
    const { svc } = setup();
    expect(() =>
      svc.branch({
        sourceSessionId: asSessionId('s_missing_000000000000000000000000'),
        runId: 'r1',
      }),
    ).toThrow(/source session not found/);
  });

  it('run 未结束 → 抛错（不产出半截会话）', () => {
    const { svc, events } = setup();
    events.rows = [msgEvent(1, 'r1', 'assistant', [{ type: 'text', text: '还在跑' }])];
    expect(() => svc.branch({ sourceSessionId: SID_SRC, runId: 'r1' })).toThrow(
      /not found or not finished/,
    );
  });
});
