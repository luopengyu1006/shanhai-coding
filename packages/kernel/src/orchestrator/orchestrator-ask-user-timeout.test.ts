// §Bug5 §timeout-cleanup：handleAskUserTimeout 路径单测
//   覆盖场景：
//     1) 手动设 activeCtx + aborts[runId]（模拟 run 挂在 ask_user 上），调
//        handleAskUserTimeout → abortRun 设 signal.aborted、emit run.completed status='timeout'、
//        清 activeCtx / pendingHumanInputs / aborts。
//     2) 集成：MockProvider emit ask_user tool_call → forwardRequestPermission 挂起
//        → 触发 SQLiteHumanInputBridge 5min timeout → onTimeout → handleAskUserTimeout
//        → run.completed status='timeout'。本测用极短 timeoutMs 跑。
//
//   设计动机：
//     - §Bug5 §timeout-cleanup 在 P0+B 方案中已就位（runtime wire bridge.setOnTimeout
//       调 orchestrator.handleAskUserTimeout）；本测锁住端到端契约。
//     - 测试用 SQLiteHumanInputBridge + short timeout 真实驱动，避免依赖
//       setTimeout fake（生产路径就是 setTimeout 触发）。

import { type AgentEvent, asHumanInputRequestId, asRunId, asSessionId } from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import {
  closeDb,
  EventStore,
  HumanInputPendingRepository,
  openDb,
  runMigrations,
  SessionRepository,
} from '@shanhai/storage';
import { askUserTool } from '@shanhai/tools-builtin';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { Orchestrator } from './orchestrator.ts';
import { SQLiteHumanInputBridge } from './sqlite-human-input-bridge.ts';

