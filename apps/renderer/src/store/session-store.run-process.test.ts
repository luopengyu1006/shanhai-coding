/**
 * §Run-process — 「运行过程」懒加载的 reducer 回归测试。
 *
 *   背景（为什么需要这一组测试）：
 *     打开历史会话时报 React「Maximum update depth exceeded」，栈顶是
 *     useSyncExternalStore 的 updateStoreInstance / forceStoreRerender。
 *     成因链条：
 *       折叠块展开 → 懒加载 effect 触发 → dispatch('runProcess/loading')
 *         → reducer 返回**新 state** → dispatch 层的 `next === state` 守卫失效
 *           → 通知所有订阅者 → 重渲染 → 回调引用变化 → effect 再跑 → 无限循环。
 *
 *     关键不变量（本次修复的核心）：
 *       **「不产生状态变化」的 action 必须原样返回同一个 state 引用。**
 *       否则 dispatch 会通知订阅者，渲染期 effect 就可能自激。
 *
 *   覆盖：
 *     - runProcess/loading 幂等（已在加载中 → 原样返回）
 *     - runProcess/loading orphan（run 不存在 → 原样返回）
 *     - runProcess/markUnloaded 的判据（按 reasoning 而非 turns）
 *     - 端到端：重复 dispatch 不触发订阅通知
 */

import type { AgentEvent, RunId, SessionId } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  assembleRunProcessDetail,
  createSessionStore,
  initialSessionState,
  type SessionState,
  sessionReducer,
} from './session-store.ts';

const SID_A: SessionId = asSessionId('sess_a_00000000000000000000000000000');
const RID_R1: RunId = asRunId('r1');
const RID_R2: RunId = asRunId('r2');

function runStarted(runId: RunId): AgentEvent {
  return { kind: 'run.started', runId, at: '2026-10-13T10:00:00.000Z' as never };
}

/** 一条 assistant 的 message.completed（带 reasoning part = 思维链）。 */
function msgCompleted(runId: RunId, parts: Array<{ type: string; text: string }>): AgentEvent {
  return {
    kind: 'message.completed',
    runId,
    message: {
      id: 'm1' as never,
      role: 'assistant',
      parts: parts as never,
      tokens: 0 as never,
      createdAt: '2026-10-13T10:00:00.000Z' as never,
      compactionLevel: 'none' as never,
      meta: {} as never,
    },
    at: '2026-10-13T10:00:00.000Z' as never,
  };
}

/** 工具请求（开始一轮工具调用）。 */
function toolStarted(runId: RunId, toolCallId: string, name: string): AgentEvent {
  return {
    kind: 'tool.call.started',
    runId,
    toolCallId: asToolCallId(toolCallId),
    name,
    args: {},
    tier: 'normal',
  };
}

/** 工具结果回填。 */
function toolCompleted(
  runId: RunId,
  toolCallId: string,
  text: string,
  isError: boolean,
): AgentEvent {
  return {
    kind: 'tool.call.completed',
    runId,
    toolCallId: asToolCallId(toolCallId),
    result: { kind: 'inline', text },
    isError,
    durationMs: 10,
  };
}

function getRecord(s: SessionState, runId: RunId = RID_R1) {
  const list = s.runsBySession[SID_A] ?? [];
  const r = list.find((x) => x.runId === runId);
  if (!r) throw new Error(`expected RunRecord for ${runId}`);
  return r;
}

/** 造一个「历史会话摘要态」的 run：有轮次边界，但思维链正文被裁掉。 */
function summaryState(runId: RunId = RID_R1): SessionState {
  return sessionReducer(initialSessionState, {
    type: 'event',
    sessionId: SID_A,
    event: runStarted(runId),
  });
}

