/**
 * §C.2 + v1.83 — Session reducer 单测
 *   v1.83 §B 后续 PR：reducer 改为"按 run 聚合"模型。
 *   测试覆盖：
 *     - run.started → 新建 RunRecord + busy=true
 *     - text.delta / reasoning.delta → 累加进同 RunRecord
 *     - message.completed → 替换最终 text
 *     - tool.call.started / completed / progress → 装进 RunRecord.toolCalls
 *     - run.completed → busy=false + 标完成
 *     - error → 标 failed
 *     - budget.update → 节流 + dashboard 更新
 *     - reset / seed / setActive
 *   reducer 是纯函数，所有 case 测都不依赖 React / IPC / DOM。
 */

import type { AgentEvent, RunId, SessionId } from '@shanhai/contracts';
import { asRunId, asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  initialSessionState,
  orderSessionsForSidebar,
  resultBadgeFromStatus,
  type SessionState,
  selectRunningSessionIds,
  sessionReducer,
} from './session-store.ts';

const SID_A: SessionId = asSessionId('sess_a_00000000000000000000000000000');
const RID_R1: RunId = asRunId('r1');
const RID_R2: RunId = asRunId('r2');

function deltaEv(text: string, runId: RunId = RID_R1): AgentEvent {
  return {
    kind: 'text.delta',
    runId,
    messageId: 'm1' as never,
    text,
  };
}
function reasoningEv(text: string, runId: RunId = RID_R1): AgentEvent {
  return { kind: 'reasoning.delta', runId, text };
}
function messageCompletedEv(content: string, runId: RunId = RID_R1): AgentEvent {
  return {
    kind: 'message.completed',
    runId,
    message: {
      id: 'm1',
      role: 'assistant',
      parts: [{ type: 'text', text: content }],
      tokens: 0 as never,
      createdAt: '2026-10-13T10:00:00.000Z',
      compactionLevel: 'none' as never,
      meta: {} as never,
    } as never,
  };
}
function toolStarted(name: string, args: unknown, runId: RunId = RID_R1): AgentEvent {
  return {
    kind: 'tool.call.started',
    runId,
    toolCallId: name as never,
    name,
    args,
    tier: 'read',
  };
}
function toolCompleted(
  toolCallId: string,
  isError = false,
  text = 'ok',
  runId: RunId = RID_R1,
): AgentEvent {
  return {
    kind: 'tool.call.completed',
    runId,
    toolCallId: toolCallId as never,
    result: { kind: 'inline', text },
    isError,
    durationMs: 5,
  };
}
function toolProgress(toolCallId: string, partial: string): AgentEvent {
  return {
    kind: 'tool.call.progress',
    toolCallId: toolCallId as never,
    event: { type: 'partial_output', text: partial },
  };
}
function runStarted(runId: RunId): AgentEvent {
  return { kind: 'run.started', runId, at: '2026-10-13T10:00:00.000Z' as never };
}
function runCompleted(runId: RunId, status: 'completed' | 'failed' = 'completed'): AgentEvent {
  return {
    kind: 'run.completed',
    runId,
    status,
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      llmCalls: 1,
      toolCalls: 0,
    } as never,
  };
}
function budgetEv(usageRatio: number, cacheHitRatio = 0.5, runId: RunId = RID_R1): AgentEvent {
  return {
    kind: 'budget.update',
    runId,
    report: {
      window: 100000 as never,
      used: Math.floor(usageRatio * 100000) as never,
      usageRatio,
      bySection: {} as never,
      cachePrefixHash: '',
      cacheHitRatio,
      actions: [],
    },
  };
}

function getRecord(s: SessionState, sid: SessionId = SID_A, runId: RunId = RID_R1) {
  const list = s.runsBySession[sid] ?? [];
  const r = list.find((x) => x.runId === runId);
  if (!r) throw new Error(`expected RunRecord for ${runId}`);
  return r;
}

describe('sessionReducer — control actions', () => {
  it('reset 还原到 initial state', () => {
    const s: SessionState = { ...initialSessionState, busy: true, activeSessionId: SID_A };
    const next = sessionReducer(s, { type: 'reset' });
    expect(next.busy).toBe(false);
    expect(next.activeSessionId).toBeNull();
    expect(next.lastAction).toBe('reset');
  });

  it('seed 覆盖 messagesBySession', () => {
    const next = sessionReducer(initialSessionState, {
      type: 'seed',
      messagesBySession: { [SID_A]: [{ id: 'x', role: 'user', text: 'hi', timestamp: 't' }] },
    });
    expect(next.messagesBySession[SID_A]?.[0]?.text).toBe('hi');
    expect(next.lastAction).toBe('seed');
  });

  it('setActive 改 activeSessionId', () => {
    const next = sessionReducer(initialSessionState, { type: 'setActive', sessionId: SID_A });
    expect(next.activeSessionId).toBe(SID_A);
    expect(next.lastAction).toBe('setActive');
  });

  it('setActive 接受 null', () => {
    const s = { ...initialSessionState, activeSessionId: SID_A };
    const next = sessionReducer(s, { type: 'setActive', sessionId: null });
    expect(next.activeSessionId).toBeNull();
  });
});