describe('Orchestrator §Bug5 §timeout-cleanup handleAskUserTimeout', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;
  let bridge: SQLiteHumanInputBridge;
  let orchestrator: Orchestrator;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_timeout_test');
    sessionRepo.create({
      id: sessionId,
      workspaceRoot: '/tmp',
      projectKey: 'p' as never,
      profileId: 'default' as never,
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
    // 短 timeout（80ms）让 onTimeout 立刻触发，便于跑端到端
    bridge = new SQLiteHumanInputBridge({
      repo: new HumanInputPendingRepository(db),
      defaultTimeoutMs: 80,
    });
  });
  afterEach(() => closeDb(db));

  function buildOrchestrator(opts: { timeoutMs?: number } = {}): Orchestrator {
    const store = new EventStore(db);
    const tools = new Map([['ask_user', askUserTool as never]]);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: () =>
        new MockProvider({
          scenario: {
            id: 's',
            steps: [
              {
                kind: 'tool_calls',
                calls: [
                  {
                    id: 'call_ask_1',
                    name: 'ask_user',
                    args: {
                      questions: [
                        {
                          question: 'pick one',
                          header: 'pick',
                          options: [{ label: 'A', description: 'option A' }],
                          multiSelect: false,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        }).chatStream({
          role: 'executor',
          messages: [],
          meta: { sessionId, runId: 'r' as never, purpose: 'x', attempt: 1 },
        }),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
      humanInput: bridge,
    });
    // 装配 onTimeout → handleAskUserTimeout（模拟 bootstrap-runtime 行为）
    bridge.setOnTimeout((input) => {
      void o.handleAskUserTimeout({
        requestId: input.requestId,
        runId: input.runId,
      });
    });
    return o;
  }

  it('直接调 handleAskUserTimeout：emit run.completed status="timeout" 且清 activeCtx/aborts', async () => {
    orchestrator = buildOrchestrator();
    const runId = asRunId('r-1');

    // 模拟 run 挂在 ask_user 上：手动设 activeCtx + aborts
    const internal = orchestrator as unknown as {
      runCtxs: Map<typeof runId, unknown>;
      aborts: Map<typeof runId, AbortController>;
      pendingHumanInputs: Map<typeof runId, unknown>;
    };
    internal.runCtxs.set(runId, {
      sessionId,
      runId,
      messageLog: [],
      overflowRetryCount: 0,
      terminal: null,
      remainingBudget: { remainingTokens: 0, remainingMs: 0 },
    });
    const ac = new AbortController();
    internal.aborts.set(runId, ac);

    // 订阅事件
    const events: AgentEvent[] = [];
    orchestrator.subscribe(sessionId, (ev) => events.push(ev));

    const ret = await orchestrator.handleAskUserTimeout({
      requestId: asHumanInputRequestId('h-test'),
      runId,
    });
    expect(ret.ok).toBe(true);

    // 1) emit run.completed status='timeout'
    const completed = events.find((e) => e.kind === 'run.completed') as
      | Extract<AgentEvent, { kind: 'run.completed' }>
      | undefined;
    expect(completed).toBeDefined();
    expect(completed?.status).toBe('timeout');
    expect(completed?.runId).toBe(runId);

    // 2) abort signal 已 aborted
    expect(ac.signal.aborted).toBe(true);

    // 3) runCtxs / aborts / pendingHumanInputs 全清
    expect(internal.runCtxs.has(runId)).toBe(false);
    expect(internal.aborts.has(runId)).toBe(false);
    expect(internal.pendingHumanInputs.has(runId)).toBe(false);

    // §Bug6 §persist-awaiting：timeout 的 run.completed 必须落 EventStore ——
    //   否则重启 / 历史回放里这个 run 永远 running（DB 只有 run.started）。
    const persistedTimeout = new EventStore(db)
      .read(sessionId)
      .filter((e) => e.type === 'run.completed')
      .map((e) => (e as { status?: string }).status);
    expect(persistedTimeout).toContain('timeout');
  });

  it('handleAskUserTimeout 时没有 run ctx 时 no-op emit，但 aborts 仍被清', async () => {
    orchestrator = buildOrchestrator();
    const runId = asRunId('r-2');
    const internal = orchestrator as unknown as {
      runCtxs: Map<typeof runId, unknown>;
      aborts: Map<typeof runId, AbortController>;
    };
    internal.runCtxs.delete(runId);
    const ac = new AbortController();
    internal.aborts.set(runId, ac);

    const events: AgentEvent[] = [];
    orchestrator.subscribe(sessionId, (ev) => events.push(ev));

    const ret = await orchestrator.handleAskUserTimeout({
      requestId: asHumanInputRequestId('h-test-2'),
      runId,
    });
    expect(ret.ok).toBe(true);
    // 没 sessionId → 不 emit run.completed
    expect(events.filter((e) => e.kind === 'run.completed')).toHaveLength(0);
    // 但 aborts 仍清（abortRun 路径走通）
    expect(ac.signal.aborted).toBe(true);
  });

  it('端到端：bridge 5min timeout → onTimeout → handleAskUserTimeout → run.completed status="timeout"', async () => {
    orchestrator = buildOrchestrator({ timeoutMs: 80 });
    const events: AgentEvent[] = [];
    orchestrator.subscribe(sessionId, (ev) => events.push(ev));

    // 跑 run —— MockProvider emit ask_user tool_call → forwardRequestPermission 挂起
    const handle = await orchestrator.start({ sessionId });
    // 等待 bridge setTimer 触发（80ms）
    await new Promise((r) => setTimeout(r, 200));
    // runHandle.done 应该 settle（handleAskUserTimeout → emit run.completed → runLoop 收尾）
    await Promise.race([
      handle.done,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('runHandle.done 未 settle')), 500),
      ),
    ]);

    // 验证 emit 了 run.completed status='timeout'
    //   - run 触发 ask_user 时 emit 'awaiting_user'（先）
    //   - bridge 5min timeout 触发 onTimeout → handleAskUserTimeout → emit 'timeout'（后）
    // 找最后一个 run.completed 即可
    const allCompleted = events.filter((e) => e.kind === 'run.completed') as Extract<
      AgentEvent,
      { kind: 'run.completed' }
    >[];
    const completed = allCompleted[allCompleted.length - 1];
    expect(completed).toBeDefined();
    expect(completed?.status).toBe('timeout');
    expect(completed?.runId).toBe(handle.runId);
    // 全链路里同时 emit 了 awaiting_user 和 timeout —— 这是 §Bug5 修复后的契约
    expect(allCompleted.map((e) => e.status)).toContain('awaiting_user');
    expect(allCompleted.map((e) => e.status)).toContain('timeout');

    // bridge 内已无挂起
    expect(bridge.listPending(sessionId)).toHaveLength(0);

    // orchestrator 不再受 run 上下文残留影响
    const internal = orchestrator as unknown as { runCtxs: Map<unknown, unknown> };
    expect(internal.runCtxs.size).toBe(0);

    // §Bug6 §persist-awaiting：awaiting_user / timeout 两个终态都必须落 EventStore，
    //   否则桌面端重启后这个 run 永远 running（activeSessionBusy 恒真）。
    const persistedStatuses = new EventStore(db)
      .read(sessionId)
      .filter((e) => e.type === 'run.completed')
      .map((e) => (e as { status?: string }).status);
    expect(persistedStatuses).toContain('awaiting_user');
    expect(persistedStatuses).toContain('timeout');
  });

  // §Bug6 §suspended-run：挂起（runLoop 已退出、runCtx/abort controller 已被 cleanupRun
  //   删除，只剩 pendingHumanInputs）时点「中断」必须能收尾 —— 修前 abortRun 只查
  //   aborts → 返 false → IPC E_NOT_FOUND → UI 永远「执行中」且停不下来。
  it('挂起状态点中断：abortRun 收尾 interrupted 并落 EventStore', async () => {
    orchestrator = buildOrchestrator();
    const runId = asRunId('r-suspended');
    const internal = orchestrator as unknown as {
      pendingHumanInputs: Map<typeof runId, unknown>;
      aborts: Map<typeof runId, AbortController>;
    };
    internal.pendingHumanInputs.set(runId, {
      requestId: asHumanInputRequestId('h-suspended'),
      toolCallId: 'tc-suspended' as never,
      llmToolCallId: 'call_suspended',
      sessionId,
      runId,
      messageLogRef: [],
      questions: [],
    });
    expect(internal.aborts.has(runId)).toBe(false);

    const events: AgentEvent[] = [];
    orchestrator.subscribe(sessionId, (ev) => events.push(ev));

    expect(orchestrator.abortRun(runId, 'user_request')).toBe(true);
    expect(internal.pendingHumanInputs.has(runId)).toBe(false);
    const completed = events.find((e) => e.kind === 'run.completed') as
      | Extract<AgentEvent, { kind: 'run.completed' }>
      | undefined;
    expect(completed?.status).toBe('interrupted');

    const persistedInterrupted = new EventStore(db)
      .read(sessionId)
      .filter((e) => e.type === 'run.completed')
      .map((e) => (e as { status?: string }).status);
    expect(persistedInterrupted).toContain('interrupted');
  });

  // §cancel-state-reset：点「取消」ask_user 后必须复位 orchestrator 状态。
  //   修前 cancelHuman 只清 bridge / resume row / pendingHumanInputs，states 仍停在
  //   'awaiting_user' → ipc-router 的 session.send 把新消息当「还在等答案」入队且
  //   不 drain、queue retry ticker 也跳过 → 用户表现为「取消后再输入没有任何响应」。
  it('cancelHuman：复位 states 到 await_input、emit interrupted、清 pendingHumanInputs', async () => {
    orchestrator = buildOrchestrator();
    const runId = asRunId('r-cancel');
    const requestId = asHumanInputRequestId('h-cancel');
    const internal = orchestrator as unknown as {
      states: Map<typeof sessionId, string>;
      pendingHumanInputs: Map<typeof runId, unknown>;
    };
    internal.states.set(sessionId, 'awaiting_user');
    internal.pendingHumanInputs.set(runId, {
      requestId,
      toolCallId: 'tc-cancel' as never,
      llmToolCallId: 'call_cancel',
      sessionId,
      runId,
      messageLogRef: [],
      questions: [],
    });

    const events: AgentEvent[] = [];
    orchestrator.subscribe(sessionId, (ev) => events.push(ev));

    const ret = await orchestrator.cancelHuman({ requestId, reason: 'user_cancelled' });
    expect(ret.ok).toBe(true);

    // 1) 状态复位 —— 这是修复的核心不变量
    expect(internal.states.get(sessionId)).toBe('await_input');
    // 2) 挂起表已清
    expect(internal.pendingHumanInputs.has(runId)).toBe(false);
    // 3) emit run.completed status='interrupted'，让 renderer 的 busy / pendingQuestion 复位
    const completed = events.find((e) => e.kind === 'run.completed') as
      | Extract<AgentEvent, { kind: 'run.completed' }>
      | undefined;
    expect(completed?.status).toBe('interrupted');
    expect(completed?.runId).toBe(runId);

    // 4) 落库（appendEvent 是 fire-and-forget，等一个 tick）
    await new Promise((r) => setTimeout(r, 20));
    const persisted = new EventStore(db)
      .read(sessionId)
      .filter((e) => e.type === 'run.completed')
      .map((e) => (e as { status?: string }).status);
    expect(persisted).toContain('interrupted');
  });

  // 取消一个不存在的 requestId：保持既有契约（ok 但无状态副作用），
  //   不能把别的会话状态误复位。
  it('cancelHuman：未知 requestId 不误改会话状态', async () => {
    orchestrator = buildOrchestrator();
    const internal = orchestrator as unknown as {
      states: Map<typeof sessionId, string>;
      pendingHumanInputs: Map<unknown, unknown>;
    };
    internal.states.set(sessionId, 'awaiting_user');

    const ret = await orchestrator.cancelHuman({
      requestId: asHumanInputRequestId('h-unknown'),
      reason: 'user_cancelled',
    });
    expect(ret.ok).toBe(true);
    expect(internal.states.get(sessionId)).toBe('awaiting_user');
    expect(internal.pendingHumanInputs.size).toBe(0);
  });
});