describe('§Run-process — runProcess/loading 幂等（防无限循环）', () => {
  it('首次 loading → 产生新 state 并标记 processLoading', () => {
    const s = summaryState();
    const next = sessionReducer(s, { type: 'runProcess/loading', sessionId: SID_A, runId: RID_R1 });
    expect(next).not.toBe(s);
    expect(getRecord(next).processLoading).toBe(true);
  });

  it('已在加载中 → 原样返回同一个 state 引用（不通知订阅者）', () => {
    const s = summaryState();
    const loading = sessionReducer(s, {
      type: 'runProcess/loading',
      sessionId: SID_A,
      runId: RID_R1,
    });
    // 关键断言：**引用相同** —— dispatch 层据此跳过通知，避免渲染期 effect 自激。
    const again = sessionReducer(loading, {
      type: 'runProcess/loading',
      sessionId: SID_A,
      runId: RID_R1,
    });
    expect(again).toBe(loading);
  });

  it('run 不存在（orphan）→ 原样返回同一个 state 引用', () => {
    const s = summaryState();
    const next = sessionReducer(s, {
      type: 'runProcess/loading',
      sessionId: SID_A,
      runId: RID_R2,
    });
    // 旧实现返回 `{...state, lastAction}` → 新引用 → 通知订阅者 → 重渲染。
    expect(next).toBe(s);
  });
});

describe('§Run-process — 端到端：重复 dispatch 不触发订阅通知', () => {
  it('连续 5 次 loading → 订阅者只被通知 1 次', () => {
    const store = createSessionStore();
    store.dispatch({ type: 'event', sessionId: SID_A, event: runStarted(RID_R1) });

    let notified = 0;
    const unsub = store.subscribe(() => {
      notified += 1;
    });

    for (let i = 0; i < 5; i += 1) {
      store.dispatch({ type: 'runProcess/loading', sessionId: SID_A, runId: RID_R1 });
    }
    unsub();

    // 只有第一次真正改变了状态；后 4 次原样返回 → 不通知。
    // 若实现回退到「每次都造新 state」，这里会是 5，并引发无限重渲染。
    expect(notified).toBe(1);
  });

  it('orphan loading 反复 dispatch → 订阅者一次都不被通知', () => {
    const store = createSessionStore();
    let notified = 0;
    const unsub = store.subscribe(() => {
      notified += 1;
    });
    for (let i = 0; i < 5; i += 1) {
      store.dispatch({ type: 'runProcess/loading', sessionId: SID_A, runId: RID_R2 });
    }
    unsub();
    expect(notified).toBe(0);
  });
});

describe('§Run-process — markUnloaded 的判据（按 reasoning，不按 turns）', () => {
  it('思维链正文缺失的 run → 标记 processLoaded=false', () => {
    const s = summaryState();
    // 历史会话以 summary 模式加载：轮次边界在，正文被裁掉。
    expect(getRecord(s).reasoning).toBe('');
    const next = sessionReducer(s, { type: 'runProcess/markUnloaded', sessionId: SID_A });
    expect(getRecord(next).processLoaded).toBe(false);
  });

  it('思维链正文已在内存里的 run → 保持不变（不触发多余 IPC）', () => {
    let s = sessionReducer(initialSessionState, {
      type: 'event',
      sessionId: SID_A,
      event: runStarted(RID_R1),
    });
    s = sessionReducer(s, {
      type: 'event',
      sessionId: SID_A,
      event: { kind: 'reasoning.delta', runId: RID_R1, text: '我在想…' } as AgentEvent,
    });
    expect(getRecord(s).reasoning.length).toBeGreaterThan(0);

    const next = sessionReducer(s, { type: 'runProcess/markUnloaded', sessionId: SID_A });
    // 正文在内存里 → 明细已齐全 → 不该标成未加载。
    expect(getRecord(next).processLoaded).toBeUndefined();
  });

  it('已懒加载过（processLoaded=true）的 run → 不会被回退成 false', () => {
    let s = summaryState();
    s = sessionReducer(s, {
      type: 'runProcess/loaded',
      sessionId: SID_A,
      runId: RID_R1,
      turns: [],
      toolCalls: [],
    });
    expect(getRecord(s).processLoaded).toBe(true);

    const next = sessionReducer(s, { type: 'runProcess/markUnloaded', sessionId: SID_A });
    expect(getRecord(next).processLoaded).toBe(true);
  });
});