describe('sessionReducer — Run 聚合 (v1.83 §B)', () => {
  it('run.started 新建 RunRecord + busy=true', () => {
    const next = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    expect(next.busy).toBe(true);
    expect(next.runsBySession[SID_A]?.length).toBe(1);
    const r = getRecord(next);
    expect(r.streaming).toBe(true);
    expect(r.status).toBe('running');
    expect(r.text).toBe('');
    expect(r.reasoning).toBe('');
    expect(r.toolCalls.length).toBe(0);
  });

  // §P2-D-fix：run.started 的 ev.at 必须落到 RunRecord.startedAt（历史重放关键）
  it('run.started 用 ev.at 作 startedAt（历史重放）', () => {
    const histAt = '2026-01-01T00:00:00.000Z';
    const next = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'run.started', runId: RID_R1, at: histAt as never },
    });
    expect(getRecord(next).startedAt).toBe(histAt);
  });

  // §P2-D-fix：message.completed 没 run.started 前置时，ev.at 落到 startedAt
  it('message.completed stub 创建 run → 用 ev.at 作 startedAt', () => {
    const histAt = '2026-01-01T00:00:05.000Z';
    const next = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'message.completed',
        runId: RID_R1,
        at: histAt as never,
        message: {
          id: 'm1' as never,
          role: 'assistant',
          parts: [{ type: 'text', text: '回声' }],
          tokens: 0 as never,
          createdAt: histAt as never,
          compactionLevel: 0 as never,
          meta: {},
        },
      },
    });
    expect(next.runsBySession[SID_A]?.length).toBe(1);
    expect(getRecord(next).startedAt).toBe(histAt);
  });

  // 回归：多轮 run（含 steer 插话）里，后续轮次的 message.completed 不能改写
  //   run.startedAt，否则历史重放会把 run 气泡排到插话 user 消息之后，
  //   与运行中的渲染顺序（我 → 烛龙 → 我）不一致。
  it('已有 run.started 时 message.completed 不覆盖 startedAt（steer 重放顺序一致）', () => {
    const startedAt = '2026-01-01T00:00:00.000Z';
    const turn2At = '2026-01-01T00:00:20.000Z';
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'run.started', runId: RID_R1, at: startedAt as never },
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'message.completed',
        runId: RID_R1,
        at: turn2At as never,
        message: {
          id: 'm2' as never,
          role: 'assistant',
          parts: [{ type: 'text', text: '插话后的回答' }],
          tokens: 0 as never,
          createdAt: turn2At as never,
          compactionLevel: 0 as never,
          meta: {},
        },
      },
    });
    expect(getRecord(s).startedAt).toBe(startedAt);
  });

  // §Reasoning-UI：思考内容随 assistant message 的 reasoning part 落库，
  //   历史回放（无 reasoning.delta）必须能从 parts 回填到 run.reasoning。
  it('message.completed 从 reasoning part 回填思考内容（历史回放）', () => {
    const histAt = '2026-01-01T00:00:05.000Z';
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'message.completed',
        runId: RID_R1,
        at: histAt as never,
        message: {
          id: 'm1' as never,
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: '第一轮思考' },
            { type: 'text', text: '回答' },
          ],
          tokens: 0 as never,
          createdAt: histAt as never,
          compactionLevel: 0 as never,
          meta: {},
        },
      },
    });
    expect(getRecord(s).reasoning).toBe('第一轮思考');
    expect(getRecord(s).text).toBe('回答');
  });

  it('实时 reasoning.delta + message.completed 不会重复累加同一段思考', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'run.started', runId: RID_R1, at: '2026-01-01T00:00:00.000Z' as never },
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: reasoningEv('先看文件再回答'),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'message.completed',
        runId: RID_R1,
        message: {
          id: 'm1' as never,
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: '先看文件再回答' },
            { type: 'text', text: '好了' },
          ],
          tokens: 0 as never,
          createdAt: '2026-01-01T00:00:01.000Z' as never,
          compactionLevel: 0 as never,
          meta: {},
        },
      },
    });
    expect(getRecord(s).reasoning).toBe('先看文件再回答');
  });

  // §Reasoning-dedupe（真实 bug 回归）：
  //   实时 reasoning.delta 分多块到达 → 轮次里原本被插 "\n\n" 分隔符，
  //   收尾 message.completed 的 fromParts 是整段原文 → includes 判失配 →
  //   同一段思考在 turns[].reasoning 里被完整写两遍（折叠块显示的正是它）。
  //   修复：比较时归一化去空白。
  it('分块 reasoning.delta + message.completed 不重复累加（跨 chunk 边界）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'run.started', runId: RID_R1, at: '2026-01-01T00:00:00.000Z' as never },
    });
    // 三块 delta 拼成一段连续原文「先看文件再回答」
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: reasoningEv('先看文') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: reasoningEv('件再回') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: reasoningEv('答') });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'message.completed',
        runId: RID_R1,
        message: {
          id: 'm1' as never,
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: '先看文件再回答' },
            { type: 'text', text: '好了' },
          ],
          tokens: 0 as never,
          createdAt: '2026-01-01T00:00:01.000Z' as never,
          compactionLevel: 0 as never,
          meta: {},
        },
      },
    });
    const rec = getRecord(s);
    // 顶层 reasoning：不能重复
    expect(rec.reasoning).toBe('先看文件再回答');
    // 轮次 reasoning：不能重复（这是折叠块实际显示的内容）
    const turnReasoning = rec.turns.map((t) => t.reasoning).join('');
    expect(turnReasoning).toBe('先看文件再回答');
  });

  it('多轮 run 的 reasoning parts 按轮次追加（不互相覆盖）', () => {
    const mk = (text: string, id: string): AgentEvent => ({
      kind: 'message.completed',
      runId: RID_R1,
      message: {
        id: id as never,
        role: 'assistant',
        parts: [{ type: 'reasoning', text }],
        tokens: 0 as never,
        createdAt: '2026-01-01T00:00:00.000Z' as never,
        compactionLevel: 0 as never,
        meta: {},
      },
    });
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: mk('第一轮', 'm1'),
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: mk('第二轮', 'm2') });
    expect(getRecord(s).reasoning).toBe('第一轮\n\n第二轮');
  });

  // §Reasoning-UI：按 LLM 轮次聚合「思考 + 该轮工具」，轮数即对话轮数
  it('reasoning.delta 与 tool.call.started 按轮次归组', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'run.started', runId: RID_R1, at: '2026-01-01T00:00:00.000Z' as never },
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: reasoningEv('先看文件') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: toolStarted('read_file', {}) });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: reasoningEv('再改文件') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: toolStarted('edit_file', {}) });
    expect(getRecord(s).turns).toEqual([
      { index: 1, reasoning: '先看文件', toolCallIds: ['read_file'] },
      { index: 2, reasoning: '再改文件', toolCallIds: ['edit_file'] },
    ]);
  });

  it('历史回放：message.completed + tool.call.started 重建轮次结构', () => {
    const mk = (reasoning: string, id: string): AgentEvent => ({
      kind: 'message.completed',
      runId: RID_R1,
      at: '2026-01-01T00:00:05.000Z' as never,
      message: {
        id: id as never,
        role: 'assistant',
        parts: [{ type: 'reasoning', text: reasoning }],
        tokens: 0 as never,
        createdAt: '2026-01-01T00:00:05.000Z' as never,
        compactionLevel: 0 as never,
        meta: {},
      },
    });
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: mk('第一轮思考', 'm1'),
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: toolStarted('read_file', {}) });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: mk('第二轮思考', 'm2') });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolStarted('edit_file', {}),
    });
    expect(getRecord(s).turns).toEqual([
      { index: 1, reasoning: '第一轮思考', toolCallIds: ['read_file'] },
      { index: 2, reasoning: '第二轮思考', toolCallIds: ['edit_file'] },
    ]);
  });

  // §Reasoning-UI：内联 think 派模型（网关把思维链塞进正文）也必须逐轮入账，
  //   否则 RunRecord.text 每轮被替换 → 只有最后一轮有思考。
  it('内联 think 按轮次入账：每一轮都保留自己的思考', () => {
    const mk = (text: string, id: string): AgentEvent => ({
      kind: 'message.completed',
      runId: RID_R1,
      at: '2026-01-01T00:00:05.000Z' as never,
      message: {
        id: id as never,
        role: 'assistant',
        parts: [{ type: 'text', text }],
        tokens: 0 as never,
        createdAt: '2026-01-01T00:00:05.000Z' as never,
        compactionLevel: 0 as never,
        meta: {},
      },
    });
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: mk('<think>第一轮内联思考</think>\n我先看看文件', 'm1'),
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: toolStarted('read_file', {}) });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: mk('<think>第二轮内联思考</think>\n好了', 'm2'),
    });
    expect(getRecord(s).turns).toEqual([
      { index: 1, reasoning: '第一轮内联思考', toolCallIds: ['read_file'] },
      { index: 2, reasoning: '第二轮内联思考', toolCallIds: [] },
    ]);
  });

  // §P2-D-fix：run.completed 用 ev.at 作 finishedAt
  it('run.completed 用 ev.at 作 finishedAt', () => {
    const startedAt = '2026-01-01T00:00:00.000Z';
    const finishedAt = '2026-01-01T00:00:10.000Z';
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'run.started', runId: RID_R1, at: startedAt as never },
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'run.completed',
        runId: RID_R1,
        status: 'completed',
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          llmCalls: 1,
          toolCalls: 0,
        } as never,
        at: finishedAt as never,
      },
    });
    expect(getRecord(s).finishedAt).toBe(finishedAt);
  });

  // §P2-D-fix：3 轮对话历史回放后，user msg 和 run 按时间正确交错
  //   这就是用户报告的 bug 的回归测试 —— 之前 run 全部用 new Date() 导致排在底部
  it('历史回放 3 轮 user/assistant 后 runsBySession.startedAt 是历史时间（不是 now）', () => {
    const turns = [
      { user: '2026-01-01T00:00:00.000Z', run: '2026-01-01T00:00:01.000Z' },
      { user: '2026-01-01T00:00:10.000Z', run: '2026-01-01T00:00:11.000Z' },
      { user: '2026-01-01T00:00:20.000Z', run: '2026-01-01T00:00:21.000Z' },
    ];
    let s = initialSessionState;
    for (const t of turns) {
      s = sessionReducer(s, {
        type: 'event',
        sessionId: SID_A,
        event: { kind: 'run.started', runId: `r-${t.run}` as never, at: t.run as never },
      });
      s = sessionReducer(s, {
        type: 'event',
        sessionId: SID_A,
        event: {
          kind: 'message.completed',
          runId: `r-${t.run}` as never,
          at: t.run as never,
          message: {
            id: `m-${t.run}` as never,
            role: 'assistant',
            parts: [{ type: 'text', text: `答-${t.run}` }],
            tokens: 0 as never,
            createdAt: t.run as never,
            compactionLevel: 0 as never,
            meta: {},
          },
        },
      });
    }
    const runs = s.runsBySession[SID_A] ?? [];
    expect(runs).toHaveLength(3);
    expect(runs[0]?.startedAt).toBe(turns[0]?.run);
    expect(runs[1]?.startedAt).toBe(turns[1]?.run);
    expect(runs[2]?.startedAt).toBe(turns[2]?.run);
  });

  it('text.delta 按 runId 累加到同 RunRecord.text（不再按 messageId 切多条）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('hello ') });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('world') });
    // 同一个 runId → 同一 RunRecord → text 拼接
    expect(s.runsBySession[SID_A]?.length).toBe(1);
    expect(getRecord(s).text).toBe('hello world');
  });

  it('不同 runId → 独立 RunRecord', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('A', RID_R1) });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R2),
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('B', RID_R2) });
    expect(s.runsBySession[SID_A]?.length).toBe(2);
    expect(getRecord(s, SID_A, RID_R1).text).toBe('A');
    expect(getRecord(s, SID_A, RID_R2).text).toBe('B');
  });

  it('reasoning.delta 累加进 RunRecord.reasoning', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: reasoningEv('thinking... ', RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: reasoningEv('still...', RID_R1),
    });
    expect(getRecord(s).reasoning).toBe('thinking... still...');
  });

  it('message.completed 替换 RunRecord.text', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, { type: 'event', sessionId: SID_A, event: deltaEv('partial ') });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: messageCompletedEv('final answer', RID_R1),
    });
    expect(getRecord(s).text).toBe('final answer');
  });
});

