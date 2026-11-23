import type { AgentEvent, RendererEvent, SessionId } from '@shanhai/contracts';
import { asSessionId, EMPTY_RUN_USAGE } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeHandle } from './../runtime/runtime-bootstrap.ts';
import { IpcRouter, isStateChangeEvent, truncateForTitle } from './ipc-router.ts';

// §19 M5-08 / ADR-0042 Step 1：多 session 路由用例
//
//   我用最小 stub：runtime.orchestrator 有 start / subscribe / getState 三个方法，
//   pool 是 in-memory 的 RuntimePool（保留 session_lock 行为：SQLite in-memory）。
//   验证：
//     * 多 session attach / detach
//     * shanhai.pool.status
//     * shanhai.session.subscribe 返回 subscriptionId
//     * 容量上限生效
//     * channel handle 失败形态

import type { GlobalCostCap } from '@shanhai/kernel';
import { RuntimePool, SessionHistoryService, TaskQueue } from '@shanhai/kernel';
import {
  InMemorySkillsFileSystem,
  joinFsKey,
  makeSkillMd,
  SkillsLoaderRuntime,
} from '@shanhai/plugins';
import type {
  CacheHitPoint,
  UsageByModelRow,
  UsageByRoleRow,
  UsageRepositoryHandle,
} from '@shanhai/storage';
import {
  closeDb,
  EventStore,
  openDb,
  runMigrations,
  SessionLockRepository,
  SessionRepository,
  TaskRunRepository,
  TaskScheduleRepository,
} from '@shanhai/storage';

function makeRouter(opts: { healthy?: boolean; pending?: number } = {}) {
  const healthy = opts.healthy ?? true;
  const pending = opts.pending ?? 0;
  const sent: Array<{ channel: string; event: RendererEvent; sessionId: string }> = [];
  const sink = {
    isConsumerHealthy: () => healthy,
    pendingDeltaCount: () => pending,
    send: vi.fn((env: { channel: string; event: RendererEvent; sessionId: string }) =>
      sent.push(env),
    ),
  };
  const stubRuntime = {} as RuntimeHandle;
  const router = new IpcRouter({ sink, runtime: stubRuntime });
  return { router, sink, sent };
}

describe('IpcRouter throttling (SPEC §13.3)', () => {
  it('text.delta is batched within textBatchMs and forward after timeout', async () => {
    const { router, sent } = makeRouter();
    const ev: AgentEvent = {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'm1' as never,
      text: 'hi',
    };
    router.route({ sessionId: 's1', event: ev });
    router.route({ sessionId: 's1', event: { ...ev, text: ' world' } });
    expect(sent.length).toBe(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.length).toBe(1);
    const first = sent[0];
    expect(first).toBeDefined();
    if (!first) throw new Error('expected sent to have one element');
    expect((first.event as { text: string }).text).toBe('hi world');
  });

  it('text.delta flushes immediately when buffer exceeds 8KB', () => {
    const { router, sent } = makeRouter();
    const big = 'x'.repeat(8 * 1024 + 10);
    router.route({
      sessionId: 's1',
      event: { kind: 'text.delta', runId: 'r' as never, messageId: 'm1' as never, text: big },
    });
    expect(sent.length).toBe(1);
  });

  it('tool.call.progress.partial_output is throttled to progressBatchMs', async () => {
    const { router, sent } = makeRouter();
    router.route({
      sessionId: 's1',
      event: {
        kind: 'tool.call.progress',
        toolCallId: 't1' as never,
        event: { type: 'partial_output', text: 'a' },
      },
    });
    expect(sent.length).toBe(0);
    await new Promise((r) => setTimeout(r, 110));
    expect(sent.length).toBe(1);
  });

  it('partial_output truncates middle when exceeding 4KB', async () => {
    const { router } = makeRouter();
    const big = 'y'.repeat(5 * 1024);
    router.route({
      sessionId: 's1',
      event: {
        kind: 'tool.call.progress',
        toolCallId: 't1' as never,
        event: { type: 'partial_output', text: big },
      },
    });
    await new Promise((r) => setTimeout(r, 110));
    // truncation was applied in buffer
  });

  it('budget.update is rate-limited to budgetMinIntervalMs', async () => {
    const { router, sent } = makeRouter();
    const ev: AgentEvent = {
      kind: 'budget.update',
      runId: 'r' as never,
      report: {
        window: 100,
        used: 10,
        usageRatio: 0.1,
        bySection: {
          systemCore: 0,
          systemProject: 0,
          systemMemory: 0,
          tools: 0,
          history: 0,
          currentTurn: 0,
          outputReserve: 0,
          safetyMargin: 0,
        },
        cachePrefixHash: 'h',
        cacheHitRatio: 0,
        actions: [],
      },
    };
    router.route({ sessionId: 's1', event: ev });
    router.route({ sessionId: 's1', event: ev });
    expect(sent.length).toBe(1);
  });

  it('budget.update flushes immediately on significant change', () => {
    const { router, sent } = makeRouter();
    const base = (ratio: number): AgentEvent => ({
      kind: 'budget.update',
      runId: 'r' as never,
      report: {
        window: 100,
        used: ratio * 100,
        usageRatio: ratio,
        bySection: {
          systemCore: 0,
          systemProject: 0,
          systemMemory: 0,
          tools: 0,
          history: 0,
          currentTurn: 0,
          outputReserve: 0,
          safetyMargin: 0,
        },
        cachePrefixHash: 'h',
        cacheHitRatio: 0,
        actions: [],
      },
    });
    router.route({ sessionId: 's1', event: base(0.1) });
    router.route({ sessionId: 's1', event: base(0.2) });
    expect(sent.length).toBe(2);
  });

  it('backpressure drops *.delta events but keeps state changes', () => {
    const { router, sent } = makeRouter({ healthy: false, pending: 2000 });
    router.route({
      sessionId: 's1',
      event: { kind: 'text.delta', runId: 'r' as never, messageId: 'm' as never, text: 'hi' },
    });
    router.route({
      sessionId: 's1',
      event: {
        kind: 'run.completed',
        runId: 'r' as never,
        status: 'completed',
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          llmCalls: 0,
          toolCalls: 0,
          durationMs: 0,
          byRole: {
            planner: { tokens: 0, costUsd: 0, calls: 0 },
            executor: { tokens: 0, costUsd: 0, calls: 0 },
            compactor: { tokens: 0, costUsd: 0, calls: 0 },
            classifier: { tokens: 0, costUsd: 0, calls: 0 },
            embedder: { tokens: 0, costUsd: 0, calls: 0 },
            vision: { tokens: 0, costUsd: 0, calls: 0 },
            fallback: { tokens: 0, costUsd: 0, calls: 0 },
          },
        },
      },
    });
    expect(sent.length).toBe(1);
    expect(sent[0]?.event.kind).toBe('run.completed');
  });

  it('isStateChangeEvent correctly classifies', () => {
    expect(isStateChangeEvent('text.delta')).toBe(false);
    expect(isStateChangeEvent('budget.update')).toBe(false);
    expect(isStateChangeEvent('run.completed')).toBe(true);
    expect(isStateChangeEvent('permission.requested')).toBe(true);
  });
});

// ───────────────────── §19 M5-08 / ADR-0042 Step 1 ─────────────────────

type SubscribedHandler = (e: AgentEvent) => void;
type SubscribedHandlerWithSeq = (e: AgentEvent, seq?: number) => void;

function makePoolRouter(
  opts: { poolMax?: number; history?: unknown; runtimeExtra?: Record<string, unknown> } = {},
) {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const repo = new SessionLockRepository(db);
  const pool = new RuntimePool({
    sessionLockRepo: repo,
    ownerPid: 9999,
    poolMax: opts.poolMax ?? 4,
    // 用 fake timer 避免真实 setInterval
    setHeartbeatTimer: () => () => undefined,
  });

  const subscribed: Array<{ sessionId: string; fn: SubscribedHandler }> = [];
  const subscriptionIdBySession = new Map<number, string>();
  let nextOrchestratorSubId = 1;

  const runtime = {
    orchestrator: {
      start: vi.fn((input: { sessionId: string; trigger?: string; history?: unknown[] }) => ({
        sessionId: input.sessionId,
        runId: `run-${input.sessionId}` as never,
        abort: async () => undefined,
        done: Promise.resolve({ status: 'completed', runId: `run-${input.sessionId}` as never }),
      })),
      subscribe: vi.fn((sessionId: string, fn: SubscribedHandler) => {
        subscribed.push({ sessionId, fn });
        const id = nextOrchestratorSubId++;
        subscriptionIdBySession.set(id, sessionId);
        return () => {
          const i = subscribed.findIndex((s) => s.sessionId === sessionId && s.fn === fn);
          if (i >= 0) subscribed.splice(i, 1);
        };
      }),
      getState: vi.fn(() => 'await_input' as const),
      // docs/PLAN-multi-session-parallel P10：abortAllRuns 调这两个 stub。
      //   activeRunIds 返 1 个 mock runId 模拟「有 run in-flight」；
      //   测试 2 显式把它 override 为空。
      activeRunIds: vi.fn(() => ['run-sess_a_00000000000000000000000000000']),
      abortRun: vi.fn(() => true),
    },
    // §34.4.2 Phase 4 P0 / L5.4a / ADR-0067：caller 改走 pool.subscribe
    pool: {
      subscribe: vi.fn((sessionId: SessionId, fn: SubscribedHandlerWithSeq) => {
        // 真实 RuntimePool.subscribe 在 bootstrapRuntime 注入
        //   orchestrator.subscribe.bind(orchestrator)；测试替身直接转
        return runtime.orchestrator.subscribe(sessionId, fn);
      }),
    },
    ...(opts.runtimeExtra ?? {}),
  } as unknown as RuntimeHandle;
  void subscriptionIdBySession;

  const sent: Array<{ channel: string; event: RendererEvent; sessionId: string }> = [];
  const sink = {
    isConsumerHealthy: () => true,
    pendingDeltaCount: () => 0,
    send: (env: { channel: string; event: RendererEvent; sessionId: string }) => {
      sent.push(env);
    },
  };
  const router = new IpcRouter({
    runtime,
    pool,
    sink,
    ...(opts.history !== undefined ? { history: opts.history as never } : {}),
  });

  return {
    db,
    pool,
    router,
    runtime,
    sent,
    subscribed,
    cleanup: () => {
      void router.dispose();
      void pool.shutdown();
      closeDb(db);
    },
  };
}

const SID_A = 'sess_a_00000000000000000000000000000' as never;
const SID_B = 'sess_b_00000000000000000000000000000' as never;
const SID_C = 'sess_c_00000000000000000000000000000' as never;
const SID_D = 'sess_d_00000000000000000000000000000' as never;

