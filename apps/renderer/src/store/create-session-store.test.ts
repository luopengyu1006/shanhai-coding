/**
 * §C.2 / §C.3 — createSessionStore + bridge → store 集成测试
 *
 *   - createSessionStore：dispatch 后 listener 被调；listener 内调 unsubscribe 不影响其它 listener
 *   - 集成：bridge.emitEvent(sessionId, event) → store 收到 → state 变化
 *   - 集成：bridge.invoke 被 dispatch 调用次数正确
 */

import type { AgentEvent, SessionId } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createStubBridge } from '../ipc/bridge.ts';
import { createSessionStore, type SessionStore } from './session-store.ts';

const SID_A: SessionId = 'sess_a_00000000000000000000000000000' as SessionId;
const SID_B: SessionId = 'sess_b_00000000000000000000000000000' as SessionId;

describe('createSessionStore — observer 语义', () => {
  it('subscribe → dispatch 触发 listener', () => {
    const store = createSessionStore();
    const fn = vi.fn();
    store.subscribe(fn);
    store.dispatch({ type: 'setActive', sessionId: SID_A });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe 后 dispatch 不再触发', () => {
    const store = createSessionStore();
    const fn = vi.fn();
    const off = store.subscribe(fn);
    off();
    store.dispatch({ type: 'setActive', sessionId: SID_A });
    expect(fn).not.toHaveBeenCalled();
  });

  it('多个 listener 互不影响', () => {
    const store = createSessionStore();
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe(a);
    store.subscribe(b);
    store.dispatch({ type: 'setActive', sessionId: SID_A });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('listener 内 unsubscribe 不影响其它 listener', () => {
    const store = createSessionStore();
    let offA: (() => void) | null = null;
    const a = vi.fn(() => offA?.());
    const b = vi.fn();
    offA = store.subscribe(a);
    store.subscribe(b);
    store.dispatch({ type: 'setActive', sessionId: SID_A });
    // a 调一次后 unsub；b 不受影响
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    store.dispatch({ type: 'reset' });
    expect(a).toHaveBeenCalledTimes(1); // 不再被调
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('dispatch 后 getState 反映 next state', () => {
    const store = createSessionStore();
    expect(store.getState().activeSessionId).toBeNull();
    store.dispatch({ type: 'setActive', sessionId: SID_A });
    expect(store.getState().activeSessionId).toBe(SID_A);
  });

  it('getState 在没 dispatch 时始终返同一对象引用（reducer 无变化）', () => {
    const store = createSessionStore();
    const s1 = store.getState();
    const s2 = store.getState();
    expect(s1).toBe(s2); // reducer 返回新对象时，store 替换；不变化时保持引用
  });
});

describe('bridge → store 集成（§C.3）', () => {
  /**
   * 模拟 entry.tsx 里的接线：
   *   bridge.onEvent(env) → store.dispatch({ type: 'event', sessionId, event })
   * 这里手动搭一遍，验证 pipeline 打通。
   */
  function wire(store: SessionStore, bridge: ReturnType<typeof createStubBridge>) {
    return bridge.onEvent((env) => {
      // §C+ / ADR-0080：env.event 是 RendererEvent；session reducer 只处理 AgentEvent 子集，
      //   其它 kind 走 switch 的静默 no-op 分支（lastAction 标记 `event:<kind>`）。
      store.dispatch({ type: 'event', sessionId: env.sessionId, event: env.event as AgentEvent });
    });
  }

  it('bridge.emitEvent → store 收到 event → runsBySession 更新', () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    const off = wire(store, bridge);
    bridge.emitEvent(SID_A, {
      kind: 'run.started',
      runId: 'r' as never,
      at: '' as never,
    });
    bridge.emitEvent(SID_A, {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'm1' as never,
      text: 'hello ',
    });
    expect(store.getState().runsBySession[SID_A]?.length).toBe(1);
    expect(store.getState().runsBySession[SID_A]?.[0]?.text).toBe('hello ');
    off();
  });

  it('多次 emitEvent 同 runId 累加（不再按 messageId 切多条）', () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    wire(store, bridge);
    bridge.emitEvent(SID_A, { kind: 'run.started', runId: 'r' as never, at: '' as never });
    bridge.emitEvent(SID_A, {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'm1' as never,
      text: 'hello ',
    });
    bridge.emitEvent(SID_A, {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'm1' as never,
      text: 'world',
    });
    expect(store.getState().runsBySession[SID_A]?.length).toBe(1);
    expect(store.getState().runsBySession[SID_A]?.[0]?.text).toBe('hello world');
  });

  it('不同 sessionId 互不串', () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    wire(store, bridge);
    bridge.emitEvent(SID_A, { kind: 'run.started', runId: 'r' as never, at: '' as never });
    bridge.emitEvent(SID_B, { kind: 'run.started', runId: 'r' as never, at: '' as never });
    bridge.emitEvent(SID_A, {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'ma' as never,
      text: 'A',
    });
    bridge.emitEvent(SID_B, {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'mb' as never,
      text: 'B',
    });
    expect(store.getState().runsBySession[SID_A]?.[0]?.text).toBe('A');
    expect(store.getState().runsBySession[SID_B]?.[0]?.text).toBe('B');
  });

  it('bridge.invoke 不直接走 store（store 只消费 onEvent）', async () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    wire(store, bridge);
    const resp = await bridge.invoke('shanhai.session.list' as never, {}, 'req-1');
    expect(resp.ok).toBe(true);
    // store 不变（invoke 不进 store；invoke 是 store → bridge 的反向）
    expect(store.getState().messagesBySession).toEqual({});
  });

  it('tool.call.completed 走完整 pipeline', () => {
    const store = createSessionStore();
    const bridge = createStubBridge();
    wire(store, bridge);
    bridge.emitEvent(SID_A, { kind: 'run.started', runId: 'r' as never, at: '' as never });
    bridge.emitEvent(SID_A, {
      kind: 'tool.call.completed',
      runId: 'r' as never,
      toolCallId: 'read_file' as never,
      result: { kind: 'inline', text: 'contents' },
      isError: false,
      durationMs: 12,
    });
    const run = store.getState().runsBySession[SID_A]?.[0];
    expect(run?.toolCalls.length).toBe(1);
    expect(run?.toolCalls[0]?.status).toBe('succeeded');
  });

  it('AgentEvent kind 列表：reducer 接受 contracts.AgentEvent 全部 kind（不抛）', () => {
    // 验证：常用 kind 都被 reducer 接受（不抛）
    const store = createSessionStore();
    const evs: AgentEvent[] = [
      { kind: 'run.started', runId: 'r' as never, at: '' as never },
      { kind: 'text.delta', runId: 'r' as never, messageId: 'm' as never, text: 'a' },
      { kind: 'reasoning.delta', runId: 'r' as never, text: 'a' },
      { kind: 'message.completed', runId: 'r' as never, message: { parts: [] } as never },
      {
        kind: 'tool.call.started',
        runId: 'r' as never,
        toolCallId: 't' as never,
        name: 'n',
        args: {},
        tier: 'read',
      },
      {
        kind: 'tool.call.progress',
        toolCallId: 't' as never,
        event: { type: 'partial_output', text: 'a' },
      },
      {
        kind: 'tool.call.completed',
        runId: 'r' as never,
        toolCallId: 't' as never,
        result: { kind: 'inline', text: 'a' },
        isError: false,
        durationMs: 0,
      },
      { kind: 'permission.requested', runId: 'r' as never, requestId: 'q', detail: {} as never },
      { kind: 'permission.resolved', requestId: 'q', decision: 'allow' as never },
      { kind: 'question.asked', runId: 'r' as never, requestId: 'q', questions: [] },
      {
        kind: 'context.compacted',
        runId: 'r' as never,
        fromTokens: 0 as never,
        toTokens: 0 as never,
        level: 'soft' as never,
      },
      {
        kind: 'budget.update',
        runId: 'r' as never,
        report: {
          window: 0 as never,
          used: 0 as never,
          usageRatio: 0,
          bySection: {} as never,
          cachePrefixHash: '',
          cacheHitRatio: 0,
          actions: [],
        },
      },
      { kind: 'budget.alert', runId: 'r' as never, action: 'warn' as never, message: '' },
      {
        kind: 'cost.cap.exceeded',
        runId: 'r' as never,
        scope: 'daily',
        usedCostUsd: 0 as never,
        capCostUsd: 0 as never,
        sessionId: SID_A,
        reason: '',
      },
      {
        kind: 'loop.guard',
        runId: 'r' as never,
        loopGuardKind: 'repeat_tool' as never,
        action: 'warn' as never,
        message: '',
      },
      { kind: 'checkpoint.created', runId: 'r' as never, checkpoint: {} as never },
      { kind: 'subagent.spawned', parentRunId: 'r' as never, childRunId: 'c' as never, task: '' },
      { kind: 'subagent.started', parentRunId: 'r' as never, childRunId: 'c' as never, task: '' },
      {
        kind: 'subagent.event',
        childRunId: 'c' as never,
        inner: { kind: 'run.started', runId: 'r' as never, at: '' as never },
      },
      { kind: 'subagent.completed', childRunId: 'c' as never, result: {} as never },
      { kind: 'memory.updated', entries: [] },
      {
        kind: 'index.progress',
        workspaceRoot: '',
        progress: { phase: 'idle', filesDone: 0, filesTotal: 0, chunksDone: 0, chunksTotal: 0 },
      },
      { kind: 'error', runId: null, code: 'E', message: '', userMessage: '', retryable: false },
      {
        kind: 'run.completed',
        runId: 'r' as never,
        status: 'completed' as never,
        usage: {} as never,
      },
      { kind: 'runtime.recovered', sessionId: SID_A, recoveryPoint: {} as never },
    ];
    for (const ev of evs) {
      expect(() => store.dispatch({ type: 'event', sessionId: SID_A, event: ev })).not.toThrow();
    }
  });
});