describe('sessionReducer — tool.lifecycle (v1.83 §B)', () => {
  it('tool.call.started 装进 RunRecord.toolCalls', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolStarted('read_file', { path: 'package.json' }),
    });
    const r = getRecord(s);
    expect(r.toolCalls.length).toBe(1);
    const t = r.toolCalls[0];
    if (!t) throw new Error('expected toolCalls[0]');
    expect(t.status).toBe('running');
    expect(t.isError).toBe(false);
    expect(t.argsSummary).toContain('package.json');
  });

  it('tool.call.completed 无 started 也创建 tool', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolCompleted('read_file'),
    });
    expect(getRecord(s).toolCalls.length).toBe(1);
    expect(getRecord(s).toolCalls[0]?.status).toBe('succeeded');
  });

  it('isError=true → status=failed', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolCompleted('shell', true),
    });
    expect(getRecord(s).toolCalls[0]?.status).toBe('failed');
  });

  it('started → completed（不重复 append）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolStarted('read_file', {}),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolCompleted('read_file', true, 'err'),
    });
    expect(getRecord(s).toolCalls.length).toBe(1);
    expect(getRecord(s).toolCalls[0]?.status).toBe('failed');
  });

  it('tool.call.progress 写入 resultPreview', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolStarted('shell', {}),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: toolProgress('shell', 'first chunk'),
    });
    expect(getRecord(s).toolCalls[0]?.resultPreview).toBe('first chunk');
    expect(getRecord(s).toolCalls[0]?.status).toBe('running');
  });
});