describe('§Run-process — loaded 之后 loading 应重新生效（状态能推进）', () => {
  it('loaded → loading 仍能改变 state（不被幂等守卫误伤）', () => {
    let s = summaryState();
    s = sessionReducer(s, {
      type: 'runProcess/loaded',
      sessionId: SID_A,
      runId: RID_R1,
      turns: [],
      toolCalls: [],
    });
    // loaded 不置 processLoading → 后续 loading 仍应生效。
    const next = sessionReducer(s, { type: 'runProcess/loading', sessionId: SID_A, runId: RID_R1 });
    expect(next).not.toBe(s);
    expect(getRecord(next).processLoading).toBe(true);
  });
});

describe('§Run-process — markUnloaded 标记 fromHistory（历史折叠块一律默认折叠）', () => {
  it('历史 run 被标记 fromHistory=true', () => {
    const s = summaryState();
    const next = sessionReducer(s, { type: 'runProcess/markUnloaded', sessionId: SID_A });
    expect(getRecord(next).fromHistory).toBe(true);
  });

  it('实时对话的 run 没有 fromHistory（失败时仍自动展开）', () => {
    const s = summaryState();
    // 未经过 markUnloaded → fromHistory 保持 undefined
    expect(getRecord(s).fromHistory).toBeUndefined();
  });

  it('markUnloaded 不会清掉已加载的明细', () => {
    let s = summaryState();
    s = sessionReducer(s, {
      type: 'runProcess/loaded',
      sessionId: SID_A,
      runId: RID_R1,
      turns: [],
      toolCalls: [],
    });
    const next = sessionReducer(s, { type: 'runProcess/markUnloaded', sessionId: SID_A });
    expect(getRecord(next).processLoaded).toBe(true);
    // 但仍标记为历史（历史 run 一律默认折叠）
    expect(getRecord(next).fromHistory).toBe(true);
  });
});

describe('§Run-process-simplify — assembleRunProcessDetail 走 reducer 路径装配明细', () => {
  it('一条 assistant 消息 = 一轮（advanceTurn 语义）', () => {
    const out = assembleRunProcessDetail(SID_A, RID_R1, [
      msgCompleted(RID_R1, [{ type: 'reasoning', text: '思考' }]),
      msgCompleted(RID_R1, [{ type: 'reasoning', text: '再想' }]),
    ]);
    // 第二条消息在上一轮没有工具时 → 仍属于同一轮
    expect(out.turns).toHaveLength(1);
    expect(out.turns[0]?.reasoning).toContain('思考');
  });

  it('上一轮请求过工具 → 下一条 assistant 消息开新轮', () => {
    const out = assembleRunProcessDetail(SID_A, RID_R1, [
      msgCompleted(RID_R1, [{ type: 'reasoning', text: '第一轮' }]),
      toolStarted(RID_R1, 'tc1', 'read_file'),
      msgCompleted(RID_R1, [{ type: 'reasoning', text: '第二轮' }]),
    ]);
    expect(out.turns).toHaveLength(2);
    expect(out.turns[0]?.index).toBe(1);
    expect(out.turns[1]?.index).toBe(2);
    expect(out.turns[0]?.toolCallIds).toEqual(['tc1']);
  });

  it('工具结果回填到对应条目（含成功 / 失败）', () => {
    const out = assembleRunProcessDetail(SID_A, RID_R1, [
      toolStarted(RID_R1, 'tc1', 'read_file'),
      toolStarted(RID_R1, 'tc2', 'bad'),
      toolCompleted(RID_R1, 'tc1', '文件内容', false),
      toolCompleted(RID_R1, 'tc2', '炸了', true),
    ]);
    expect(out.toolCalls).toHaveLength(2);
    expect(out.toolCalls[0]?.status).toBe('succeeded');
    expect(out.toolCalls[0]?.resultFull).toBe('文件内容');
    expect(out.toolCalls[1]?.status).toBe('failed');
    expect(out.toolCalls[1]?.isError).toBe(true);
  });

  it('未完成的工具停在 running', () => {
    const out = assembleRunProcessDetail(SID_A, RID_R1, [toolStarted(RID_R1, 'tc1', 'read_file')]);
    expect(out.toolCalls[0]?.status).toBe('running');
  });

  it('空事件 → 空明细（不抛错）', () => {
    const out = assembleRunProcessDetail(SID_A, RID_R1, []);
    expect(out.turns).toEqual([]);
    expect(out.toolCalls).toEqual([]);
  });
});