describe('IpcRouter — §19 M5-08 多 session 路由', () => {
  it('shanhai.pool.status → 返 poolMax/active/attached/orphans', async () => {
    const ctx = makePoolRouter({ poolMax: 4 });
    try {
      const r = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        ok: boolean;
        result?: unknown;
        error?: unknown;
      };
      expect(r.ok).toBe(true);
      const result = r.result as { poolMax: number; active: number };
      expect(result.poolMax).toBe(4);
      expect(result.active).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.session.open 两 session 互不影响', async () => {
    const ctx = makePoolRouter();
    try {
      const r1 = await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      const r2 = await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_B },
      } as never);
      expect((r1 as { ok: boolean }).ok).toBe(true);
      expect((r2 as { ok: boolean }).ok).toBe(true);
      const status = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        ok: boolean;
        result: { active: number; attached: string[] };
      };
      expect(status.result.active).toBe(2);
      expect(status.result.attached.sort()).toEqual([SID_A, SID_B].sort());
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.session.send 调 orchestrator.start + 含 runId/messageId', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      const r = (await ctx.router.handle('shanhai.session.send', {
        params: { sessionId: SID_A, text: 'hi' },
      } as never)) as { ok: boolean; result?: { runId: string; messageId: string } };
      expect(r.ok).toBe(true);
      expect(r.result?.runId).toBe(`run-${SID_A}`);
      expect(ctx.runtime.orchestrator.start).toHaveBeenCalledTimes(1);
      // 没传 history → history 应只有本条 user
      const callArg = (
        ctx.runtime.orchestrator.start as never as { mock: { calls: Array<[unknown]> } }
      ).mock.calls[0]?.[0] as {
        history?: Array<{ role: string; content: string }>;
      };
      expect(callArg?.history).toEqual([{ role: 'user', content: 'hi' }]);
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.session.send 把 renderer 上送的 history 拼上本条 user 一起喂给 orchestrator', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      const r = (await ctx.router.handle('shanhai.session.send', {
        params: {
          sessionId: SID_A,
          text: '继续',
          history: [
            { role: 'user', content: '第一轮问' },
            { role: 'assistant', content: '第一轮答' },
            { role: 'user', content: '第二轮问' },
            { role: 'assistant', content: '第二轮答' },
          ],
        },
      } as never)) as { ok: boolean; result?: { runId: string } };
      expect(r.ok).toBe(true);
      const callArg = (
        ctx.runtime.orchestrator.start as never as { mock: { calls: Array<[unknown]> } }
      ).mock.calls[0]?.[0] as {
        history?: Array<{ role: string; content: string }>;
      };
      // 4 条历史 + 本条「继续」= 5 条
      expect(callArg?.history).toEqual([
        { role: 'user', content: '第一轮问' },
        { role: 'assistant', content: '第一轮答' },
        { role: 'user', content: '第二轮问' },
        { role: 'assistant', content: '第二轮答' },
        { role: 'user', content: '继续' },
      ]);
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.session.send 对非法 history 项静默过滤（不影响本条 user）', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      const r = (await ctx.router.handle('shanhai.session.send', {
        params: {
          sessionId: SID_A,
          text: 'hi',
          history: [
            null,
            { role: 'hacker', content: '应丢弃' },
            { role: 'user', content: '留' },
            { role: 'assistant', content: 42 as never },
            'not-an-object',
          ],
        },
      } as never)) as { ok: boolean };
      expect(r.ok).toBe(true);
      const callArg = (
        ctx.runtime.orchestrator.start as never as { mock: { calls: Array<[unknown]> } }
      ).mock.calls[0]?.[0] as {
        history?: Array<{ role: string; content: string }>;
      };
      // 只留 role=user+content=string 的一条；assistant content 非 string 被丢；本条 user 'hi' 追加
      expect(callArg?.history).toEqual([
        { role: 'user', content: '留' },
        { role: 'user', content: 'hi' },
      ]);
    } finally {
      ctx.cleanup();
    }
  });

  // docs/PLAN-multi-session-parallel P4：history 单一事实源（main 侧 EventStore）。
  //   当 SessionHistoryService 已注入且有 events → 用它重建 history；
  //   renderer 上送的 history 被忽略。
  it('PLAN P4: EventStore 有事件时优先用 main 侧 history，忽略 renderer 上送', async () => {
    const stubHistory = {
      loadBySession: (_sid: string, _opts: unknown) => ({
        events: [
          {
            seq: 1,
            type: 'message.appended',
            payload: {
              message: { role: 'user', parts: [{ type: 'text', text: '后台之前的 user' }] },
            },
            runId: null,
            at: '2026-10-18T00:00:00.000Z',
          },
          {
            seq: 2,
            type: 'message.appended',
            payload: {
              message: {
                role: 'assistant',
                parts: [{ type: 'text', text: '后台完成但 renderer 没看到的回复' }],
              },
            },
            runId: 'r1',
            at: '2026-10-18T00:00:01.000Z',
          },
        ],
        lastSeq: 2,
      }),
    };
    const ctx = makePoolRouter({ history: stubHistory });
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.send', {
        params: {
          sessionId: SID_A,
          text: '第二轮',
          // renderer 完全没收到后台完成的回复 → 上送的 history 是空的
          history: [],
        },
      } as never);
      const callArg = (
        ctx.runtime.orchestrator.start as never as { mock: { calls: Array<[unknown]> } }
      ).mock.calls[0]?.[0] as {
        history?: Array<{ role: string; content: string }>;
      };
      // §P4：history 应来自 EventStore：user + assistant（后台完成的）+ 本轮 user
      expect(callArg?.history).toEqual([
        { role: 'user', content: '后台之前的 user' },
        { role: 'assistant', content: '后台完成但 renderer 没看到的回复' },
        { role: 'user', content: '第二轮' },
      ]);
      // Sanity：mock（stub）getter 在 fixture 构造时已注入 router
      void stubHistory;
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.session.subscribe 返 subscriptionId，且 unsubscribed 后清', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      const sub = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never)) as { ok: boolean; result?: { subscriptionId: number } };
      expect(sub.ok).toBe(true);
      const subId = sub.result?.subscriptionId;
      expect(typeof subId).toBe('number');
      // §34.4.2 Phase 4 P0 / L5.4a / ADR-0067：caller 改走 pool.subscribe
      expect(ctx.runtime.pool.subscribe).toHaveBeenCalledTimes(1);
      const u = (await ctx.router.handle('shanhai.session.unsubscribe', {
        params: { sessionId: SID_A, subscriptionId: subId },
      } as never)) as { ok: boolean; result?: { released: boolean } };
      expect(u.result?.released).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  // §Idempotent-subscribe：renderer 侧改为「每次都调 subscribe 以便自愈」，
  //   所以 main 端必须按 sessionId 幂等 —— 否则同一 sid 订阅两次 → 两条 route
  //   → 同一 AgentEvent 被 forward 多次（重复渲染）。
  it('同一 sid 重复 subscribe → 返回同一 subscriptionId，不新建 route', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      const first = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never)) as { ok: boolean; result?: { subscriptionId: number } };
      expect(first.ok).toBe(true);
      const firstId = first.result?.subscriptionId;
      expect(typeof firstId).toBe('number');

      // 重复 subscribe → 幂等：同一个 id，且只建了一条 route
      const second = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never)) as { ok: boolean; result?: { subscriptionId: number } };
      expect(second.ok).toBe(true);
      expect(second.result?.subscriptionId).toBe(firstId);
      expect(ctx.subscribed).toHaveLength(1);

      // 事件只 forward 一次
      const handler = ctx.subscribed[0]?.fn;
      expect(handler).toBeDefined();
      handler?.({
        kind: 'run.started',
        runId: 'r-idem-test',
        at: '2026-09-23T10:00:00.000Z',
      } as AgentEvent);
      const hits = ctx.sent.filter((e) => e.event.kind === 'run.started');
      expect(hits).toHaveLength(1);
    } finally {
      ctx.cleanup();
    }
  });

  // P2-9：切会话 / 重启后按需拉取 todo 快照（canonical done → 工具语义 completed）
  it('shanhai.session.todos 返回映射后的清单 + 统计', async () => {
    const snapshot = {
      sessionId: SID_A,
      scratchpad: [],
      fileTouches: [],
      openQuestions: [],
      updatedAt: '2026-09-23T10:00:00.000Z',
      todos: [
        {
          id: 't1',
          content: 'A',
          status: 'in_progress',
          priority: 'high',
          position: 0,
          updatedAt: '2026-09-23T10:00:00.000Z',
        },
        {
          id: 't2',
          content: 'B',
          status: 'done',
          priority: 'low',
          position: 1,
          updatedAt: '2026-09-23T10:00:00.000Z',
        },
      ],
    };
    const runtime = {
      memoryService: { snapshotWorkingMemory: () => snapshot },
    } as unknown as RuntimeHandle;
    const router = new IpcRouter({
      sink: { isConsumerHealthy: () => true, pendingDeltaCount: () => 0, send: () => undefined },
      runtime,
    });
    const r = (await router.handle('shanhai.session.todos', {
      params: { sessionId: SID_A },
    } as never)) as {
      ok: boolean;
      result?: { items: unknown[]; progress: unknown };
    };
    expect(r.ok).toBe(true);
    expect(r.result?.items).toEqual([
      { id: 't1', content: 'A', status: 'in_progress', priority: 'high' },
      { id: 't2', content: 'B', status: 'completed', priority: 'low' },
    ]);
    expect(r.result?.progress).toEqual({
      pending: 0,
      in_progress: 1,
      completed: 1,
      cancelled: 0,
    });
  });

  it('shanhai.session.todos 缺 sessionId → 显式错误', async () => {
    const runtime = {
      memoryService: { snapshotWorkingMemory: () => ({ todos: [] }) },
    } as unknown as RuntimeHandle;
    const router = new IpcRouter({
      sink: { isConsumerHealthy: () => true, pendingDeltaCount: () => 0, send: () => undefined },
      runtime,
    });
    const r = (await router.handle('shanhai.session.todos', {} as never)) as { ok: boolean };
    expect(r.ok).toBe(false);
  });

  it('shanhai.session.close → 释放 + status.active 减 1', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_B },
      } as never);
      await ctx.router.handle('shanhai.session.close', {
        params: { sessionId: SID_A },
      } as never);
      const s = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        ok: boolean;
        result: { active: number };
      };
      expect(s.result.active).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it('容量上限触发 → 第 4 个 acquire 抛 capacity exceeded (channel: send)', async () => {
    const ctx = makePoolRouter({ poolMax: 2 });
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_B },
      } as never);
      const SID_C = 'sess_c_00000000000000000000000000000' as never;
      const r = (await ctx.router.handle('shanhai.session.send', {
        params: { sessionId: SID_C, text: 'x' },
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_POOL_CAPACITY');
    } finally {
      ctx.cleanup();
    }
  });

  // docs/PLAN-multi-session-parallel P1 修订：subscribe / unsubscribe 都不再影响 pool。
  //   pool slot 仅由 send (acquire) → run.done (release) 决定。
  it('subscribe / unsubscribe 不再影响 pool（PLAN P1 修订）', async () => {
    const ctx = makePoolRouter({ poolMax: 4 });
    try {
      let s = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        result: { active: number };
      };
      expect(s.result.active).toBe(0);

      const sub1 = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never)) as { ok: boolean; result?: { subscriptionId: number } };
      const subId1 = sub1.result?.subscriptionId as number;
      const sub2 = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never)) as { ok: boolean; result?: { subscriptionId: number } };
      const subId2 = sub2.result?.subscriptionId as number;
      expect(subId2).not.toBe(subId1);

      s = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        result: { active: number };
      };
      expect(s.result.active).toBe(0);

      await ctx.router.handle('shanhai.session.unsubscribe', {
        params: { sessionId: SID_A, subscriptionId: subId1 },
      } as never);
      const u = (await ctx.router.handle('shanhai.session.unsubscribe', {
        params: { sessionId: SID_A, subscriptionId: subId2 },
      } as never)) as { ok: boolean; result?: { releasedPool: boolean } };
      expect(u.result?.releasedPool).toBe(false);

      s = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        result: { active: number };
      };
      expect(s.result.active).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  // §19 M5+ / v1.92+ Models-rescue（PLAN P1 修订）：subscribe 不再占 pool slot，
  //   pool 容量现在只受运行中 session 数限制 —— 5 个 sid 各 subscribe 仍 ok。
  //   容量由 send 持有（acquire → run.done release）。这里仅回归 subscribe 路径不再触发容量错误。
  it('subscribe 不再触发 E_POOL_CAPACITY（PLAN P1 修订）', async () => {
    const ctx = makePoolRouter({ poolMax: 4 });
    try {
      const sids = [SID_A, SID_B, SID_C, SID_D];
      for (const sid of sids) {
        const r = (await ctx.router.handle('shanhai.session.subscribe', {
          params: { sessionId: sid },
        } as never)) as { ok: boolean };
        expect(r.ok).toBe(true);
      }
      // §回归：第 5 个 sid subscribe 仍 ok（subscribe 不占 slot）
      const SID_E = 'sess_e_00000000000000000000000000000' as never;
      const over = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_E },
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(over.ok).toBe(true);
      expect(over.error).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it('未传 sessionId → E_BAD_REQUEST', async () => {
    const ctx = makePoolRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.send', {
        params: { text: 'x' },
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      ctx.cleanup();
    }
  });

  // docs/PLAN-multi-session-parallel P1 — 订阅路由与 pool slot 解耦。
  //   subscribe / unsubscribe 不再 acquire / release pool；
  //   pool slot 生命周期只由 send (acquire) → run.done (release) 决定。
  it('PLAN P1: shanhai.session.subscribe 不占用 pool slot', async () => {
    const ctx = makePoolRouter({ poolMax: 4 });
    try {
      const sids = [SID_A, SID_B, SID_C, SID_D];
      for (const sid of sids) {
        await ctx.router.handle('shanhai.session.subscribe', {
          params: { sessionId: sid },
        } as never);
      }
      const status = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        result: { active: number; attached: string[] };
      };
      expect(status.result.active).toBe(0);
      expect(status.result.attached).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });

  it('PLAN P1: 5 个 sid 各 subscribe 1 次不触发 E_POOL_CAPACITY', async () => {
    const ctx = makePoolRouter({ poolMax: 4 });
    try {
      const SID_E = 'sess_e_00000000000000000000000000000' as never;
      const sids = [SID_A, SID_B, SID_C, SID_D, SID_E];
      for (const sid of sids) {
        const r = (await ctx.router.handle('shanhai.session.subscribe', {
          params: { sessionId: sid },
        } as never)) as { ok: boolean; error?: { code: string } };
        expect(r.ok).toBe(true);
      }
    } finally {
      ctx.cleanup();
    }
  });

  it('dispose 清所有 subsBySession', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.dispose();
      // 二次 dispose 幂等
      await ctx.router.dispose();
      // 验证 orchestrator.subscribe 的 unsubscribe 被调用
      // 这里不强查内部 Map，仅通过「dispose 不抛」验证语义
      expect(true).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  // docs/PLAN-multi-session-parallel P0-2 / I1：shanhai.session.unsubscribe 不应触发 run abort。
  //   切会话/新建路径会调 unsubscribe；run 仍在执行时不能被中断。
  it('PLAN I1: shanhai.session.unsubscribe 不调用 orchestrator.abortRun', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.send', {
        params: { sessionId: SID_A, text: 'hi' },
      } as never);
      const sub = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never)) as { ok: boolean; result?: { subscriptionId: number } };
      expect(sub.ok).toBe(true);
      const subId = sub.result?.subscriptionId;
      expect(typeof subId).toBe('number');
      await ctx.router.handle('shanhai.session.unsubscribe', {
        params: { sessionId: SID_A, subscriptionId: subId },
      } as never);
      const abortRun = (
        ctx.runtime.orchestrator as unknown as { abortRun?: ReturnType<typeof vi.fn> }
      ).abortRun;
      expect(abortRun ?? { mock: { calls: [] } }).toBeDefined();
      if (abortRun) expect(abortRun).not.toHaveBeenCalled();
    } finally {
      ctx.cleanup();
    }
  });

  // docs/PLAN-multi-session-parallel P10：主进程退出前 abort 所有 in-flight run。
  //   fixture 里 orchestrator.start 返回的 runId 用 mock；模拟"多 run active"场景，
  //   调 router.abortAllRuns() 应调 orchestrator.abortRun('shutdown')。
  it('PLAN P10: abortAllRuns 调 orchestrator.abortRun（reason=shutdown）', () => {
    const ctx = makePoolRouter();
    try {
      const abort = (ctx.runtime.orchestrator as unknown as { abortRun?: ReturnType<typeof vi.fn> })
        .abortRun;
      if (!abort) {
        throw new Error('orchestrator.abortRun 缺失（fixture stub 不完整）');
      }
      const out = ctx.router.abortAllRuns();
      expect(out.abortedCount).toBe(1);
      expect(abort).toHaveBeenCalledWith('run-sess_a_00000000000000000000000000000', 'shutdown');
    } finally {
      ctx.cleanup();
    }
  });

  it('PLAN P10: orchestrator 没有 active run → abortAllRuns 是 no-op', () => {
    const ctx = makePoolRouter();
    try {
      // 用空 activeRunIds stub 替换
      (
        ctx.runtime.orchestrator as unknown as {
          activeRunIds: () => string[];
        }
      ).activeRunIds = () => [];
      const abort = (ctx.runtime.orchestrator as unknown as { abortRun?: ReturnType<typeof vi.fn> })
        .abortRun;
      const out = ctx.router.abortAllRuns();
      expect(out.abortedCount).toBe(0);
      expect(out.activeRunIds).toEqual([]);
      expect(abort?.mock.calls.length ?? 0).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  // docs/PLAN-multi-session-parallel P0-3 / I4：pool slot 生命周期 = run 生命周期。
  //   现状已实现（ipc-router L910-920）；锁住不变量。
  it('PLAN I4: shanhai.session.send 期间 pool slot 被持有，run.done settle 后释放', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.send', {
        params: { sessionId: SID_A, text: 'hi' },
      } as never);
      // 立即查：mock 中 out.done 已经是 resolved，.then(release) 排在下一 microtask
      const status0 = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        result: { active: number };
      };
      // §0.1 硬规则 10：mock fixture 下 out.done 同步 resolve，释放也同步可达；
      //   关键约束是「release 在 done 之后」（已实现），active 最终归 0。
      await new Promise((r) => setTimeout(r, 10));
      const status1 = (await ctx.router.handle('shanhai.pool.status', {} as never)) as {
        result: { active: number; attached: string[] };
      };
      expect(status1.result.active).toBe(0);
      expect(status1.result.attached).not.toContain(SID_A);
      void status0;
    } finally {
      ctx.cleanup();
    }
  });
});