describe('sessionReducer — run.lifecycle 收尾', () => {
  it('run.completed → busy=false + status=completed', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runCompleted(RID_R1, 'completed'),
    });
    expect(s.busy).toBe(false);
    expect(getRecord(s).status).toBe('completed');
    expect(getRecord(s).streaming).toBe(false);
    expect(getRecord(s).finishedAt).toBeTruthy();
  });

  it('run.completed "aborted" 不在 RunStatus 内 → 退化为 completed（含-aborted 兜底）', () => {
    // §0.1 hard rule 10：status 字符串不在 RunStatus 时 cast 兜底；不抛
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'run.completed',
        runId: RID_R1,
        // biome-ignore lint/suspicious/noExplicitAny: 测试非法 status 字符串兜底
        status: 'aborted' as any,
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          llmCalls: 1,
          toolCalls: 0,
        } as never,
      },
    });
    // 值会通过 cast 落到 record（运行时分发不阻塞）
    expect(s.busy).toBe(false);
  });

  it('run.completed 无前置 run.started → orphan 不创建 record', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runCompleted(RID_R1),
    });
    expect(s.busy).toBe(false);
    expect(s.runsBySession[SID_A]?.length ?? 0).toBe(0);
  });
});

describe('sessionReducer — §Dashboard-cost-fix: run.completed 累加 ev.usage 进 dashboard', () => {
  function runCompletedWithUsage(
    usage: {
      promptTokens: number;
      completionTokens: number;
      cachedTokens: number;
      costUsd: number;
    },
    runId: RunId = RID_R1,
  ): AgentEvent {
    return {
      kind: 'run.completed',
      runId,
      status: 'completed',
      usage: {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cachedTokens: usage.cachedTokens,
        totalTokens: usage.promptTokens + usage.completionTokens,
        costUsd: usage.costUsd,
        llmCalls: 1,
        toolCalls: 0,
        durationMs: 0,
        byRole: {} as never,
      },
    };
  }

  it('单次 run.completed → dashboard.{promptCost,completionCost,cachedCost,totalCost} 累加', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runCompletedWithUsage({
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 30,
        costUsd: 0.0023,
      }),
    });
    expect(s.dashboard.promptCost).toBe(100);
    expect(s.dashboard.completionCost).toBe(50);
    expect(s.dashboard.cachedCost).toBe(30);
    expect(s.dashboard.totalCost).toBeCloseTo(0.0023, 8);
  });

  it('多次 run.completed → 跨 run 累加（不覆盖）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runCompletedWithUsage({
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 30,
        costUsd: 0.001,
      }),
    });
    // 第二个 run
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R2),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runCompletedWithUsage(
        { promptTokens: 200, completionTokens: 80, cachedTokens: 60, costUsd: 0.005 },
        RID_R2,
      ),
    });
    expect(s.dashboard.promptCost).toBe(300);
    expect(s.dashboard.completionCost).toBe(130);
    expect(s.dashboard.cachedCost).toBe(90);
    expect(s.dashboard.totalCost).toBeCloseTo(0.006, 8);
  });

  it('run.completed orphan（无 record）→ 仍然累加 dashboard（成本真实发生了）', () => {
    // 子 agent / 启动顺序非严格 start → end 时可能没 record，但仍消耗了 token
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runCompletedWithUsage({
        promptTokens: 100,
        completionTokens: 50,
        cachedTokens: 30,
        costUsd: 0.0023,
      }),
    });
    expect(s.dashboard.promptCost).toBe(100);
    expect(s.dashboard.totalCost).toBeCloseTo(0.0023, 8);
    expect(s.runsBySession[SID_A]?.length ?? 0).toBe(0);
  });

  it('initial state 的 dashboard 字段都是 0', () => {
    expect(initialSessionState.dashboard.promptCost).toBe(0);
    expect(initialSessionState.dashboard.completionCost).toBe(0);
    expect(initialSessionState.dashboard.cachedCost).toBe(0);
    expect(initialSessionState.dashboard.totalCost).toBe(0);
  });
});

describe('sessionReducer — error event', () => {
  it('error → failed + errorMessage 落地', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'error',
        runId: RID_R1,
        code: 'E_INTERNAL',
        message: 'no stack',
        userMessage: '烛龙内部错误',
        retryable: false,
      },
    });
    expect(getRecord(s).status).toBe('failed');
    expect(getRecord(s).errorMessage).toBe('烛龙内部错误');
  });
});

describe('sessionReducer — budget.update 节流', () => {
  it('首次 budget.update → 更新 dashboard', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: budgetEv(0.5, 0.7),
    });
    expect(s.dashboard.contextUsageRatio).toBe(0.5);
    expect(s.dashboard.cachedRatio).toBe(0.7);
    expect(s.lastAction).toBe('event:budget.update');
  });

  it('1s 内重复 → throttled 标记', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: budgetEv(0.5),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: budgetEv(0.7),
    });
    expect(s.lastAction).toBe('event:budget.update(throttled)');
  });
});

describe('sessionReducer — 未识别 event kind 静默', () => {
  it('loop.guard → 不报错', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'loop.guard',
        runId: RID_R1,
        loopGuardKind: 'no_progress',
        action: 'nudge',
        message: 'loop',
      },
    });
    expect(s.lastAction).toBe('event:loop.guard');
  });
});