// ─── §C+.6 — sessions 列表 reducer（点「+ 新建」必须产生新条目） ─────────

describe('sessionReducer — sessions 列表（C+.6）', () => {
  it('初始 state.sessions 为空数组', () => {
    const store = createSessionStore();
    expect(store.getState().sessions).toEqual([]);
  });

  it('addSession 把新条目插到头部（与后端 updated_at DESC 一致）', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲', updatedAt: '2026-10-14T01:00:00.000Z' as never },
    });
    store.dispatch({
      type: 'addSession',
      item: { id: SID_B, title: '乙', updatedAt: '2026-10-14T02:00:00.000Z' as never },
    });
    const list = store.getState().sessions;
    expect(list).toHaveLength(2);
    // 后加入的会话更新，应排最前 —— 避免「先出现在底部、轮询后跳到顶部」的抖动
    expect(list[0]?.id).toBe(SID_B);
    expect(list[1]?.id).toBe(SID_A);
    expect(store.getState().lastAction).toBe('addSession');
  });

  it('addSession 同 sid 重复：按 id 去重，更新条目内容', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲', updatedAt: '2026-10-14T01:00:00.000Z' as never },
    });
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲-改', updatedAt: '2026-10-14T03:00:00.000Z' as never },
    });
    const list = store.getState().sessions;
    expect(list).toHaveLength(1);
    expect(list[0]?.title).toBe('甲-改');
    expect(list[0]?.updatedAt).toBe('2026-10-14T03:00:00.000Z');
  });

  it('removeSession 把条目从列表删除', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲', updatedAt: '2026-10-14T01:00:00.000Z' as never },
    });
    store.dispatch({
      type: 'addSession',
      item: { id: SID_B, title: '乙', updatedAt: '2026-10-14T02:00:00.000Z' as never },
    });
    store.dispatch({ type: 'removeSession', sessionId: SID_A });
    const list = store.getState().sessions;
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(SID_B);
    expect(store.getState().lastAction).toBe('removeSession');
  });

  it('removeSession 删除的恰好是 activeSessionId 时把 activeSessionId 复位 null', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲', updatedAt: '' as never },
    });
    store.dispatch({ type: 'setActive', sessionId: SID_A });
    store.dispatch({ type: 'removeSession', sessionId: SID_A });
    expect(store.getState().activeSessionId).toBeNull();
  });

  it('setSessions 替换整个列表', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲', updatedAt: '' as never },
    });
    store.dispatch({
      type: 'setSessions',
      sessions: [{ id: SID_B, title: '乙', updatedAt: '' as never }],
    });
    const list = store.getState().sessions;
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(SID_B);
  });

  it('reset 把 sessions 重置为空数组', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲', updatedAt: '' as never },
    });
    store.dispatch({ type: 'reset' });
    expect(store.getState().sessions).toEqual([]);
  });

  it('updateSessionTitle 替换条目 title，不动 updatedAt', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: {
        id: SID_A,
        title: '初始',
        updatedAt: '2026-10-14T10:00:00.000Z' as never,
      },
    });
    store.dispatch({
      type: 'updateSessionTitle',
      patch: { sessionId: SID_A, title: '生成的标题' },
    });
    const list = store.getState().sessions;
    expect(list[0]?.title).toBe('生成的标题');
    // updatedAt 保持原值
    expect(list[0]?.updatedAt).toBe('2026-10-14T10:00:00.000Z');
  });

  it('updateSessionTitle：sid 不存在 → orphan no-op，不影响 sessions', () => {
    const store = createSessionStore();
    store.dispatch({
      type: 'addSession',
      item: { id: SID_A, title: '甲', updatedAt: '' as never },
    });
    store.dispatch({
      type: 'updateSessionTitle',
      patch: { sessionId: SID_B, title: '无效目标' },
    });
    expect(store.getState().sessions[0]?.title).toBe('甲');
  });
});