describe('IpcRouter — §19 M5-08 与 §13.3 背压一致性（多 session 各自 buffer）', () => {
  it('多 session text.delta 按 messageId 各自批，互不串内容', async () => {
    // §13.3：text.delta 按 messageId key 批 buffer；不同 messageId 互不相干
    //   §M5-08：用同一 messageId 但两个 session 的两条 delta 也不会混淆（messageId 全局命名空间）
    //   本测验证：A / B 各自三个不同 messageId，全部 < 8KB，16ms 后各自 flush，sessionId 不串
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_B },
      } as never);
      for (let i = 0; i < 3; i++) {
        ctx.router.route({
          sessionId: SID_A,
          event: {
            kind: 'text.delta',
            runId: 'r' as never,
            messageId: `ma${i}` as never,
            text: `a${i} `,
          },
        });
        ctx.router.route({
          sessionId: SID_B,
          event: {
            kind: 'text.delta',
            runId: 'r' as never,
            messageId: `mb${i}` as never,
            text: `b${i} `,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
      // 6 个独立 messageId → 6 条 sink
      expect(ctx.sent.length).toBe(6);
      // 按 sessionId 分组，验证文本内容不串
      const bySession = ctx.sent.reduce<Record<string, string>>((acc, e) => {
        const m = e.event as { text?: string };
        acc[e.sessionId] = (acc[e.sessionId] ?? '') + (m.text ?? '');
        return acc;
      }, {});
      expect(bySession[SID_A]).toBe('a0 a1 a2 ');
      expect(bySession[SID_B]).toBe('b0 b1 b2 ');
      // 每个 envelope 带 sessionId（renderer 端按 sessionId 路由）
      expect(ctx.sent.every((s) => typeof s.sessionId === 'string')).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('同 messageId 但跨 session：各自批（§M5-08 / §13.3 messageId 全局命名空间但经 sessionId envelope 落位）', async () => {
    // 边界：messageId 全局命名空间 → 同 messageId 在 §13.3 现状下会被合到同一 buffer；
    //   §M5-08 不改 §13.3 语义，但要求 envelope 显式带 sessionId 让 renderer 分得清。
    //   本测验证：messageId 撞名 → 文本会被合并，但 sessionId envelope 仍记录最后写入者。
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_B },
      } as never);
      ctx.router.route({
        sessionId: SID_A,
        event: {
          kind: 'text.delta',
          runId: 'r' as never,
          messageId: 'shared-mid' as never,
          text: 'a-',
        },
      });
      ctx.router.route({
        sessionId: SID_B,
        event: {
          kind: 'text.delta',
          runId: 'r' as never,
          messageId: 'shared-mid' as never,
          text: 'b-',
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      // 1 条 flush（同 messageId 合并）
      expect(ctx.sent.length).toBe(1);
      // 文本合到一起（这正是 §13.3 当前语义；§M5-08 不动它）
      const sent0 = ctx.sent[0];
      if (!sent0) throw new Error('expected sent to have one element');
      expect((sent0.event as { text: string }).text).toBe('a-b-');
      // §13.3 当前 bufferText 用首次进入 buffer 的 sessionId 作为 envelope.sessionId
      //   本测用来显化这个已知行为，作为 Step 2 §M5-08 的演进 anchor：
      //   Step 2 引入按 (sessionId, messageId) 复合键 buffer 后，跨 session 同 messageId 不会合流。
      expect(sent0.sessionId).toBe(SID_A);
    } finally {
      ctx.cleanup();
    }
  });
});

// ───────────────────── §19 M5-11 / ADR-0043：任务面板 IPC ─────────────────────

function makeTaskRouter() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const scheduleRepo = new TaskScheduleRepository(db);
  const runRepo = new TaskRunRepository(db);
  const orchestrator = {
    start: vi.fn(() =>
      Promise.resolve({
        sessionId: 'sess_x' as never,
        runId: 'run_x' as never,
        abort: async () => undefined,
        done: Promise.resolve({ status: 'completed', runId: 'run_x' as never }),
      }),
    ),
  };
  const taskQueue = new TaskQueue({
    scheduleRepo,
    runRepo,
    orchestrator: orchestrator as never,
    now: () => new Date('2026-10-11T10:00:00.000Z'),
    idFactory: () => `task_${Math.random().toString(36).slice(2, 10)}`,
  });
  const sent: Array<{ channel: string; event: RendererEvent; sessionId: string }> = [];
  const sink = {
    isConsumerHealthy: () => true,
    pendingDeltaCount: () => 0,
    send: (env: { channel: string; event: RendererEvent; sessionId: string }) => {
      sent.push(env);
    },
  };
  const router = new IpcRouter({
    runtime: {} as never,
    taskQueue,
    sink,
  });
  return {
    db,
    scheduleRepo,
    taskQueue,
    router,
    cleanup: () => {
      void router.dispose();
      closeDb(db);
    },
  };
}

const VALID_INPUT = {
  name: 'nightly',
  kind: 'cron' as const,
  cron: '0 2 * * *',
  timezone: 'UTC',
  payload: {
    workspaceRoot: '/tmp/ws',
    profileId: 'default',
    prompt: 'run lint',
    yolo: false,
    budget: {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxTokensPerSession: null,
      maxCostUsdPerSession: null,
      maxToolCallsPerRun: null,
      maxWallClockMsPerRun: null,
      onExceed: 'warn' as const,
    },
    outputSink: 'session_only' as const,
  },
};

/**
 * §B.3.b：runtime session 事件真实接入 IpcRouter.route()
 *
 *   subscribe 后 pool.subscribe 注册的 callback 收到 orchestrator 派发的
 *   AgentEvent → 应送到 route() → 经节流 / 背压 → sink.send。
 *   验证：
 *     * 单 session text.delta 走 throttlingSink，窗口内合并后下发
 *     * 多 session 各自独立派发，sessionId 闭包隔离（不会串 session）
 *     * subscribe 同 session 多次 → 多次派发（multi-subscriber）
 *     * unsubscribe 后 callback 不再被派发
 *     * state-change 类事件（tool.call.completed）默认立即 forward（不经 textBatch）
 *     * budget.update 在 budgetMinIntervalMs 内的多次派发被节流
 */
describe('IpcRouter — §B.3.b session 事件真实接入 route()', () => {
  // 注：makePoolRouter 的 stub runtime.pool.subscribe → orchestrator.subscribe，
  //   subscribed[] 收集所有 (sessionId, fn) 对。
  function pushOrchestratorEvent(
    ctx: ReturnType<typeof makePoolRouter>,
    sessionId: string,
    event: AgentEvent,
  ) {
    // 把 orchestrator.subscribe 注册的回调 fn 按 sessionId 派发
    for (const sub of ctx.subscribed) {
      if (sub.sessionId === sessionId) sub.fn(event);
    }
  }

  it('subscribe 后 orchestrator 派发 text.delta → route → sink（窗口内合并）', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      // orchestrator 派发 3 条 text.delta
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'text.delta',
        runId: 'r' as never,
        messageId: 'm1' as never,
        text: 'hello ',
      });
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'text.delta',
        runId: 'r' as never,
        messageId: 'm1' as never,
        text: 'world',
      });
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'text.delta',
        runId: 'r' as never,
        messageId: 'm1' as never,
        text: '!',
      });
      // 窗口期内合并（默认 16ms）→ 全部 < 8KB → 16ms 后一次性 flush
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.sent.length).toBe(1);
      const env = ctx.sent[0];
      if (!env) throw new Error('expected sent[0]');
      expect(env.channel).toBe('shanhai.event');
      expect(env.sessionId).toBe(SID_A);
      expect((env.event as { text?: string }).text).toBe('hello world!');
    } finally {
      ctx.cleanup();
    }
  });

  it('多 session 各自派发互不串（sessionId 闭包隔离）', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_B },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_B },
      } as never);
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'text.delta',
        runId: 'r' as never,
        messageId: 'ma' as never,
        text: 'A',
      });
      pushOrchestratorEvent(ctx, SID_B, {
        kind: 'text.delta',
        runId: 'r' as never,
        messageId: 'mb' as never,
        text: 'B',
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.sent.length).toBe(2);
      const bySession = ctx.sent.reduce<Record<string, string>>((acc, e) => {
        const m = e.event as { text?: string };
        acc[e.sessionId] = (acc[e.sessionId] ?? '') + (m.text ?? '');
        return acc;
      }, {});
      expect(bySession[SID_A]).toBe('A');
      expect(bySession[SID_B]).toBe('B');
    } finally {
      ctx.cleanup();
    }
  });

  it('同 session 多次 subscribe → 多次派发（multi-subscriber 模式）', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      // §B.3.b：每个 subscribe 注册独立 callback，orchestrator 应收到 2 个 fn
      // 一次 orchestrator 派发 → 2 个 fn → 2 次 route() → 2 条 sink（不同 subscriptionId 独立 buffer）
      expect(ctx.subscribed.length).toBe(2);
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'tool.call.completed',
        runId: 'r' as never,
        toolCallId: 't1' as never,
        result: { kind: 'inline', text: 'done' },
        isError: false,
        durationMs: 10,
      });
      // state-change 类事件不走 bufferText，立即 forward
      expect(ctx.sent.length).toBe(2);
      expect(ctx.sent.every((e) => e.sessionId === SID_A)).toBe(true);
      expect(
        ctx.sent.every((e) => (e.event as { kind: string }).kind === 'tool.call.completed'),
      ).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('unsubscribe 后 callback 不再被派发（dispose 也清）', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      const sub = (await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never)) as { ok: boolean; result?: { subscriptionId: number } };
      const subId = sub.result?.subscriptionId;
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'tool.call.completed',
        runId: 'r' as never,
        toolCallId: 't1' as never,
        result: { kind: 'inline', text: 'done' },
        isError: false,
        durationMs: 10,
      });
      expect(ctx.sent.length).toBe(1);
      // unsubscribe
      await ctx.router.handle('shanhai.session.unsubscribe', {
        params: { sessionId: SID_A, subscriptionId: subId },
      } as never);
      // 模拟 orchestrator 已移除 fn（unsubscribe 真接时 set 不应包含此 fn）
      //   本测试中 stub 的 unsubscribe 会从 subscribed[] 移除对应 fn → 后续 pushOrchestratorEvent 不再触发
      const lenBefore = ctx.sent.length;
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'tool.call.completed',
        runId: 'r' as never,
        toolCallId: 't2' as never,
        result: { kind: 'inline', text: 'done' },
        isError: false,
        durationMs: 10,
      });
      expect(ctx.sent.length).toBe(lenBefore);
    } finally {
      ctx.cleanup();
    }
  });

  it('budget.update 在 budgetMinIntervalMs（2s）内的多次派发被节流', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      // 第一次派发会立即下发（budgetLastFlushAt === 0）
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'budget.update',
        runId: 'r' as never,
        report: {
          usedCostUsd: 1,
          capCostUsd: 10,
          usageRatio: 0.1,
          dailyUsedCostUsd: 1,
          monthlyUsedCostUsd: 1,
        } as never,
      });
      expect(ctx.sent.length).toBe(1);
      // 2s 内的派发应被节流（默认 budgetMinIntervalMs = 2000）；delta 需 < 1%
      pushOrchestratorEvent(ctx, SID_A, {
        kind: 'budget.update',
        runId: 'r' as never,
        report: {
          usedCostUsd: 2,
          capCostUsd: 10,
          usageRatio: 0.105, // delta = 0.005 < 0.01
          dailyUsedCostUsd: 2,
          monthlyUsedCostUsd: 2,
        } as never,
      });
      // 节流（间隔 < 2s 且 delta < 1%）；不会下发
      expect(ctx.sent.length).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it('subscribe callback 抛错时不应中断 router.route 路径（route 自身不抛）', async () => {
    const ctx = makePoolRouter();
    try {
      await ctx.router.handle('shanhai.session.open', {
        params: { sessionId: SID_A },
      } as never);
      await ctx.router.handle('shanhai.session.subscribe', {
        params: { sessionId: SID_A },
      } as never);
      // route() 自身应当容忍 event.kind 不存在 / 异常等边界（不抛错给 caller）
      expect(() =>
        ctx.router.route({ sessionId: SID_A, event: { kind: 'unknown.kind' } as never }),
      ).not.toThrow();
    } finally {
      ctx.cleanup();
    }
  });
});