// §human-input：ask_user 工具挂起 → question.asked 事件写 pendingQuestion；
//   pendingQuestion/clear 清空。
describe('sessionReducer — §human-input question.asked + clear', () => {
  it('question.asked 写入 pendingQuestion + busy=false', () => {
    // §Bug2 §multi-session：先 setActive 让 reducer 把挂起落到 projected 字段
    const active = sessionReducer(
      { ...initialSessionState, busy: true },
      { type: 'setActive', sessionId: SID_A },
    );
    const s = sessionReducer(active, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'question.asked',
        runId: RID_R1,
        requestId: 'req-1',
        questions: [
          {
            question: 'Which logger?',
            header: 'Logger',
            options: [
              { label: 'pino', description: 'fast' },
              { label: 'winston', description: 'flexible' },
            ],
            multiSelect: false,
          },
        ],
      },
    });
    expect(s.busy).toBe(false);
    expect(s.pendingQuestion?.requestId).toBe('req-1');
    expect(s.pendingQuestion?.runId).toBe(RID_R1);
    expect(s.pendingQuestion?.sessionId).toBe(SID_A);
    // §Bug2：全量缓存也写到了
    expect(s.pendingQuestionsBySession[SID_A]?.requestId).toBe('req-1');
    expect(s.pendingQuestion?.questions).toHaveLength(1);
    expect(s.lastAction).toBe('event:question.asked(req-1)');
  });

  it('pendingQuestion/clear 清空挂起', () => {
    // §Bug2 §multi-session：先 setActive 让 reducer 投影字段被问到时能落 projected
    const active = sessionReducer(initialSessionState, { type: 'setActive', sessionId: SID_A });
    const withPending = sessionReducer(active, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'question.asked',
        runId: RID_R1,
        requestId: 'req-1',
        questions: [],
      },
    });
    expect(withPending.pendingQuestion).not.toBeNull();
    const cleared = sessionReducer(withPending, { type: 'pendingQuestion/clear' });
    expect(cleared.pendingQuestion).toBeNull();
    expect(cleared.lastAction).toBe('pendingQuestion/clear');
  });

  it('pendingQuestion 已是 null 时 clear 走 noop', () => {
    // §Bug2：清时按 activeSessionId 定位 —— 无 active + 无缓存 → no-session 标记
    const s = sessionReducer(initialSessionState, { type: 'pendingQuestion/clear' });
    expect(s.pendingQuestion).toBeNull();
    expect(s.lastAction).toBe('pendingQuestion/clear(no-session)');
  });
});

// §human-input §cross-restart-recovery（实时下发补齐）：kernel orchestrator.resumeHuman
//   提交 ask_user 答案后 emit 'user.choice.recorded'，reducer 把 role='user_choice'
//   的 StoreMessage 推入对应 session 的 messagesBySession —— ChatMessage 渲染
//   UserChoiceBubble（与 history.load 拉到 user_choice 走同一路径）。
describe('sessionReducer — §human-input user.choice.recorded（实时下发）', () => {
  // §human-input §cross-restart-recovery（实时下发补齐）：构造 user_choice Message。
  //   Message.role 是 contracts.Role 联合（user/assistant/system/tool），不含 'user_choice'。
  //   这里通过 `as never` cast 把 id / role / meta.userChoice 都放进去 —— 与生产
  //   SessionHistoryService.appendUserChoice + kernel buildUserChoiceMessage 走同一份
  //   duck-type 字符串流转。
  function ucMsg(
    id: string,
    text: string,
    runId: RunId,
    opts: {
      questions?: Array<{
        question: string;
        header: string;
        multiSelect: boolean;
        options: Array<{ label: string; description: string }>;
      }>;
      selectedLabels?: string[];
    } = {},
  ) {
    const ucMeta = {
      questions: opts.questions ?? [],
      answers: [
        {
          questionIndex: 0,
          header: opts.questions?.[0]?.header ?? '',
          question: opts.questions?.[0]?.question ?? '',
          selectedLabels: opts.selectedLabels ?? [],
        },
      ],
      runId,
    };
    return {
      id: id as never,
      role: 'user_choice' as never,
      parts: [{ type: 'text' as const, text }],
      tokens: 0,
      createdAt: '2026-10-13T10:00:00.000Z',
      compactionLevel: 0 as never,
      meta: { userChoice: ucMeta } as never,
    };
  }

  it('user.choice.recorded → push user_choice StoreMessage 到 messagesBySession', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'user.choice.recorded',
        sessionId: SID_A,
        runId: RID_R1,
        at: '2026-10-13T10:00:00.000Z' as never,
        message: ucMsg('m-uc-1', 'pino', RID_R1, {
          questions: [
            {
              question: 'Which logger?',
              header: 'Logger',
              multiSelect: false,
              options: [
                { label: 'pino', description: 'fast' },
                { label: 'winston', description: 'flexible' },
              ],
            },
          ],
          selectedLabels: ['pino'],
        }),
      },
    });
    expect(s.messagesBySession[SID_A]).toHaveLength(1);
    const msg = s.messagesBySession[SID_A]?.[0];
    expect(msg?.role).toBe('user_choice');
    expect(msg?.text).toBe('pino');
    expect(msg?.meta?.userChoice?.questions[0]?.header).toBe('Logger');
    expect(msg?.meta?.userChoice?.answers[0]?.selectedLabels).toEqual(['pino']);
    expect(s.lastAction).toBe(`event:user.choice.recorded(${RID_R1})`);
  });

  it('user.choice.recorded 多 session：每个 session 各自维护 messagesBySession', () => {
    const SID_B = asSessionId('sess_b_00000000000000000000000000000');
    const afterA = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'user.choice.recorded',
        sessionId: SID_A,
        runId: RID_R1,
        at: '2026-10-13T10:00:00.000Z' as never,
        message: ucMsg('m-uc-a', 'pino', RID_R1, { selectedLabels: ['pino'] }),
      },
    });
    const afterB = sessionReducer(afterA, {
      type: 'event',
      sessionId: SID_B,
      event: {
        kind: 'user.choice.recorded',
        sessionId: SID_B,
        runId: RID_R2,
        at: '2026-10-13T11:00:00.000Z' as never,
        message: ucMsg('m-uc-b', 'winston', RID_R2, { selectedLabels: ['winston'] }),
      },
    });
    expect(afterB.messagesBySession[SID_A]).toHaveLength(1);
    expect(afterB.messagesBySession[SID_A]?.[0]?.text).toBe('pino');
    expect(afterB.messagesBySession[SID_B]).toHaveLength(1);
    expect(afterB.messagesBySession[SID_B]?.[0]?.text).toBe('winston');
  });

  it('user.choice.recorded 重复 dispatch（同一 messageId）→ reducer 幂等，只保留 1 张卡', () => {
    // §dedupe-fix：本事件可能不带 seq（多路订阅 / 重载后旧 route 会重复 forward），
    //   而且外层列表 key 带索引（`m-${id}-${i}`），不能指望 React key 去重。
    //   所以 reducer 自己按 message id 做幂等：第二次 dispatch → no-op + dup 标记。
    const ev: AgentEvent = {
      kind: 'user.choice.recorded',
      sessionId: SID_A,
      runId: RID_R1,
      at: '2026-10-13T10:00:00.000Z' as never,
      message: ucMsg('m-uc-1', 'pino', RID_R1, { selectedLabels: ['pino'] }),
    };
    const once = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: ev,
    });
    const twice = sessionReducer(once, { type: 'event', sessionId: SID_A, event: ev });
    expect(twice.messagesBySession[SID_A]).toHaveLength(1);
    expect(twice.messagesBySession[SID_A]?.[0]?.id).toBe('user_choice-m-uc-1');
    expect(twice.lastAction).toBe(`event:user.choice.recorded(dup:${RID_R1})`);
    // 带 seq 的重复投递仍然先被 seqGuard 拦（两层守卫互不冲突）
    const withSeq = sessionReducer(once, {
      type: 'event',
      sessionId: SID_A,
      event: ev,
      seq: 1,
    });
    expect(withSeq.messagesBySession[SID_A]).toHaveLength(1);
  });

  it('user.choice.recorded 缺 meta.userChoice → 仍 push StoreMessage（fallback 用 parts[0].text）', () => {
    // 防御：未来某版本若 message.meta 缺 userChoice 字段（schema drift），reducer 仍能
    //   渲染（UserChoiceBubble 走 fallback 路径）。
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: {
        kind: 'user.choice.recorded',
        sessionId: SID_A,
        runId: RID_R1,
        at: '2026-10-13T10:00:00.000Z' as never,
        message: {
          id: 'm-uc-2' as never,
          role: 'user_choice' as never,
          parts: [{ type: 'text', text: 'fallback-text' }],
          tokens: 0,
          createdAt: '2026-10-13T10:00:00.000Z',
          compactionLevel: 0 as never,
          meta: {} as never,
        },
      },
    });
    const msg = s.messagesBySession[SID_A]?.[0];
    expect(msg?.role).toBe('user_choice');
    expect(msg?.text).toBe('fallback-text');
    expect(msg?.meta?.userChoice).toBeUndefined();
  });
});

// ─── docs/PLAN-multi-session-parallel P3 — setLastSeq 与 reducer 幂等 ─────
describe('sessionReducer — PLAN P3 setLastSeq', () => {
  it('setLastSeq 写入 lastSeqBySession', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'setLastSeq',
      sessionId: SID_A,
      lastSeq: 42,
    });
    expect(s.lastSeqBySession[SID_A]).toBe(42);
    expect(s.lastAction).toBe('setLastSeq');
  });

  it('setLastSeq 取 max（catch-up 落后于实时时不倒退）', () => {
    const seeded: SessionState = {
      ...initialSessionState,
      lastSeqBySession: { [SID_A]: 100 },
    };
    const s = sessionReducer(seeded, {
      type: 'setLastSeq',
      sessionId: SID_A,
      lastSeq: 50,
    });
    // 旧 lastSeq=100 > 新 50 → 不更新
    expect(s.lastSeqBySession[SID_A]).toBe(100);
    expect(s.lastAction).toBe('setLastSeq(stale)');
  });

  it('setLastSeq 接受更大值并前进', () => {
    const seeded: SessionState = {
      ...initialSessionState,
      lastSeqBySession: { [SID_A]: 100 },
    };
    const s = sessionReducer(seeded, {
      type: 'setLastSeq',
      sessionId: SID_A,
      lastSeq: 150,
    });
    expect(s.lastSeqBySession[SID_A]).toBe(150);
  });
});

// ─── docs/PLAN-multi-session-parallel P8 — seq 守卫去重 ───────────────────
describe('sessionReducer — PLAN P8 seq 守卫', () => {
  function textDelta(text: string, runId: RunId = RID_R1): AgentEvent {
    return { kind: 'text.delta', runId, messageId: 'm1' as never, text };
  }

  it('seq 缺省 → 不守卫，正常 dispatch', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: textDelta('hi'),
    });
    const r = s.runsBySession[SID_A]?.[0];
    expect(r?.text).toBe('hi');
  });

  it('seq=5（首次）→ 正常 dispatch 并把 lastSeq 推进到 5', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: textDelta('hi'),
      seq: 5,
    });
    expect(s.lastSeqBySession[SID_A]).toBe(5);
  });

  it('seq ≤ lastSeq → 拒绝重复（seqGuard）；原状态不变', () => {
    const seeded: SessionState = {
      ...initialSessionState,
      lastSeqBySession: { [SID_A]: 10 },
      runsBySession: {
        [SID_A]: [
          {
            runId: RID_R1,
            sessionId: SID_A,
            text: 'old',
            reasoning: '',
            turns: [],
            streaming: true,
            status: 'running',
            toolCalls: [],
            startedAt: '2026-01-01T00:00:00.000Z' as never,
          },
        ],
      },
    };
    const s = sessionReducer(seeded, {
      type: 'event',
      sessionId: SID_A,
      event: textDelta('dup'),
      seq: 10,
    });
    expect(s.lastAction).toBe('event:seqGuard(seq=10)');
    expect(s.runsBySession[SID_A]?.[0]?.text).toBe('old');
  });

  it('seq > lastSeq → 正常 dispatch 且 lastSeq 推进', () => {
    const seeded: SessionState = {
      ...initialSessionState,
      lastSeqBySession: { [SID_A]: 10 },
    };
    const s = sessionReducer(seeded, {
      type: 'event',
      sessionId: SID_A,
      event: textDelta('hi'),
      seq: 11,
    });
    expect(s.lastSeqBySession[SID_A]).toBe(11);
  });

  it('seq=0 视为未知（与缺省同语义）', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: textDelta('hi'),
      seq: 0,
    });
    // 不应触发守卫
    expect(s.runsBySession[SID_A]?.[0]?.text).toBe('hi');
  });
});