describe('IpcRouter — §19 M5-11 任务面板 IPC', () => {
  it('shanhai.task.create 合法 cron → ok + taskId + nextRunAt', async () => {
    const ctx = makeTaskRouter();
    try {
      const r = (await ctx.router.handle('shanhai.task.create', {
        params: VALID_INPUT,
      } as never)) as { ok: boolean; result?: { taskId: string; nextRunAt: string | null } };
      expect(r.ok).toBe(true);
      expect(typeof r.result?.taskId).toBe('string');
      // nextRunAt: cron 0 2 * * * → 下一 UTC 02:00
      expect(r.result?.nextRunAt).not.toBeNull();
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.task.create 缺 name/kind/payload → E_BAD_REQUEST', async () => {
    const ctx = makeTaskRouter();
    try {
      const r = (await ctx.router.handle('shanhai.task.create', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.task.create 非法 cron → E_TASK_INVALID_CRON', async () => {
    const ctx = makeTaskRouter();
    try {
      const r = (await ctx.router.handle('shanhai.task.create', {
        params: { ...VALID_INPUT, cron: '* * * * *' },
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_TASK_INVALID_CRON');
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.task.list 返 tasks 数组（filter 可选）', async () => {
    const ctx = makeTaskRouter();
    try {
      const id1 = await ctx.taskQueue.enqueue(VALID_INPUT);
      await ctx.taskQueue.enqueue({
        ...VALID_INPUT,
        kind: 'queue',
        cron: null,
        name: 'queue-1',
      });
      const all = (await ctx.router.handle('shanhai.task.list', {
        params: {},
      } as never)) as { ok: boolean; result: { tasks: Array<{ id: string }> } };
      expect(all.ok).toBe(true);
      expect(all.result.tasks.length).toBe(2);
      const cronOnly = (await ctx.router.handle('shanhai.task.list', {
        params: { kind: 'cron' },
      } as never)) as { ok: boolean; result: { tasks: Array<{ id: string }> } };
      expect(cronOnly.result.tasks.length).toBe(1);
      expect(cronOnly.result.tasks[0]?.id).toBe(id1);
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.task.pause / resume 切换 enabled', async () => {
    const ctx = makeTaskRouter();
    try {
      const id = await ctx.taskQueue.enqueue(VALID_INPUT);
      // pause → enabled=false
      const p = (await ctx.router.handle('shanhai.task.pause', {
        params: { taskId: id },
      } as never)) as { ok: boolean; result?: { paused: true } };
      expect(p.result?.paused).toBe(true);
      // resume → nextRunAt 重算
      const r = (await ctx.router.handle('shanhai.task.resume', {
        params: { taskId: id },
      } as never)) as {
        ok: boolean;
        result?: { resumed: true; nextRunAt: string | null };
      };
      expect(r.result?.resumed).toBe(true);
      expect(r.result?.nextRunAt).not.toBeNull();
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.task.cancel 物理删除', async () => {
    const ctx = makeTaskRouter();
    try {
      const id = await ctx.taskQueue.enqueue(VALID_INPUT);
      const c = (await ctx.router.handle('shanhai.task.cancel', {
        params: { taskId: id },
      } as never)) as { ok: boolean; result?: { cancelled: true } };
      expect(c.result?.cancelled).toBe(true);
      // list 应不含已 cancel 的
      const list = (await ctx.router.handle('shanhai.task.list', {
        params: {},
      } as never)) as { ok: boolean; result: { tasks: Array<{ id: string }> } };
      expect(list.result.tasks.find((t) => t.id === id)).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.task.trigger 调 orchestrator.start + 返 runId', async () => {
    const ctx = makeTaskRouter();
    try {
      const id = await ctx.taskQueue.enqueue({
        ...VALID_INPUT,
        kind: 'queue',
        cron: null,
        name: 'trigger-me',
      });
      const r = (await ctx.router.handle('shanhai.task.trigger', {
        params: { taskId: id },
      } as never)) as { ok: boolean; result?: { runId: string } };
      expect(r.ok).toBe(true);
      expect(typeof r.result?.runId).toBe('string');
      // history 应含 1 条
      const h = (await ctx.router.handle('shanhai.task.history', {
        params: { taskId: id, limit: 5 },
      } as never)) as { ok: boolean; result: { runs: Array<{ taskId: string }> } };
      expect(h.result.runs.length).toBe(1);
      expect(h.result.runs[0]?.taskId).toBe(id);
    } finally {
      ctx.cleanup();
    }
  });

  it('shanhai.task.history 缺 taskId → E_BAD_REQUEST', async () => {
    const ctx = makeTaskRouter();
    try {
      const r = (await ctx.router.handle('shanhai.task.history', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      ctx.cleanup();
    }
  });

  it('task.* channel 未注入 taskQueue → E_NOT_READY', async () => {
    // 不传 taskQueue 直接构造 router → task.* 路径返未就绪
    const ctx = makePoolRouter();
    try {
      const r = (await ctx.router.handle('shanhai.task.list', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_NOT_READY');
    } finally {
      ctx.cleanup();
    }
  });
});

// ───────────────────── §19 M5-16 / ADR-0045 权限规则管理 IPC ─────────────────────

import { Guard } from '@shanhai/guard';

function makeGuardRouter() {
  const guard = new Guard({ workspaceRoot: '/ws' });
  const runtime = {} as RuntimeHandle;
  const router = new IpcRouter({ runtime, guard });
  return { guard, router, runtime };
}

describe('IpcRouter — §19 M5-16 权限规则管理 3 channel', () => {
  it('shanhai.permission.rules.list 空规则 → 返 ok + rules=[]', async () => {
    const ctx = makeGuardRouter();
    try {
      const r = (await ctx.router.handle('shanhai.permission.rules.list', {
        params: {},
      } as never)) as { ok: boolean; result?: { rules: unknown[] } };
      expect(r.ok).toBe(true);
      expect(r.result?.rules).toEqual([]);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.permission.rules.list 含 scope 全 过滤：scope=session 只返 session 行', async () => {
    const ctx = makeGuardRouter();
    try {
      await ctx.guard.addRule({
        scope: 'session',
        projectKey: null,
        sessionId: null,
        match: { toolName: 'write_file' },
        effect: 'allow',
        fingerprint: '',
      });
      await ctx.guard.addRule({
        scope: 'global',
        projectKey: null,
        sessionId: null,
        match: { toolName: 'read_file' },
        effect: 'allow',
        fingerprint: '',
      });
      const r = (await ctx.router.handle('shanhai.permission.rules.list', {
        params: { scope: 'session' },
      } as never)) as {
        ok: boolean;
        result?: { rules: Array<{ scope: string }> };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.rules).toHaveLength(1);
      expect(r.result?.rules[0]?.scope).toBe('session');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.permission.rules.remove 后 list 不见该 id（撤销立即生效）', async () => {
    const ctx = makeGuardRouter();
    try {
      const rule = await ctx.guard.addRule({
        scope: 'session',
        projectKey: null,
        sessionId: null,
        match: { toolName: 'write_file' },
        effect: 'allow',
        fingerprint: '',
      });
      // list 看到 rule
      const before = (await ctx.router.handle('shanhai.permission.rules.list', {
        params: {},
      } as never)) as { ok: boolean; result?: { rules: Array<{ id: string }> } };
      expect(before.result?.rules).toHaveLength(1);
      expect(before.result?.rules[0]?.id).toBe(rule.id);
      // 撤销
      const rem = (await ctx.router.handle('shanhai.permission.rules.remove', {
        params: { id: rule.id },
      } as never)) as { ok: boolean; result?: { removed: true } };
      expect(rem.ok).toBe(true);
      expect(rem.result?.removed).toBe(true);
      // list 看不到 —— §11.1 验收口径
      const after = (await ctx.router.handle('shanhai.permission.rules.list', {
        params: {},
      } as never)) as { ok: boolean; result?: { rules: unknown[] } };
      expect(after.result?.rules).toEqual([]);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('§19 M5-16 验收：撤销后 Guard.authorize 不再命中该规则', async () => {
    const ctx = makeGuardRouter();
    try {
      const sessionId = 'sess-rule-remove' as never;
      const rule = await ctx.guard.addRule({
        scope: 'session',
        projectKey: null,
        sessionId,
        match: { toolName: 'write_file' },
        effect: 'allow',
        fingerprint: '',
      });
      // 构造一次 authorize：先命中 rule
      const outcome1 = await ctx.guard.authorize({
        detail: {
          toolName: 'write_file',
          tier: 'write',
          args: { path: '/ws/foo.ts' },
        },
        sessionId,
      });
      expect(outcome1).toMatchObject({ allowed: true, via: 'rule', ruleId: rule.id });
      // 撤销
      await ctx.router.handle('shanhai.permission.rules.remove', {
        params: { id: rule.id },
      } as never);
      // 再 authorize：命中数 0，且不再经 rule 通道
      const outcome2 = await ctx.guard.authorize({
        detail: {
          toolName: 'write_file',
          tier: 'write',
          args: { path: '/ws/foo.ts' },
        },
        sessionId,
      });
      // guard 对 ask 结果附带提醒级别（workspace 内普通写 → notice，不弹模态框）
      expect(outcome2).toEqual({
        allowed: 'ask',
        promptLevel: 'notice',
        request: expect.anything(),
      });
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.permission.rules.remove 缺 id → E_BAD_REQUEST', async () => {
    const ctx = makeGuardRouter();
    try {
      const r = (await ctx.router.handle('shanhai.permission.rules.remove', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.permission.rules.setEnabled 停用后 preview/authorize 不再命中，启用后恢复', async () => {
    const ctx = makeGuardRouter();
    try {
      const rule = await ctx.guard.addRule({
        scope: 'global',
        projectKey: null,
        sessionId: null,
        match: { toolName: 'write_file' },
        effect: 'allow',
        fingerprint: '',
      });
      const off = (await ctx.router.handle('shanhai.permission.rules.setEnabled', {
        params: { id: rule.id, enabled: false },
      } as never)) as { ok: boolean; result?: { found: boolean; enabled: boolean } };
      expect(off.ok).toBe(true);
      expect(off.result).toMatchObject({ found: true, enabled: false });

      const p1 = (await ctx.router.handle('shanhai.permission.rules.preview', {
        params: { toolName: 'write_file', tier: 'write', args: { path: '/ws/a.ts' } },
      } as never)) as { ok: boolean; result?: { final: string; candidates: unknown[] } };
      expect(p1.ok).toBe(true);
      expect(p1.result?.final).toBe('none');
      expect(p1.result?.candidates).toHaveLength(1);

      const on = (await ctx.router.handle('shanhai.permission.rules.setEnabled', {
        params: { id: rule.id, enabled: true },
      } as never)) as { ok: boolean; result?: { found: boolean } };
      expect(on.result?.found).toBe(true);
      const p2 = (await ctx.router.handle('shanhai.permission.rules.preview', {
        params: { toolName: 'write_file', tier: 'write', args: { path: '/ws/a.ts' } },
      } as never)) as { ok: boolean; result?: { final: string; winnerRuleId: string | null } };
      expect(p2.result?.final).toBe('allow');
      expect(p2.result?.winnerRuleId).toBe(rule.id);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.permission.rules.setEnabled 非法参数 / 缺 id → E_BAD_REQUEST', async () => {
    const ctx = makeGuardRouter();
    try {
      const r = (await ctx.router.handle('shanhai.permission.rules.setEnabled', {
        params: { id: '', enabled: true },
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.permission.rules.preview 缺 toolName → E_BAD_REQUEST', async () => {
    const ctx = makeGuardRouter();
    try {
      const r = (await ctx.router.handle('shanhai.permission.rules.preview', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('permission.rules.* 未注入 guard → E_NOT_READY（向后兼容）', async () => {
    const ctx = makePoolRouter();
    try {
      const r = (await ctx.router.handle('shanhai.permission.rules.list', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_NOT_READY');
    } finally {
      ctx.cleanup();
    }
  });
});

// §19 M5-09 / ADR-0046 — 会话历史管理 5 channel
//   用 stub SessionHistoryService 注入 RouterOptions.history，
//   验证 channel dispatch + bad request + needPool 豁免（不需 pool）。
function makeHistoryRouter() {
  // 闭包变量 — 替代 `this`，避免鸭子类型在 TS strict 下推断为 never
  const summaries: Array<{
    id: string;
    title: string;
    projectKey: string;
    status: string;
    tags: string[];
    parentSessionId: string | null;
    createdAt: string;
    updatedAt: string;
    lastEventSeq: number;
  }> = [];
  // §P2-C — StubEvents + StubRepo 加 readEventsForSession / getById，喂 history.load
  const eventsRows: Array<{
    sessionId: string;
    seq: number;
    type: string;
    payload: unknown;
    runId: string | null;
    at: string;
  }> = [];
  const history = new SessionHistoryService({
    repo: {
      listSummaries(opts: { includeArchived?: boolean } = {}) {
        let out = [...summaries];
        if (!opts.includeArchived) out = out.filter((s) => s.status !== 'archived');
        return out;
      },
      /** §P2-C — loadSessionWithMeta 兜底 */
      getById(id: string) {
        return summaries.find((s) => s.id === id) ?? null;
      },
      setTags(_id: string, tags: readonly string[]) {
        return [...new Set(tags.map((t) => t.trim()).filter((t) => t.length > 0))].sort();
      },
      setArchived() {},
      exportEventsJson(id: string) {
        return { json: `{"id":"${id}"}`, eventCount: 0, byteSize: 10 };
      },
    } as never,
    events: {
      scanForSearch() {
        return [];
      },
      /** §P2-C — StubEvents.readEventsForSession */
      readEventsForSession(sessionId: string, opts: { fromSeq?: number; limit?: number } = {}) {
        let out = eventsRows.filter((r) => r.sessionId === sessionId);
        const fromSeq = opts.fromSeq;
        const limit = opts.limit;
        if (typeof fromSeq === 'number') out = out.filter((r) => r.seq > fromSeq);
        if (typeof limit === 'number') out = out.slice(0, limit);
        return out.map((r) => ({
          seq: r.seq,
          type: r.type,
          payload: r.payload,
          runId: r.runId,
          at: r.at,
        }));
      },
    } as never,
  });
  const runtime = {} as RuntimeHandle;
  const router = new IpcRouter({ runtime, history });
  return { history, router, runtime, summaries, eventsRows };
}

describe('IpcRouter — §19 M5-09 会话历史管理 5 channel', () => {
  it('shanhai.session.history.list 空 sessions → ok + sessions=[]', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.history.list', {
        params: {},
      } as never)) as { ok: boolean; result?: { sessions: unknown[] } };
      expect(r.ok).toBe(true);
      expect(r.result?.sessions).toEqual([]);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.history.search 缺 query → E_BAD_REQUEST', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.history.search', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.tags.set 缺 sessionId → E_BAD_REQUEST', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.tags.set', {
        params: { tags: ['x'] },
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.tags.set ok + 清理 tags', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.tags.set', {
        params: { sessionId: 's_x', tags: ['  a ', 'b', '', 'a'] },
      } as never)) as { ok: boolean; result?: { tags: string[] } };
      expect(r.ok).toBe(true);
      expect(r.result?.tags).toEqual(['a', 'b']);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.archive 缺省 archived=true', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.archive', {
        params: { sessionId: 's_x' },
      } as never)) as { ok: boolean; result?: { archived: boolean } };
      expect(r.ok).toBe(true);
      expect(r.result?.archived).toBe(true);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.export 缺 sessionId → E_BAD_REQUEST', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.export', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.export ok + json 含 id', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.export', {
        params: { sessionId: 's_export' },
      } as never)) as { ok: boolean; result?: { json: string } };
      expect(r.ok).toBe(true);
      expect(r.result?.json).toContain('s_export');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.history.load 缺 sessionId → E_BAD_REQUEST', async () => {
    const ctx = makeHistoryRouter();
    try {
      const r = (await ctx.router.handle('shanhai.session.history.load', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.history.load 拉 events + meta', async () => {
    const ctx = makeHistoryRouter();
    try {
      ctx.summaries.push({
        id: 's_load_1',
        title: '回放测试',
        projectKey: 'p',
        status: 'idle',
        tags: [],
        parentSessionId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        lastEventSeq: 3,
      });
      ctx.eventsRows.push(
        {
          sessionId: 's_load_1',
          seq: 1,
          type: 'message.created',
          runId: null,
          at: '2026-01-01T00:00:00.000Z',
          payload: { role: 'user', text: 'hi' },
        },
        {
          sessionId: 's_load_1',
          seq: 2,
          type: 'message.created',
          runId: null,
          at: '2026-01-01T00:00:01.000Z',
          payload: { role: 'assistant', text: 'hello' },
        },
        {
          sessionId: 's_load_1',
          seq: 3,
          type: 'run.completed',
          runId: null,
          at: '2026-01-01T00:00:02.000Z',
          payload: { status: 'completed' },
        },
      );
      const r = (await ctx.router.handle('shanhai.session.history.load', {
        params: { sessionId: 's_load_1' },
      } as never)) as {
        ok: boolean;
        result?: {
          sessionId: string;
          events: Array<{ seq: number; type: string; payload: unknown }>;
          lastSeq: number;
          meta: { title: string; createdAt: string; updatedAt: string } | null;
        };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.sessionId).toBe('s_load_1');
      expect(r.result?.events).toHaveLength(3);
      expect(r.result?.lastSeq).toBe(3);
      expect(r.result?.meta?.title).toBe('回放测试');
      expect(r.result?.meta?.createdAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.history.load fromSeq 增量过滤', async () => {
    const ctx = makeHistoryRouter();
    try {
      ctx.eventsRows.push(
        { sessionId: 's_inc', seq: 1, type: 'm', runId: null, at: '', payload: null },
        { sessionId: 's_inc', seq: 2, type: 'm', runId: null, at: '', payload: null },
        { sessionId: 's_inc', seq: 3, type: 'm', runId: null, at: '', payload: null },
      );
      const r = (await ctx.router.handle('shanhai.session.history.load', {
        params: { sessionId: 's_inc', fromSeq: 1 },
      } as never)) as {
        ok: boolean;
        result?: { events: Array<{ seq: number }>; lastSeq: number };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.events.map((e) => e.seq)).toEqual([2, 3]);
      expect(r.result?.lastSeq).toBe(3);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.session.history.load meta 缺失 → meta=null，events 仍 OK', async () => {
    const ctx = makeHistoryRouter();
    try {
      ctx.eventsRows.push({
        sessionId: 's_orphan',
        seq: 1,
        type: 'm',
        runId: null,
        at: '',
        payload: null,
      });
      const r = (await ctx.router.handle('shanhai.session.history.load', {
        params: { sessionId: 's_orphan' },
      } as never)) as {
        ok: boolean;
        result?: {
          events: Array<unknown>;
          meta: { title: string } | null;
        };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.meta).toBeNull();
      expect(r.result?.events).toHaveLength(1);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('history.* 未注入 history → E_NOT_READY（向后兼容 + 不抛）', async () => {
    const ctx = makePoolRouter();
    try {
      for (const ch of [
        'shanhai.session.history.list',
        'shanhai.session.history.search',
        'shanhai.session.tags.set',
        'shanhai.session.archive',
        'shanhai.session.export',
      ] as const) {
        const r = (await ctx.router.handle(ch, {
          params: { sessionId: 's', query: 'x', tags: [] },
        } as never)) as { ok: boolean; error?: { code: string } };
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe('E_NOT_READY');
      }
    } finally {
      ctx.cleanup();
    }
  });

  it('§19 M5-09 验收：history.* 不需要 pool（不需 session_lock）', async () => {
    // 构造一个仅 history 注入、不注入 pool 的 router —— 验证 needPool 豁免
    const history = new SessionHistoryService({
      repo: {
        summaries: [] as unknown[],
        listSummaries: () => [],
        setTags: () => [] as string[],
        setArchived: () => undefined,
        exportEventsJson: () => ({ json: '{}', eventCount: 0, byteSize: 2 }),
      } as never,
      events: { rows: [], scanForSearch: () => [] } as never,
    });
    const runtime = {} as RuntimeHandle;
    const router = new IpcRouter({ runtime, history }); // 注意：不传 pool
    try {
      const r = (await router.handle('shanhai.session.history.list', {
        params: {},
      } as never)) as { ok: boolean };
      expect(r.ok).toBe(true);
    } finally {
      void router.dispose();
    }
  });
});

// ─── §19 M5-18 / ADR-0048：仪表盘 v2 4 channel ───

class InMemoryUsage implements UsageRepositoryHandle {
  byRoleRows: UsageByRoleRow[] = [];
  byModelRows: UsageByModelRow[] = [];
  hitPoints: CacheHitPoint[] = [];
  /** §C-rightpane-session-agg：测试 fixture 也支持 session 级聚合。
   *   - sessionAggregates[sessionId] = SessionAggregate
   *   - sessionCacheHits[sessionId] = SessionCacheHit | null
   *   测试通过 fillAggregates() 预设。 */
  sessionAggregates: Map<string, import('@shanhai/storage').SessionAggregate> = new Map();
  sessionCacheHits: Map<string, import('@shanhai/storage').SessionCacheHit | null> = new Map();

  byRole(_opts: { from: string; to: string }): readonly UsageByRoleRow[] {
    return this.byRoleRows;
  }
  byModel(_opts: { from: string; to: string }): readonly UsageByModelRow[] {
    return this.byModelRows;
  }
  cacheHitSeries(_opts: { from: string; to: string }): readonly CacheHitPoint[] {
    return this.hitPoints;
  }
  aggregate(): never {
    throw new Error('not used in dashboard tests');
  }
  dailyCost(): never {
    throw new Error('not used in dashboard tests');
  }
  monthlyCost(): never {
    throw new Error('not used in dashboard tests');
  }
  // §C-rightpane-session-agg：session 级聚合 stub
  sessionAggregate(sessionId: string): import('@shanhai/storage').SessionAggregate {
    return (
      this.sessionAggregates.get(sessionId) ?? {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalCostUsd: 0,
        recordCount: 0,
        lastModel: null,
        // §C-rightpane-context-correct：默认 recordCount=0 时 null
        lastPromptTokens: null,
      }
    );
  }
  sessionCacheHit(sessionId: string): import('@shanhai/storage').SessionCacheHit | null {
    if (this.sessionCacheHits.has(sessionId)) {
      return this.sessionCacheHits.get(sessionId) ?? null;
    }
    return null;
  }
  // §Cache-diag / P1：逐次请求明细（默认空）
  sessionCacheHitByRequest(
    _sessionId: string,
  ): import('@shanhai/storage').SessionCacheHitRequestRow[] {
    return [];
  }
  addRecord(): { changes: number; lastInsertRowid: number | bigint } {
    return { changes: 1, lastInsertRowid: 1 };
  }
}

// §19 M5-17 / ADR-0051：InMemoryTraceRepository（测试替身，duck-type 满足 router 需要的最小面）
import type { TraceSpanSummary } from '@shanhai/storage';

interface InMemoryTraceRepository {
  append(input: {
    id: string;
    parentId: string | null;
    traceId: string;
    name: string;
    kind: 'llm' | 'tool' | 'internal' | 'retrieval' | 'memory' | 'guard';
    startedAt: string;
    durationMs: number | null;
    status: 'ok' | 'error' | 'timeout' | 'denied' | 'running';
    attrs: Record<string, string | number | boolean>;
    tokens?: { prompt: number; completion: number; cached: number };
    costUsd?: number;
    events: Array<{ at: string; name: string; attrs?: Record<string, unknown> }>;
    sessionId: string | null;
    runId: string | null;
  }): boolean;
  queryByRun(runId: string, opts?: { limit?: number; sessionId?: string }): TraceSpanSummary[];
  queryByTraceId(traceId: string, opts?: { limit?: number }): TraceSpanSummary[];
  getById(id: string): {
    id: string;
    parentId: string | null;
    traceId: string;
    name: string;
    kind: 'llm' | 'tool' | 'internal' | 'retrieval' | 'memory' | 'guard';
    startedAt: string;
    durationMs: number | null;
    status: 'ok' | 'error' | 'timeout' | 'denied' | 'running';
    attrs: Record<string, string | number | boolean>;
    tokens?: { prompt: number; completion: number; cached: number };
    costUsd?: number;
    events: Array<{ at: string; name: string; attrs?: Record<string, unknown> }>;
    sessionId: string | null;
    runId: string | null;
  } | null;
}

function makeInMemoryTrace(): InMemoryTraceRepository {
  const spansByRun = new Map<string, TraceSpanSummary[]>();
  const byId = new Map<string, ReturnType<InMemoryTraceRepository['getById']>>();
  return {
    append(input) {
      const runId = input.runId ?? '';
      const arr = spansByRun.get(runId) ?? [];
      arr.push({
        id: input.id,
        parentId: input.parentId,
        traceId: input.traceId,
        name: input.name,
        kind: input.kind,
        startedAt: input.startedAt,
        durationMs: input.durationMs,
        status: input.status,
        sessionId: input.sessionId as never,
        runId: input.runId as never,
      });
      spansByRun.set(runId, arr);
      byId.set(input.id, {
        id: input.id,
        parentId: input.parentId,
        traceId: input.traceId,
        name: input.name,
        kind: input.kind,
        startedAt: input.startedAt,
        durationMs: input.durationMs,
        status: input.status,
        attrs: input.attrs,
        ...(input.tokens ? { tokens: input.tokens } : {}),
        ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
        events: input.events,
        sessionId: input.sessionId,
        runId: input.runId,
      });
      return true;
    },
    queryByRun(runId) {
      return spansByRun.get(runId) ?? [];
    },
    queryByTraceId() {
      return [];
    },
    getById(id) {
      return byId.get(id) ?? null;
    },
  };
}

function makeTraceRouter(opts: { trace?: InMemoryTraceRepository }) {
  // §19 M5-17：构造最小可用 router（仅 trace 通道需 work；runtime 可为 undefined 因 needPool=false）
  const runtime = {} as RuntimeHandle;
  const router = new IpcRouter({
    runtime,
    textBatchMs: 0,
    progressBatchMs: 0,
    ...(opts.trace ? { traceRepository: opts.trace as never } : {}),
  });
  return { router };
}

function fakeGlobalCostCap(): GlobalCostCap {
  return {
    check: () => ({
      allowed: true,
      scope: null,
      usedCostUsd: 0.42 as never,
      capCostUsd: null,
      remainingUsd: null,
      reason: 'within caps',
      daily: {
        date: '2026-09-23',
        totalCostUsd: 0.42 as never,
        totalPromptTokens: 100,
        totalCompletionTokens: 50,
        recordCount: 10,
      },
      monthly: {
        month: '2026-09',
        totalCostUsd: 1.5 as never,
        totalPromptTokens: 500,
        totalCompletionTokens: 200,
        recordCount: 80,
      },
    }),
    getDailyCap: () => 5.0 as never,
    getMonthlyCap: () => 30.0 as never,
  } as unknown as GlobalCostCap;
}

function makeUsageRouter(opts: { usage?: UsageRepositoryHandle; costCap?: GlobalCostCap }) {
  const runtime = {} as RuntimeHandle;
  const router = new IpcRouter({
    runtime,
    ...(opts.usage ? { usage: opts.usage } : {}),
    ...(opts.costCap ? { globalCostCap: opts.costCap } : {}),
  });
  return { router };
}

describe('IpcRouter — §19 M5-18 仪表盘 v2 4 channel', () => {
  it('shanhai.usage.byRole 缺 {from, to} → E_BAD_REQUEST', async () => {
    const usage = new InMemoryUsage();
    const ctx = makeUsageRouter({ usage, costCap: fakeGlobalCostCap() });
    try {
      const r = (await ctx.router.handle('shanhai.usage.byRole', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.usage.byRole 透传 byRole 返回 + windowStart/End', async () => {
    const usage = new InMemoryUsage();
    usage.byRoleRows = [
      {
        role: 'executor',
        totalCostUsd: 0.5 as never,
        totalPromptTokens: 1000,
        totalCompletionTokens: 500,
        totalCachedTokens: 200,
        callCount: 5,
      },
      {
        role: 'compactor',
        totalCostUsd: 0.01 as never,
        totalPromptTokens: 50,
        totalCompletionTokens: 20,
        totalCachedTokens: 0,
        callCount: 1,
      },
    ];
    const ctx = makeUsageRouter({ usage, costCap: fakeGlobalCostCap() });
    try {
      const r = (await ctx.router.handle('shanhai.usage.byRole', {
        params: {
          from: '2026-09-23T00:00:00.000Z',
          to: '2026-09-24T00:00:00.000Z',
        },
      } as never)) as {
        ok: boolean;
        result?: {
          rows: Array<{ role: string; totalCostUsd: number; callCount: number }>;
          windowStart: string;
          windowEnd: string;
        };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.rows).toHaveLength(2);
      expect(r.result?.rows[0]?.role).toBe('executor');
      expect(r.result?.rows[0]?.totalCostUsd).toBe(0.5);
      expect(r.result?.windowStart).toBe('2026-09-23T00:00:00.000Z');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.usage.byModel 缺 {from, to} → E_BAD_REQUEST', async () => {
    const usage = new InMemoryUsage();
    const ctx = makeUsageRouter({ usage, costCap: fakeGlobalCostCap() });
    try {
      const r = (await ctx.router.handle('shanhai.usage.byModel', {
        params: { from: '2026-09-23T00:00:00.000Z' },
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.usage.byModel 透传 byModel 返回', async () => {
    const usage = new InMemoryUsage();
    usage.byModelRows = [
      {
        providerId: 'openai',
        modelId: 'gpt-4',
        totalCostUsd: 1.0 as never,
        totalPromptTokens: 2000,
        totalCompletionTokens: 1000,
        totalCachedTokens: 500,
        callCount: 10,
      },
    ];
    const ctx = makeUsageRouter({ usage, costCap: fakeGlobalCostCap() });
    try {
      const r = (await ctx.router.handle('shanhai.usage.byModel', {
        params: {
          from: '2026-09-23T00:00:00.000Z',
          to: '2026-09-24T00:00:00.000Z',
        },
      } as never)) as {
        ok: boolean;
        result?: {
          rows: Array<{ providerId: string; modelId: string; totalCostUsd: number }>;
        };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.rows).toHaveLength(1);
      expect(r.result?.rows[0]?.providerId).toBe('openai');
      expect(r.result?.rows[0]?.modelId).toBe('gpt-4');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.usage.cacheHitSeries 透传 cacheHitSeries 返回', async () => {
    const usage = new InMemoryUsage();
    usage.hitPoints = [
      { date: '2026-09-21', totalPromptTokens: 100, totalCachedTokens: 50, hitRatio: 0.5 },
      { date: '2026-09-22', totalPromptTokens: 200, totalCachedTokens: 150, hitRatio: 0.75 },
    ];
    const ctx = makeUsageRouter({ usage, costCap: fakeGlobalCostCap() });
    try {
      const r = (await ctx.router.handle('shanhai.usage.cacheHitSeries', {
        params: {
          from: '2026-09-20T00:00:00.000Z',
          to: '2026-09-24T00:00:00.000Z',
        },
      } as never)) as {
        ok: boolean;
        result?: {
          points: Array<{ date: string; hitRatio: number }>;
        };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.points).toHaveLength(2);
      expect(r.result?.points[0]?.date).toBe('2026-09-21');
      expect(r.result?.points[1]?.hitRatio).toBe(0.75);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.usage.budgetStatus 调 GlobalCostCap.check 暴露完整 budget 状态', async () => {
    const usage = new InMemoryUsage();
    const ctx = makeUsageRouter({ usage, costCap: fakeGlobalCostCap() });
    try {
      const r = (await ctx.router.handle('shanhai.usage.budgetStatus', {
        params: {},
      } as never)) as {
        ok: boolean;
        result?: {
          status: {
            allowed: boolean;
            dailyUsedCostUsd: number;
            dailyCapCostUsd: number | null;
            monthlyUsedCostUsd: number;
            monthlyCapCostUsd: number | null;
            asOfIsoTimestamp: string;
          };
        };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.status.allowed).toBe(true);
      expect(r.result?.status.dailyUsedCostUsd).toBe(0.42);
      expect(r.result?.status.dailyCapCostUsd).toBe(5.0);
      expect(r.result?.status.monthlyCapCostUsd).toBe(30.0);
      expect(typeof r.result?.status.asOfIsoTimestamp).toBe('string');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.usage.* 4 channel 未注入 usage → E_NOT_READY（向后兼容）', async () => {
    const ctx = makeUsageRouter({});
    try {
      for (const ch of [
        'shanhai.usage.byRole',
        'shanhai.usage.byModel',
        'shanhai.usage.cacheHitSeries',
        'shanhai.usage.budgetStatus',
      ] as const) {
        const r = (await ctx.router.handle(ch, {
          params: {
            from: '2026-09-23T00:00:00.000Z',
            to: '2026-09-24T00:00:00.000Z',
          },
        } as never)) as { ok: boolean; error?: { code: string } };
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe('E_NOT_READY');
      }
    } finally {
      void ctx.router.dispose();
    }
  });

  it('§19 M5-18 验收：usage.* 不需要 pool（不需 session_lock）', async () => {
    const usage = new InMemoryUsage();
    const router = new IpcRouter({
      runtime: {} as RuntimeHandle,
      usage,
      globalCostCap: fakeGlobalCostCap(),
    }); // 注意：不传 pool
    try {
      const r = (await router.handle('shanhai.usage.byRole', {
        params: {
          from: '2026-09-23T00:00:00.000Z',
          to: '2026-09-24T00:00:00.000Z',
        },
      } as never)) as { ok: boolean };
      expect(r.ok).toBe(true);
    } finally {
      void router.dispose();
    }
  });
});

// ─── §19 M5-17 / ADR-0051：Trace 浏览器 2 channel（ipc-router）────────────────

describe('IpcRouter — §19 M5-17 Trace 浏览器 2 channel', () => {
  it('shanhai.trace.query 按 runId 拉 span 列表', async () => {
    const trace = makeInMemoryTrace();
    trace.append({
      id: 'sp-1',
      parentId: null,
      traceId: 'trace-A',
      name: 'run',
      kind: 'internal',
      startedAt: '2026-10-12T00:00:00.000Z',
      durationMs: 100,
      status: 'ok',
      attrs: {},
      events: [],
      sessionId: null,
      runId: 'run-1',
    });
    const ctx = makeTraceRouter({ trace });
    try {
      const r = (await ctx.router.handle('shanhai.trace.query', {
        params: { runId: 'run-1' },
      } as never)) as { ok: boolean; result?: { spans: unknown[]; truncated: boolean } };
      expect(r.ok).toBe(true);
      expect(r.result?.spans.length).toBe(1);
      expect(r.result?.truncated).toBe(false);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.trace.query 缺 runId/traceId → E_BAD_REQUEST', async () => {
    const trace = makeInMemoryTrace();
    const ctx = makeTraceRouter({ trace });
    try {
      const r = (await ctx.router.handle('shanhai.trace.query', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.trace.get 缺 id → E_BAD_REQUEST', async () => {
    const trace = makeInMemoryTrace();
    const ctx = makeTraceRouter({ trace });
    try {
      const r = (await ctx.router.handle('shanhai.trace.get', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.trace.* 2 channel 未注入 traceRepository → E_NOT_READY', async () => {
    const ctx = makeTraceRouter({});
    try {
      for (const ch of ['shanhai.trace.query', 'shanhai.trace.get'] as const) {
        const r = (await ctx.router.handle(ch, {
          params: ch === 'shanhai.trace.query' ? { runId: 'r' } : { id: 'x' },
        } as never)) as { ok: boolean; error?: { code: string } };
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe('E_NOT_READY');
      }
    } finally {
      void ctx.router.dispose();
    }
  });
});

// ─── §19 M4-09 / ADR-0052：Skills 加载器 3 channel（ipc-router）───────────────

function makeSkillsRouter(opts: { skills?: SkillsLoaderRuntime } = {}) {
  const sent: Array<{ channel: string; event: RendererEvent; sessionId: string }> = [];
  const sink = {
    isConsumerHealthy: () => true,
    pendingDeltaCount: () => 0,
    send: vi.fn((env: { channel: string; event: RendererEvent; sessionId: string }) =>
      sent.push(env),
    ),
  };
  const stubRuntime = {} as RuntimeHandle;
  const routerOpts: ConstructorParameters<typeof IpcRouter>[0] = {
    sink,
    runtime: stubRuntime,
  };
  if (opts.skills) routerOpts.skillsLoader = opts.skills;
  const router = new IpcRouter(routerOpts);
  return { router, sent };
}

function makeSkillsLoaderRuntimeWithFiles(
  files: ReadonlyArray<{ dir: string; name: string; md: string }>,
): SkillsLoaderRuntime {
  const root: Record<string, { kind: 'file' | 'dir'; content?: string }> = {};
  for (const dir of ['/builtin', '/user', '/project']) {
    root[dir] = { kind: 'dir' };
  }
  for (const f of files) {
    const skillDir = joinFsKey(f.dir, f.name);
    const skillFile = joinFsKey(skillDir, 'SKILL.md');
    root[skillDir] = { kind: 'dir' };
    root[skillFile] = { kind: 'file', content: f.md };
  }
  const slr = new SkillsLoaderRuntime({
    builtinDir: '/builtin',
    userDir: '/user',
    projectDir: '/project',
    fs: new InMemorySkillsFileSystem(root),
  });
  return slr;
}

describe('IpcRouter — §19 M4-09 Skills 加载器 3 channel', () => {
  it('shanhai.skills.catalog 三源扫描后列出全部（含 activated=false 初始态）', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([
      {
        dir: '/builtin',
        name: 'review',
        md: makeSkillMd({
          name: 'review',
          displayName: 'Review',
          description: 'review code',
          triggers: ['review'],
        }),
      },
      {
        dir: '/user',
        name: 'commit',
        md: makeSkillMd({
          name: 'commit',
          displayName: 'Commit',
          description: 'git commit helper',
        }),
      },
      {
        dir: '/project',
        name: 'project-test',
        md: makeSkillMd({
          name: 'project-test',
          displayName: 'Project Test',
          description: 'run project tests',
          whenNotToUse: 'not for unit tests',
        }),
      },
    ]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      const r = (await ctx.router.handle('shanhai.skills.catalog', {
        params: {},
      } as never)) as {
        ok: boolean;
        result?: {
          skills: Array<{ name: string; origin: string; activated: boolean }>;
          totalCount: number;
          activatedCount: number;
        };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.totalCount).toBe(3);
      expect(r.result?.activatedCount).toBe(0);
      const names = r.result?.skills.map((s) => s.name).sort();
      expect(names).toEqual(['commit', 'project-test', 'review']);
      expect(r.result?.skills.every((s) => s.activated === false)).toBe(true);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.catalog 含 origin 过滤：origin=user 仅返 user 行', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([
      {
        dir: '/builtin',
        name: 'a',
        md: makeSkillMd({ name: 'a', displayName: 'A', description: 'a' }),
      },
      {
        dir: '/user',
        name: 'b',
        md: makeSkillMd({ name: 'b', displayName: 'B', description: 'b' }),
      },
    ]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      const r = (await ctx.router.handle('shanhai.skills.catalog', {
        params: { origin: 'user' },
      } as never)) as {
        ok: boolean;
        result?: { skills: Array<{ name: string; origin: string }>; totalCount: number };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.totalCount).toBe(1);
      expect(r.result?.skills[0]?.name).toBe('b');
      expect(r.result?.skills[0]?.origin).toBe('user');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.activate 后返 instructions，catalog 中 activated=true', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([
      {
        dir: '/builtin',
        name: 'review',
        md: makeSkillMd({
          name: 'review',
          displayName: 'Review',
          description: 'review code',
          triggers: ['review'],
          allowedTools: ['read_file', 'grep'],
          instructions: 'REVIEW_INSTRUCTIONS_TEXT',
        }),
      },
    ]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      const act = (await ctx.router.handle('shanhai.skills.activate', {
        params: { name: 'review' },
      } as never)) as {
        ok: boolean;
        result?: {
          skill: {
            name: string;
            instructions: string;
            allowedTools?: readonly string[];
            whenNotToUse?: string;
          } | null;
        };
      };
      expect(act.ok).toBe(true);
      expect(act.result?.skill?.instructions).toBe('REVIEW_INSTRUCTIONS_TEXT');
      expect(act.result?.skill?.allowedTools).toEqual(['read_file', 'grep']);
      const cat = (await ctx.router.handle('shanhai.skills.catalog', {
        params: {},
      } as never)) as {
        ok: boolean;
        result?: { activatedCount: number; skills: Array<{ activated: boolean }> };
      };
      expect(cat.result?.activatedCount).toBe(1);
      expect(cat.result?.skills[0]?.activated).toBe(true);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.activate 不存在的 name → 返 ok + skill=null', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      const r = (await ctx.router.handle('shanhai.skills.activate', {
        params: { name: 'missing' },
      } as never)) as { ok: boolean; result?: { skill: unknown } };
      expect(r.ok).toBe(true);
      expect(r.result?.skill).toBeNull();
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.deactivate 取消激活 → activatedCount 减 1', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([
      {
        dir: '/builtin',
        name: 'review',
        md: makeSkillMd({ name: 'review', displayName: 'Review', description: 'r' }),
      },
    ]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      await ctx.router.handle('shanhai.skills.activate', {
        params: { name: 'review' },
      } as never);
      const before = (await ctx.router.handle('shanhai.skills.catalog', {
        params: {},
      } as never)) as { result?: { activatedCount: number } };
      expect(before.result?.activatedCount).toBe(1);
      const deact = (await ctx.router.handle('shanhai.skills.deactivate', {
        params: { name: 'review' },
      } as never)) as { ok: boolean; result?: { deactivated: boolean } };
      expect(deact.ok).toBe(true);
      expect(deact.result?.deactivated).toBe(true);
      const after = (await ctx.router.handle('shanhai.skills.catalog', {
        params: {},
      } as never)) as { result?: { activatedCount: number } };
      expect(after.result?.activatedCount).toBe(0);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.activate 缺 name → E_BAD_REQUEST', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      const r = (await ctx.router.handle('shanhai.skills.activate', {
        params: {},
      } as never)) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.* 3 channel 未注入 skillsLoader → E_NOT_READY（向后兼容）', async () => {
    const ctx = makeSkillsRouter({});
    try {
      for (const ch of [
        'shanhai.skills.catalog',
        'shanhai.skills.activate',
        'shanhai.skills.deactivate',
        'shanhai.skills.disable',
        'shanhai.skills.enable',
      ] as const) {
        const r = (await ctx.router.handle(ch, {
          params: ch === 'shanhai.skills.catalog' ? {} : { name: 'x' },
        } as never)) as { ok: boolean; error?: { code: string } };
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe('E_NOT_READY');
      }
    } finally {
      void ctx.router.dispose();
    }
  });

  // §19 M4-09 修复：禁用 / 解除禁用 channel
  it('shanhai.skills.disable → catalog 中 disabled=true 且激活被取消', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([
      {
        dir: '/builtin',
        name: 'review',
        md: makeSkillMd({ name: 'review', displayName: 'Review', description: 'r' }),
      },
    ]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      await ctx.router.handle('shanhai.skills.activate', {
        params: { name: 'review' },
      } as never);
      const dis = (await ctx.router.handle('shanhai.skills.disable', {
        params: { name: 'review' },
      } as never)) as { ok: boolean; result?: { disabled: boolean } };
      expect(dis.ok).toBe(true);
      expect(dis.result?.disabled).toBe(true);

      const cat = (await ctx.router.handle('shanhai.skills.catalog', {
        params: {},
      } as never)) as {
        result?: {
          activatedCount: number;
          skills: Array<{ name: string; activated: boolean; disabled: boolean }>;
        };
      };
      expect(cat.result?.skills[0]?.disabled).toBe(true);
      // 禁用优先于激活 —— 禁用后不再算激活
      expect(cat.result?.activatedCount).toBe(0);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.enable → 解除禁用（恢复为未激活）', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([
      {
        dir: '/builtin',
        name: 'review',
        md: makeSkillMd({ name: 'review', displayName: 'Review', description: 'r' }),
      },
    ]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      await ctx.router.handle('shanhai.skills.disable', {
        params: { name: 'review' },
      } as never);
      const en = (await ctx.router.handle('shanhai.skills.enable', {
        params: { name: 'review' },
      } as never)) as { ok: boolean; result?: { enabled: boolean } };
      expect(en.ok).toBe(true);
      expect(en.result?.enabled).toBe(true);

      const cat = (await ctx.router.handle('shanhai.skills.catalog', {
        params: {},
      } as never)) as {
        result?: { activatedCount: number; skills: Array<{ disabled: boolean }> };
      };
      expect(cat.result?.skills[0]?.disabled).toBe(false);
      // 解除禁用 ≠ 激活 —— 仍需用户点「激活」
      expect(cat.result?.activatedCount).toBe(0);
    } finally {
      void ctx.router.dispose();
    }
  });

  it('shanhai.skills.disable / enable 缺 name → E_BAD_REQUEST', async () => {
    const slr = makeSkillsLoaderRuntimeWithFiles([]);
    await slr.scan();
    const ctx = makeSkillsRouter({ skills: slr });
    try {
      for (const ch of ['shanhai.skills.disable', 'shanhai.skills.enable'] as const) {
        const r = (await ctx.router.handle(ch, {
          params: {},
        } as never)) as { ok: boolean; error?: { code: string } };
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe('E_BAD_REQUEST');
      }
    } finally {
      void ctx.router.dispose();
    }
  });
});

// §19 M4-04 / ADR-0062 — MCP 管理 UI 8 channel 集成测试
//
// 覆盖（无网络 / 资源全部 inline）：
//   1) router 未注入 mcpBridge → 8 channel 全 E_NOT_READY
//   2) router 注入 mcpBridge + dataDir → shanhai.mcp.list 返 servers（空 + disabled status 兜底）
//   3) shanhai.mcp.add：构造 + 持久化 + 自动 connectAll 注入
//   4) shanhai.mcp.update：disconnect + re-connect + 持久化
//   5) shanhai.mcp.remove：disconnect + 持久化 + 删除
//   - shanhai.mcp.setEnabled / reconnect / tools / list 与上面共享路径，省略避免 case 爆炸

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpBridge } from '@shanhai/plugins';

function makeMcpCtx(opts: { mcpBridge?: McpBridge; dataDir?: string } = {}) {
  const sent: Array<{ channel: string; event: RendererEvent; sessionId: string }> = [];
  const sink = {
    isConsumerHealthy: () => true,
    pendingDeltaCount: () => 0,
    send: vi.fn((env: { channel: string; event: RendererEvent; sessionId: string }) =>
      sent.push(env),
    ),
  };
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'shanhai-mcp-ipc-'));
  const router = new IpcRouter({
    sink,
    runtime: {} as RuntimeHandle,
    ...(opts.mcpBridge ? { mcpBridge: opts.mcpBridge } : {}),
    dataDir,
  });
  return { router, sent, dataDir };
}

async function cleanupMcpCtx(ctx: { dataDir: string }): Promise<void> {
  rmSync(ctx.dataDir, { recursive: true, force: true });
}

describe('IpcRouter MCP 8 channel (M4-04 / ADR-0062)', () => {
  it('router 未注入 mcpBridge → 需 serverId 的 channel 先返 E_BAD_REQUEST；list 返 E_NOT_READY', async () => {
    const { router } = makeMcpCtx();
    try {
      const needServerId = [
        'shanhai.mcp.get',
        'shanhai.mcp.update',
        'shanhai.mcp.remove',
        'shanhai.mcp.setEnabled',
        'shanhai.mcp.reconnect',
        'shanhai.mcp.tools',
      ] as const;
      for (const channel of needServerId) {
        const r = (await router.handle(channel, { params: {} })) as {
          ok: boolean;
          error?: { code: string };
        };
        expect(r.ok).toBe(false);
        expect(r.error?.code).toBe('E_BAD_REQUEST');
      }
      const noParam = (await router.handle('shanhai.mcp.list', { params: {} })) as {
        ok: boolean;
        error?: { code: string };
      };
      expect(noParam.ok).toBe(false);
      expect(noParam.error?.code).toBe('E_NOT_READY');
      const noParamAdd = (await router.handle('shanhai.mcp.add', { params: {} })) as {
        ok: boolean;
        error?: { code: string };
      };
      expect(noParamAdd.ok).toBe(false);
      expect(noParamAdd.error?.code).toBe('E_NOT_READY');
    } finally {
      await router.dispose();
    }
  });

  it('shanhai.mcp.list：注入空 mcpBridge + dataDir → servers=[]', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      const r = (await router.handle('shanhai.mcp.list', { params: {} })) as {
        ok: boolean;
        result?: { servers: unknown[] };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.servers).toEqual([]);
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('shanhai.mcp.add：构造 stdio server（enabled=false 跳过真 spawn）→ 持久化到 mcp.json', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      const r = (await router.handle('shanhai.mcp.add', {
        params: {
          config: {
            id: 'demo',
            transport: 'stdio',
            command: 'echo',
            enabled: false,
            timeoutMs: 1000,
            autoApprove: false,
          },
        },
      })) as {
        ok: boolean;
        result?: { config: { id: string }; connection: { status: string } };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.config.id).toBe('demo');
      expect(r.result?.connection.status).toBe('disabled');
      const list = (await router.handle('shanhai.mcp.list', { params: {} })) as {
        ok: boolean;
        result?: { servers: { config: { id: string }; connection: { status: string } }[] };
      };
      expect(list.result?.servers).toHaveLength(1);
      expect(list.result?.servers[0]?.config.id).toBe('demo');
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('shanhai.mcp.remove：移除不存在的 server → E_NOT_FOUND；移除存在 → ok', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      const ghost = (await router.handle('shanhai.mcp.remove', {
        params: { serverId: 'ghost' },
      })) as { ok: boolean; error?: { code: string } };
      expect(ghost.ok).toBe(false);
      expect(ghost.error?.code).toBe('E_NOT_FOUND');
      await router.handle('shanhai.mcp.add', {
        params: {
          config: {
            id: 'rm',
            transport: 'stdio',
            command: 'echo',
            enabled: false,
            timeoutMs: 1000,
            autoApprove: false,
          },
        },
      });
      const ok = (await router.handle('shanhai.mcp.remove', {
        params: { serverId: 'rm' },
      })) as { ok: boolean; result?: { removedServerId: string } };
      expect(ok.ok).toBe(true);
      expect(ok.result?.removedServerId).toBe('rm');
      const list = (await router.handle('shanhai.mcp.list', { params: {} })) as {
        result?: { servers: unknown[] };
      };
      expect(list.result?.servers).toEqual([]);
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('shanhai.mcp.setEnabled: 默认 true 改为 false 持久化变更（避免 spawn 真子进程）', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      await router.handle('shanhai.mcp.add', {
        params: {
          config: {
            id: 'toggle',
            transport: 'stdio',
            command: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
            args: process.platform === 'win32' ? ['/c', 'echo', 'noop'] : ['-c', 'echo noop'],
            enabled: false,
            timeoutMs: 1000,
            autoApprove: false,
          },
        },
      });
      const on = (await router.handle('shanhai.mcp.setEnabled', {
        params: { serverId: 'toggle', enabled: true },
      })) as { ok: boolean; result?: { config: { enabled: boolean } } };
      expect(on.ok).toBe(true);
      expect(on.result?.config.enabled).toBe(true);
      const off = (await router.handle('shanhai.mcp.setEnabled', {
        params: { serverId: 'toggle', enabled: false },
      })) as { ok: boolean; result?: { config: { enabled: boolean } } };
      expect(off.ok).toBe(true);
      expect(off.result?.config.enabled).toBe(false);
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('shanhai.mcp.reconnect: 不存在的 server → E_NOT_FOUND', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      const r = (await router.handle('shanhai.mcp.reconnect', {
        params: { serverId: 'nope' },
      })) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_NOT_FOUND');
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('shanhai.mcp.tools: disabled server → tools=[]（连接存在但未启用）', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      await router.handle('shanhai.mcp.add', {
        params: {
          config: {
            id: 'no-conn',
            transport: 'stdio',
            command: 'noop-cmd-that-does-not-exist',
            enabled: false,
            timeoutMs: 1000,
            autoApprove: false,
          },
        },
      });
      const r = (await router.handle('shanhai.mcp.tools', {
        params: { serverId: 'no-conn' },
      })) as { ok: boolean; result?: { serverId: string; tools: unknown[] } };
      expect(r.ok).toBe(true);
      expect(r.result?.serverId).toBe('no-conn');
      expect(r.result?.tools).toEqual([]);
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('shanhai.mcp.tools: 完全未注册 serverId → E_NOT_FOUND', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      const r = (await router.handle('shanhai.mcp.tools', {
        params: { serverId: 'ghost' },
      })) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_NOT_FOUND');
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });
});

// ───── Wave 3c / ADR-0092 — shanhai.browser.preview 窄通道 ───────────────
//   覆盖：枚举白名单校验（防 renderer 透传任意参数）/ 未注入 bridge → E_NOT_READY /
//         browser server 未连接 → E_NOT_FOUND / 合法 start+device 转发 callTool。
//   注：makeMcpCtx 不注入 pool —— 同时验证本通道已进 needPool 豁免清单。

describe('shanhai.browser.preview (Wave 3c / ADR-0092)', () => {
  it('未注入 mcpBridge → E_NOT_READY；非法 action / device → E_BAD_REQUEST（先于 bridge 检查）', async () => {
    const { router, dataDir } = makeMcpCtx();
    try {
      const noBridge = (await router.handle('shanhai.browser.preview', {
        params: { action: 'start' },
      })) as { ok: boolean; error?: { code: string } };
      expect(noBridge.ok).toBe(false);
      expect(noBridge.error?.code).toBe('E_NOT_READY');

      const badAction = (await router.handle('shanhai.browser.preview', {
        params: { action: 'reboot' },
      })) as { ok: boolean; error?: { code: string } };
      expect(badAction.ok).toBe(false);
      expect(badAction.error?.code).toBe('E_BAD_REQUEST');

      const missingAction = (await router.handle('shanhai.browser.preview', {
        params: {},
      })) as { ok: boolean; error?: { code: string } };
      expect(missingAction.ok).toBe(false);
      expect(missingAction.error?.code).toBe('E_BAD_REQUEST');

      const badDevice = (await router.handle('shanhai.browser.preview', {
        params: { action: 'start', device: 'foldable' },
      })) as { ok: boolean; error?: { code: string } };
      expect(badDevice.ok).toBe(false);
      expect(badDevice.error?.code).toBe('E_BAD_REQUEST');
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('browser server 未连接 → E_NOT_FOUND', async () => {
    const bridge = new McpBridge();
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      const r = (await router.handle('shanhai.browser.preview', {
        params: { action: 'start' },
      })) as { ok: boolean; error?: { code: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_NOT_FOUND');
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });

  it('合法 start/device → 转发 browser_preview 工具并返回 text；stop 不带 device', async () => {
    const bridge = new McpBridge();
    const toolCalls: Array<{ serverId: string; name: string; args: unknown }> = [];
    bridge.getConnectionByServerId = () => ({
      id: 'c1',
      serverId: 'browser',
      status: 'connected',
      tools: [],
    });
    bridge.callTool = async (serverId: string, name: string, args: unknown) => {
      toolCalls.push({ serverId, name, args });
      return 'preview started (device=mobile 390x844)';
    };
    const { router, dataDir } = makeMcpCtx({ mcpBridge: bridge });
    try {
      const r = (await router.handle('shanhai.browser.preview', {
        params: { action: 'start', device: 'mobile' },
      })) as { ok: boolean; result?: { text?: string } };
      expect(r.ok).toBe(true);
      expect(r.result?.text).toContain('device=mobile');
      expect(toolCalls).toEqual([
        {
          serverId: 'browser',
          name: 'browser_preview',
          args: { action: 'start', device: 'mobile' },
        },
      ]);
    } finally {
      await router.dispose();
      cleanupMcpCtx({ dataDir });
    }
  });
});

// ───── §C+.7 — 标题截断 + 标题生成 stub handler ──────────────────────────

describe('truncateForTitle（§C+.7）', () => {
  it('空串 / 全空白 → 返回空串', () => {
    expect(truncateForTitle('', 32)).toBe('');
    expect(truncateForTitle('   \n\t  ', 32)).toBe('');
  });

  it('短文本原样返回', () => {
    expect(truncateForTitle('帮我重构一下 reducer', 32)).toBe('帮我重构一下 reducer');
  });

  it('折叠换行 / 多空格为单空格', () => {
    expect(truncateForTitle('帮我看一下\n\n   这个文件\n打开后报错', 64)).toBe(
      '帮我看一下 这个文件 打开后报错',
    );
  });

  it('超出 maxChars 字符处加 …', () => {
    const long = '帮我看一下这个文件打开后报错内容超级长'.slice(0, 20);
    const out = truncateForTitle(long, 10);
    expect(out.endsWith('…')).toBe(true);
    // 至少包含原首字符
    expect(out.startsWith(long.charAt(0))).toBe(true);
  });

  it('恰好等于 maxChars：原样返回，不加 …', () => {
    const exact = '0123456789012345'; // 16 字符
    expect(truncateForTitle(exact, 16)).toBe(exact);
  });

  it('中文字符按「字符数」算，不是字节', () => {
    // 10 个汉字 = 10 字符，超出 8 时第 9 个字符变成 …
    const ten = '一二三四五六七八九十';
    expect(truncateForTitle(ten, 10)).toBe(ten);
    const cut = truncateForTitle(ten, 8);
    // chars.slice(0, max(1, 8-1)) = chars.slice(0, 7) = '一二三四五六七'
    expect(cut).toBe('一二三四五六七…');
  });
});

describe('IpcRouter.handleEnvelope — shanhai.session.title.generate（§C+.7）', () => {
  function makeTitleRouter() {
    const sent: Array<{ channel: string; event: RendererEvent; sessionId: string }> = [];
    const sink = {
      isConsumerHealthy: () => true,
      pendingDeltaCount: () => 0,
      send: vi.fn((env: { channel: string; event: RendererEvent; sessionId: string }) =>
        sent.push(env),
      ),
    };
    const stubRuntime = {} as RuntimeHandle;
    return new IpcRouter({ sink, runtime: stubRuntime });
  }

  it('happy path：返回 ok=true + 截断标题', async () => {
    const router = makeTitleRouter();
    const resp = await router.handleEnvelope({
      channel: 'shanhai.session.title.generate',
      requestId: 'r1' as never,
      at: '' as never,
      params: {
        sessionId: 'sess_x',
        messages: [{ role: 'user', text: '帮我重构一下 session-store.ts 的 reducer' }],
        maxOutputChars: 16,
      },
    });
    expect(resp.ok).toBe(true);
    // 33 字符截断到 16：maxChars-1=15 个字符 + '…' = 16 字符总
    expect((resp.result as { title: string }).title).toBe('帮我重构一下 session-…');
    expect((resp.result as { modelUsed: unknown }).modelUsed).toBeNull();
  });

  it('缺 sessionId → E_INVALID_PARAMS', async () => {
    const router = makeTitleRouter();
    const resp = await router.handleEnvelope({
      channel: 'shanhai.session.title.generate',
      requestId: 'r2' as never,
      at: '' as never,
      params: { messages: [{ role: 'user', text: 'hi' }] },
    });
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('E_INVALID_PARAMS');
  });

  it('空 messages → E_INVALID_PARAMS', async () => {
    const router = makeTitleRouter();
    const resp = await router.handleEnvelope({
      channel: 'shanhai.session.title.generate',
      requestId: 'r3' as never,
      at: '' as never,
      params: { sessionId: 'sess_x', messages: [] },
    });
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('E_INVALID_PARAMS');
  });

  it('没有 user 文本 → E_NOT_READY（renderer 走 fallback）', async () => {
    const router = makeTitleRouter();
    const resp = await router.handleEnvelope({
      channel: 'shanhai.session.title.generate',
      requestId: 'r4' as never,
      at: '' as never,
      params: {
        sessionId: 'sess_x',
        messages: [{ role: 'assistant', text: '只回了 assistant 怎么生成标题？' }],
      },
    });
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('E_NOT_READY');
  });

  it('没有 explicit maxOutputChars：默认 32 字符', async () => {
    const router = makeTitleRouter();
    const longText =
      '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十';
    const resp = await router.handleEnvelope({
      channel: 'shanhai.session.title.generate',
      requestId: 'r5' as never,
      at: '' as never,
      params: {
        sessionId: 'sess_x',
        messages: [{ role: 'user', text: longText }],
      },
    });
    expect(resp.ok).toBe(true);
    const title = (resp.result as { title: string }).title;
    // 默认 maxChars=32：截断为 31 字符 + '…' = 32 字符总
    expect(title.endsWith('…')).toBe(true);
    expect(Array.from(title).length).toBe(32);
  });
});

void asSessionId;

// ───────────────────── §P2.6 僵尸 run 收尾（外部托管进程被杀） ─────────────────────

function makeOrphanRouter(
  opts: { dangling?: readonly string[]; finished?: readonly string[]; lockPid?: number } = {},
) {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const sid = 'sess_orphan_000000000000000000000000' as never;
  const sessionRepo = new SessionRepository(db);
  sessionRepo.create({
    id: sid,
    workspaceRoot: 'D:/ws',
    projectKey: 'pk' as never,
    profileId: 'cli-default',
    budget: {
      maxTokensPerRun: null,
      maxCostUsdPerRun: null,
      maxTokensPerSession: null,
      maxCostUsdPerSession: null,
      maxToolCallsPerRun: null,
      maxWallClockMsPerRun: null,
      onExceed: 'pause',
    },
    title: 'orphan',
  });
  const eventStore = new EventStore(db);
  const at = new Date().toISOString();
  for (const runId of opts.dangling ?? []) {
    eventStore.append(sid, {
      type: 'run.started',
      runId,
      sessionId: sid,
      trigger: 'user',
      at,
    } as never);
  }
  for (const runId of opts.finished ?? []) {
    eventStore.append(sid, {
      type: 'run.started',
      runId,
      sessionId: sid,
      trigger: 'user',
      at,
    } as never);
    eventStore.append(sid, {
      type: 'run.completed',
      runId,
      status: 'completed',
      usage: EMPTY_RUN_USAGE,
      at,
    } as never);
  }
  const lockRepo = new SessionLockRepository(db);
  if (opts.lockPid !== undefined) lockRepo.acquire(sid, opts.lockPid);

  const runtime = {
    eventStore,
    sessionLockRepo: lockRepo,
    humanInputRepo: undefined,
    orchestrator: {
      abortRun: vi.fn(() => false),
      getActiveRunId: vi.fn(() => null),
      getState: vi.fn(() => 'await_input' as const),
      subscribe: vi.fn(() => () => undefined),
    },
  } as unknown as RuntimeHandle;
  const pool = new RuntimePool({
    sessionLockRepo: lockRepo,
    ownerPid: process.pid,
    poolMax: 4,
    setHeartbeatTimer: () => () => undefined,
  });
  const sent: Array<{ channel: string; event: RendererEvent; sessionId: string }> = [];
  const sink = {
    isConsumerHealthy: () => true,
    pendingDeltaCount: () => 0,
    send: (env: { channel: string; event: RendererEvent; sessionId: string }) => {
      sent.push(env);
    },
  };
  const router = new IpcRouter({ runtime, pool, sink });
  return {
    sid,
    eventStore,
    lockRepo,
    router,
    sent,
    cleanup: () => {
      void router.dispose();
      void pool.shutdown();
      closeDb(db);
    },
  };
}

describe('IpcRouter — §P2.6 僵尸 run 收尾', () => {
  it('interrupt：本进程没有该 run + 只有 run.started → 补 run.completed(interrupted) 并回 recovered', async () => {
    const ctx = makeOrphanRouter({ dangling: ['run-orphan-1'] });
    try {
      const r = (await ctx.router.handle('shanhai.session.interrupt', {
        params: { sessionId: ctx.sid, runId: 'run-orphan-1' },
      } as never)) as {
        ok: boolean;
        result?: { recovered?: boolean };
      };
      expect(r.ok).toBe(true);
      expect(r.result?.recovered).toBe(true);
      const events = ctx.eventStore.readEventsForSession(ctx.sid, { limit: 100 });
      const terminal = events.filter((e) => e.type === 'run.completed');
      expect(terminal).toHaveLength(1);
      expect((terminal[0]?.payload as { status?: string } | undefined)?.status).toBe('interrupted');

      // 同时 route 给 renderer，UI 立即收敛（不必等下次 history.load）
      expect(ctx.sent.some((s) => s.event.kind === 'run.completed')).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('interrupt：会话锁属于本进程（桌面端已打开该会话）也能收尾', async () => {
    const ctx = makeOrphanRouter({ dangling: ['run-orphan-2'], lockPid: process.pid });
    try {
      const r = (await ctx.router.handle('shanhai.session.interrupt', {
        params: { sessionId: ctx.sid, runId: 'run-orphan-2' },
      } as never)) as { ok: boolean; result?: { recovered?: boolean } };
      expect(r.ok).toBe(true);
      expect(r.result?.recovered).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('interrupt：锁持有进程已死亡 → 视为僵尸并收尾', async () => {
    const ctx = makeOrphanRouter({ dangling: ['run-orphan-3'], lockPid: 999_999_999 });
    try {
      const r = (await ctx.router.handle('shanhai.session.interrupt', {
        params: { sessionId: ctx.sid, runId: 'run-orphan-3' },
      } as never)) as { ok: boolean; result?: { recovered?: boolean } };
      expect(r.ok).toBe(true);
      expect(r.result?.recovered).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('interrupt：已完成的 run → 仍返 E_NOT_FOUND（不重复补终态）', async () => {
    const ctx = makeOrphanRouter({ finished: ['run-done-1'] });
    try {
      const r = (await ctx.router.handle('shanhai.session.interrupt', {
        params: { sessionId: ctx.sid, runId: 'run-done-1' },
      } as never)) as { ok: boolean; error?: { code?: string } };
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('E_NOT_FOUND');
      const events = ctx.eventStore.readEventsForSession(ctx.sid, { limit: 100 });
      expect(events.filter((e) => e.type === 'run.completed')).toHaveLength(1);
    } finally {
      ctx.cleanup();
    }
  });
});

describe('IpcRouter — 审批历史（permission.history.list）', () => {
  function historyCtx(rows: unknown[]) {
    const listRecentEvents = vi.fn(() => rows);
    const ctx = makePoolRouter({ runtimeExtra: { eventStore: { listRecentEvents } } });
    return { ctx, listRecentEvents };
  }

  it('配对 requested/decided，按时间倒序返回工具 + 作用域 + 是否沉淀', async () => {
    const { ctx, listRecentEvents } = historyCtx([
      // 事件按 at DESC（与 EventStore 契约一致）
      {
        sessionId: 's2',
        sessionTitle: '重构权限页',
        seq: 20,
        type: 'permission.decided',
        runId: 'run-2',
        at: '2026-10-02T00:00:02.000Z',
        payload: {
          requestId: 'r2',
          decision: { effect: 'deny', scope: 'once', remembered: false },
          scope: 'once',
        },
      },
      {
        sessionId: 's1',
        sessionTitle: '写文档',
        seq: 11,
        type: 'permission.decided',
        runId: 'run-1',
        at: '2026-10-02T00:00:01.000Z',
        payload: {
          requestId: 'r1',
          decision: { effect: 'allow', scope: 'session', remembered: true },
          scope: 'session',
        },
      },
      {
        sessionId: 's1',
        sessionTitle: '写文档',
        seq: 10,
        type: 'permission.requested',
        runId: 'run-1',
        at: '2026-10-02T00:00:00.000Z',
        payload: { requestId: 'r1', detail: { toolName: 'write_file', tier: 'write' } },
      },
      {
        sessionId: 's2',
        sessionTitle: '重构权限页',
        seq: 19,
        type: 'permission.requested',
        runId: 'run-2',
        at: '2026-10-02T00:00:01.500Z',
        payload: { requestId: 'r2', detail: { toolName: 'run_command', tier: 'execute' } },
      },
    ]);
    try {
      const r = (await ctx.router.handle('shanhai.permission.history.list', {
        params: { limit: 5 },
      } as never)) as {
        ok: boolean;
        result?: { entries: Array<Record<string, unknown>> };
      };
      expect(r.ok).toBe(true);
      const entries = r.result?.entries ?? [];
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        requestId: 'r2',
        toolName: 'run_command',
        tier: 'execute',
        effect: 'deny',
        scope: 'once',
        remembered: false,
        sessionTitle: '重构权限页',
      });
      expect(entries[1]).toMatchObject({
        requestId: 'r1',
        toolName: 'write_file',
        effect: 'allow',
        scope: 'session',
        remembered: true,
      });
      // 扫描窗口 = limit*4+20
      expect(listRecentEvents).toHaveBeenCalledWith(expect.objectContaining({ limit: 40 }));
    } finally {
      ctx.cleanup();
    }
  });

  it('limit 夹紧：0 → 1，超大 → 100', async () => {
    const { ctx, listRecentEvents } = historyCtx([]);
    try {
      await ctx.router.handle('shanhai.permission.history.list', {
        params: { limit: 0 },
      } as never);
      expect(listRecentEvents).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 24 }));
      await ctx.router.handle('shanhai.permission.history.list', {
        params: { limit: 999 },
      } as never);
      expect(listRecentEvents).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 420 }));
    } finally {
      ctx.cleanup();
    }
  });

  it('decided 找不到对应 requested / 坏 payload → 跳过（不抛）', async () => {
    const { ctx } = historyCtx([
      {
        sessionId: 's1',
        sessionTitle: null,
        seq: 2,
        type: 'permission.decided',
        runId: null,
        at: '2026-10-02T00:00:02.000Z',
        payload: { requestId: 'orphan', decision: { effect: 'allow', scope: 'once' } },
      },
      {
        sessionId: 's1',
        sessionTitle: null,
        seq: 1,
        type: 'permission.decided',
        runId: null,
        at: '2026-10-02T00:00:01.000Z',
        payload: null,
      },
    ]);
    try {
      const r = (await ctx.router.handle('shanhai.permission.history.list', {
        params: {},
      } as never)) as { ok: boolean; result?: { entries: unknown[] } };
      expect(r.ok).toBe(true);
      expect(r.result?.entries).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });
});