// ─── docs/PLAN-multi-session-parallel P5 — selectRunningSessionIds ─────────
describe('selectRunningSessionIds — PLAN P5 侧栏并行徽标', () => {
  function runStartedEv(runId: RunId = RID_R1): AgentEvent {
    return { kind: 'run.started', runId, at: '2026-10-18T00:00:00.000Z' as never };
  }
  function runCompletedEv(runId: RunId = RID_R1): AgentEvent {
    return {
      kind: 'run.completed',
      runId,
      status: 'completed',
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
      } as never,
    };
  }

  it('空 store → 返回 []', () => {
    expect(selectRunningSessionIds(initialSessionState)).toEqual([]);
  });

  it('run.started 后 session 进入运行集合', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStartedEv(),
    });
    expect(selectRunningSessionIds(s)).toEqual([SID_A]);
  });

  it('run.completed 后 session 退出运行集合', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStartedEv(),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runCompletedEv(),
    });
    expect(selectRunningSessionIds(s)).toEqual([]);
  });

  it('多 session 并行：每个 session 独立标记', () => {
    const SID_B: SessionId = asSessionId('sess_b_00000000000000000000000000000');
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStartedEv(),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_B,
      event: runStartedEv(RID_R2),
    });
    const running = selectRunningSessionIds(s);
    expect(running.sort()).toEqual([SID_A, SID_B].sort());
    // A 完成 → 仅 B 仍在跑
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: runCompletedEv(),
    });
    expect(selectRunningSessionIds(s)).toEqual([SID_B]);
  });
});

// §Sidebar-order-v2 —— 侧栏排序：单一排序键（用户可见活跃时间 updatedAt 倒序）
describe('orderSessionsForSidebar（§Sidebar-order-v2）', () => {
  const S = (id: string, updatedAt: string) => ({ id, updatedAt });

  it('按 updatedAt 倒序：最近活跃的排最上', () => {
    const sessions = [
      S('a', '2026-01-01T00:00:00.000Z'),
      S('b', '2026-01-09T00:00:00.000Z'),
      S('c', '2026-01-05T00:00:00.000Z'),
    ];
    const out = orderSessionsForSidebar(sessions);
    expect(out.map((s) => s.id)).toEqual(['b', 'c', 'a']);
  });

  it('不因「运行中」而置顶 —— 运行态由徽标表达，位置只由活跃时间决定', () => {
    // 回归：旧规则「运行中置顶」会让会话在 run 结束时从顶部掉回原位。
    // 现在 a 的活跃时间最新 → 它就在最上，与是否在跑无关。
    const sessions = [S('a', '2026-01-09T00:00:00.000Z'), S('b', '2026-01-05T00:00:00.000Z')];
    const out = orderSessionsForSidebar(sessions);
    expect(out.map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('同一毫秒 → 按 id 升序兜底（确定性，不抖动）', () => {
    const same = '2026-01-01T00:00:00.000Z';
    const sessions = [S('c', same), S('a', same), S('b', same)];
    const out = orderSessionsForSidebar(sessions);
    expect(out.map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('updatedAt 缺失 / 非法 → 排在有时间的之后', () => {
    const sessions = [
      S('a', '2026-01-01T00:00:00.000Z'),
      S('b', 'not-a-date'),
      S('c', '2026-01-05T00:00:00.000Z'),
    ];
    const out = orderSessionsForSidebar(sessions);
    expect(out.map((s) => s.id)).toEqual(['c', 'a', 'b']);
  });

  it('不修改入参数组（原数组顺序不变）', () => {
    const sessions = [S('a', '2026-01-01T00:00:00.000Z'), S('b', '2026-01-09T00:00:00.000Z')];
    orderSessionsForSidebar(sessions);
    expect(sessions.map((s) => s.id)).toEqual(['a', 'b']);
  });
});

// §Sidebar-order-v2 —— touchSession：刷新「用户可见活跃时间」
describe('sessionReducer — touchSession（§Sidebar-order-v2）', () => {
  const SID_B: SessionId = asSessionId('sess_b_00000000000000000000000000000');
  const base = (): SessionState => ({
    ...initialSessionState,
    sessions: [
      { id: SID_A, title: '甲', updatedAt: '2026-01-01T00:00:00.000Z' as never },
      { id: SID_B, title: '乙', updatedAt: '2026-01-02T00:00:00.000Z' as never },
    ],
  });

  it('刷新目标会话的 updatedAt，其余不变', () => {
    const next = sessionReducer(base(), {
      type: 'touchSession',
      sessionId: SID_A,
      at: '2026-01-10T00:00:00.000Z' as never,
    });
    expect(next.sessions.find((s) => s.id === SID_A)?.updatedAt).toBe('2026-01-10T00:00:00.000Z');
    expect(next.sessions.find((s) => s.id === SID_B)?.updatedAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('刷新后该会话排到最前（最近活跃在顶部）', () => {
    const next = sessionReducer(base(), {
      type: 'touchSession',
      sessionId: SID_A,
      at: '2026-01-10T00:00:00.000Z' as never,
    });
    const ordered = orderSessionsForSidebar(next.sessions);
    expect(ordered.map((s) => s.id)).toEqual([SID_A, SID_B]);
  });

  it('同值 → 列表内容不变（不制造无意义渲染）', () => {
    const s0 = base();
    const next = sessionReducer(s0, {
      type: 'touchSession',
      sessionId: SID_A,
      at: '2026-01-01T00:00:00.000Z' as never,
    });
    expect(next.sessions).toEqual(s0.sessions);
  });

  it('orphan（会话不在列表）→ no-op，不崩', () => {
    const s0 = base();
    const next = sessionReducer(s0, {
      type: 'touchSession',
      sessionId: asSessionId('__missing__'),
      at: '2026-01-10T00:00:00.000Z' as never,
    });
    expect(next.sessions).toEqual(s0.sessions);
  });
});

// §Sidebar-result-badge — 「结果未读」徽标：标记 / 清除 / 终态映射
describe('§Sidebar-result-badge — 结果未读徽标', () => {
  const SID_B: SessionId = asSessionId('sess_b_00000000000000000000000000000');

  describe('resultBadgeFromStatus', () => {
    it('completed → completed', () => {
      expect(resultBadgeFromStatus('completed')).toBe('completed');
    });
    it('failed / timeout → failed', () => {
      expect(resultBadgeFromStatus('failed')).toBe('failed');
      expect(resultBadgeFromStatus('timeout')).toBe('failed');
    });
    it('interrupted / budget_exceeded → interrupted', () => {
      expect(resultBadgeFromStatus('interrupted')).toBe('interrupted');
      expect(resultBadgeFromStatus('budget_exceeded')).toBe('interrupted');
    });
    it('awaiting_user → attention（等你回答，不能静默）', () => {
      expect(resultBadgeFromStatus('awaiting_user')).toBe('attention');
    });
    it('未知 / undefined → null（不猜）', () => {
      expect(resultBadgeFromStatus(undefined)).toBeNull();
      expect(resultBadgeFromStatus('whatever' as never)).toBeNull();
    });
  });

  describe('sessionResult', () => {
    it('标记非活跃会话 → 写入 unreadResults', () => {
      const s = sessionReducer(initialSessionState, {
        type: 'sessionResult',
        sessionId: SID_A,
        badge: 'completed',
      });
      expect(s.unreadResults[SID_A]).toBe('completed');
    });

    it('标记当前正在查看的会话 → 跳过（用户已经看到结果）', () => {
      let s = sessionReducer(initialSessionState, { type: 'setActive', sessionId: SID_A });
      s = sessionReducer(s, { type: 'sessionResult', sessionId: SID_A, badge: 'completed' });
      expect(s.unreadResults[SID_A]).toBeUndefined();
    });

    it('同值重复标记 → 不制造无意义的新状态', () => {
      let s = sessionReducer(initialSessionState, {
        type: 'sessionResult',
        sessionId: SID_A,
        badge: 'completed',
      });
      const before = s.unreadResults;
      s = sessionReducer(s, { type: 'sessionResult', sessionId: SID_A, badge: 'completed' });
      expect(s.unreadResults).toBe(before);
    });

    it('不同 kind 覆盖旧值（失败覆盖完成）', () => {
      let s = sessionReducer(initialSessionState, {
        type: 'sessionResult',
        sessionId: SID_A,
        badge: 'completed',
      });
      s = sessionReducer(s, { type: 'sessionResult', sessionId: SID_A, badge: 'failed' });
      expect(s.unreadResults[SID_A]).toBe('failed');
    });
  });

  describe('清除时机', () => {
    it('setActive（用户点进会话）→ 清除该会话的徽标', () => {
      let s = sessionReducer(initialSessionState, {
        type: 'sessionResult',
        sessionId: SID_A,
        badge: 'completed',
      });
      s = sessionReducer(s, { type: 'setActive', sessionId: SID_A });
      expect(s.unreadResults[SID_A]).toBeUndefined();
    });

    it('点进别的会话 → 本会话的徽标保留', () => {
      let s = sessionReducer(initialSessionState, {
        type: 'sessionResult',
        sessionId: SID_A,
        badge: 'completed',
      });
      s = sessionReducer(s, { type: 'setActive', sessionId: SID_B });
      expect(s.unreadResults[SID_A]).toBe('completed');
    });

    it('sessionResult/clear → 清除指定会话', () => {
      let s = sessionReducer(initialSessionState, {
        type: 'sessionResult',
        sessionId: SID_A,
        badge: 'completed',
      });
      s = sessionReducer(s, { type: 'sessionResult/clear', sessionId: SID_A });
      expect(s.unreadResults[SID_A]).toBeUndefined();
    });

    it('removeSession → 一并清掉该会话的徽标', () => {
      let s = sessionReducer(initialSessionState, {
        type: 'sessionResult',
        sessionId: SID_A,
        badge: 'completed',
      });
      s = sessionReducer(s, { type: 'removeSession', sessionId: SID_A });
      expect(s.unreadResults[SID_A]).toBeUndefined();
    });
  });
});

// P2-9：todo 清单快照 —— 事件投影 / 多会话隔离 / 删除会话清理
describe('sessionReducer — todo.updated (P2-9)', () => {
  const ITEMS = [
    { id: 't1', content: 'A', status: 'in_progress' as const, priority: 'high' as const },
    { id: 't2', content: 'B', status: 'completed' as const, priority: 'low' as const },
  ];

  function todoEv(sessionId: SessionId, items = ITEMS): AgentEvent {
    return {
      kind: 'todo.updated',
      sessionId,
      items,
      progress: { pending: 0, in_progress: 1, completed: 1, cancelled: 0 },
      at: '2026-10-13T10:00:00.000Z' as never,
    };
  }

  it('按事件 sessionId 写入清单快照', () => {
    const s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: todoEv(SID_A),
    });
    expect(s.todosBySession[SID_A]).toEqual(ITEMS);
    expect(s.lastAction).toBe('event:todo.updated(2)');
  });

  it('多会话互不覆盖', () => {
    const SID_B: SessionId = asSessionId('sess_b_00000000000000000000000000000');
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: todoEv(SID_A),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_B,
      event: todoEv(SID_B, []),
    });
    expect(s.todosBySession[SID_A]).toEqual(ITEMS);
    expect(s.todosBySession[SID_B]).toEqual([]);
  });

  it('removeSession 清掉该会话清单', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: todoEv(SID_A),
    });
    s = sessionReducer(s, { type: 'removeSession', sessionId: SID_A });
    expect(s.todosBySession[SID_A]).toBeUndefined();
  });
});
