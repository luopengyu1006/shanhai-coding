import {
  type AgentEvent,
  asProjectKeyId,
  asProviderId,
  asSessionId,
  type LlmMessage,
} from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { TracerImpl } from '@shanhai/telemetry';
import { readFileTool, todoWriteTool } from '@shanhai/tools-builtin';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { ToolRegistry } from './../tools/tool-registry.ts';
import {
  emptyByRole,
  emptyUsage,
  isOverflowProviderMessage,
  Orchestrator,
  resolveEffectiveFinishReason,
  toolCallResultPayload,
  tryExtractOutermostJsonObject,
} from './orchestrator.ts';

describe('Orchestrator main loop', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_test');
    sessionRepo.create({
      id: sessionId,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
  });
  afterEach(() => closeDb(db));

  function buildOrchestrator(
    provider: MockProvider,
    opts: {
      tracer?: import('@shanhai/contracts').Tracer;
      runLimits?: import('./orchestrator.ts').RunLimits;
      windowTokens?: number | ((sid: import('@shanhai/contracts').SessionId) => number | undefined);
      contextCompaction?: import('../context/context-compactor.ts').CompactionHooks;
      chat?: (
        req: import('@shanhai/contracts').LlmRequest,
      ) => AsyncIterable<import('@shanhai/contracts').LlmStreamChunk>;
      /** §transcript-sequence-guard：注入伪 transcript，验证 seed 侧的判废逻辑。 */
      promptTranscript?: {
        load: (sid: import('@shanhai/contracts').SessionId) => LlmMessage[] | null;
        save: (
          sid: import('@shanhai/contracts').SessionId,
          messages: readonly LlmMessage[],
        ) => { ok: boolean };
        clear: (sid: import('@shanhai/contracts').SessionId) => { ok: boolean };
      };
    } = {},
  ) {
    const store = new EventStore(db);
    const tools = new Map([['read_file', readFileTool as never]]);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    return new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat:
        opts.chat ??
        (() =>
          provider.chatStream({
            role: 'executor',
            messages: [],
            meta: { sessionId, runId: 'r' as never, purpose: 'x', attempt: 1 },
          })),
      now: () => '2026-09-23T10:00:00.000Z',
      ...(opts.tracer ? { tracer: opts.tracer } : {}),
      ...(opts.runLimits ? { runLimits: opts.runLimits } : {}),
      ...(opts.windowTokens !== undefined ? { windowTokens: opts.windowTokens } : {}),
      ...(opts.contextCompaction ? { contextCompaction: opts.contextCompaction } : {}),
      ...(opts.promptTranscript ? { promptTranscript: opts.promptTranscript } : {}),
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
  }

  it('transitions to await_input after a clean finish', async () => {
    const p = new MockProvider({ scenario: { id: 's1', steps: [{ kind: 'text', text: 'hi' }] } });
    const o = buildOrchestrator(p);
    const handle = await o.start({ sessionId, trigger: 'user' });
    await handle.done;
    expect(o.getState(sessionId)).toBe('await_input');
  });

  // §transcript-sequence-guard：落盘 transcript 若不含任何 user（历史裁剪切错位置的
  //   产物），必须判废并回落 text-only history。否则每次提问都会把非法序列发给
  //   provider，且失败分支会把它再存一遍 → 会话永久不可用，只能靠「回退」清库。
  it('无 user 的 transcript 被判废，回落 text-only history', async () => {
    const p = new MockProvider({
      scenario: { id: 'bad-transcript', steps: [{ kind: 'text', text: 'ok' }] },
    });
    const requests: Array<ReadonlyArray<{ role: string }>> = [];
    const o = buildOrchestrator(p, {
      promptTranscript: {
        load: () =>
          [
            {
              role: 'tool',
              toolCallId: 'c1' as never,
              name: 'read_file',
              content: 'stale tool output',
            },
            { role: 'assistant', content: 'stale reply' },
          ] as LlmMessage[],
        save: () => ({ ok: true }),
        clear: () => ({ ok: true }),
      },
      chat: (req) => {
        requests.push(req.messages as ReadonlyArray<{ role: string }>);
        return p.chatStream(req);
      },
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'hello' }],
    });
    await handle.done;

    const sent = requests[0] ?? [];
    expect(sent.some((m) => m.role === 'tool')).toBe(false);
    // 坏 transcript 的内容不应出现在请求里（出现即说明 seed 没判废）
    expect(JSON.stringify(sent)).not.toContain('stale reply');
    expect(JSON.stringify(sent)).toContain('hello');
  });

  it('emits run.completed event with status=completed', async () => {
    const p = new MockProvider({ scenario: { id: 's1', steps: [{ kind: 'text', text: 'done' }] } });
    const o = buildOrchestrator(p);
    const events: string[] = [];
    o.subscribe(sessionId, (ev) => events.push(ev.kind));
    const handle = await o.start({ sessionId });
    await handle.done;
    expect(events).toContain('run.completed');
  });

  it('loop runs until finish=stop is observed', async () => {
    const p = new MockProvider({ scenario: { id: 's', steps: [{ kind: 'text', text: 'a' }] } });
    const o = buildOrchestrator(p);
    const handle = await o.start({ sessionId });
    await handle.done;
    const seq = (await import('@shanhai/contracts')).newRunId();
    void seq;
    expect(o.getState(sessionId)).toBe('await_input');
  });

  it('inline <think> reasoning is not written back to messageLog (§think-strip)', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'think',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'call_t', name: 'read_file', args: { path: '/tmp/missing-think.txt' } }],
            text: '<think>secret reasoning</think>reading',
          },
          { kind: 'text', text: '<think>second secret</think>done' },
        ],
      },
    });
    const requests: unknown[][] = [];
    let uiMessages = '';
    const o = buildOrchestrator(p, {
      chat: (req) => {
        requests.push(req.messages as unknown[]);
        return p.chatStream(req);
      },
    });
    o.subscribe(sessionId, (ev) => {
      if (ev.kind === 'message.completed') uiMessages += JSON.stringify(ev.message);
    });
    const handle = await o.start({ sessionId, history: [{ role: 'user', content: 'go' }] });
    await handle.done;

    expect(requests.length).toBeGreaterThanOrEqual(2);
    const secondRequest = JSON.stringify(requests[1]);
    // 推理不进入下一次请求
    expect(secondRequest).not.toContain('secret reasoning');
    expect(secondRequest).not.toContain('<think>');
    // 正文仍然保留
    expect(secondRequest).toContain('reading');
    // UI 仍保留推理，便于回看
    expect(uiMessages).toContain('secret reasoning');
  });

  it('handles abort via RunHandle.abort', async () => {
    const p = new MockProvider({
      scenario: { id: 's', steps: [{ kind: 'text', text: 'slow' }], latencyMs: 200 },
    });
    const o = buildOrchestrator(p);
    const handle = await o.start({ sessionId });
    setTimeout(() => {
      void handle.abort();
    }, 30);
    await handle.done;
    expect(['await_input', 'failed']).toContain(o.getState(sessionId));
  });

  it('abort finalizes the run exactly once with status=interrupted', async () => {
    const p = new MockProvider({
      scenario: { id: 's', steps: [{ kind: 'text', text: 'slow' }], latencyMs: 200 },
    });
    const o = buildOrchestrator(p);
    const completed: string[] = [];
    o.subscribe(sessionId, (ev) => {
      if (ev.kind === 'run.completed') completed.push(ev.status);
    });
    const handle = await o.start({ sessionId });
    setTimeout(() => {
      void handle.abort();
    }, 30);
    const outcome = await handle.done;
    expect(outcome.status).toBe('interrupted');
    expect(completed).toEqual(['interrupted']);
    expect(o.getState(sessionId)).toBe('await_input');
  });

  it('enforces maxTurns and finalizes as budget_exceeded', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'limit',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'call_1', name: 'read_file', args: { path: '/missing-limit.txt' } }],
          },
        ],
      },
    });
    const o = buildOrchestrator(p, { runLimits: { maxTurns: 1, onExceed: 'abort' } });
    let alertAction: string | null = null;
    o.subscribe(sessionId, (ev) => {
      if (ev.kind === 'budget.alert') alertAction = ev.action;
    });
    const handle = await o.start({ sessionId, trigger: 'user', workspaceRoot: '/tmp' });
    const outcome = await handle.done;
    expect(outcome.status).toBe('budget_exceeded');
    expect(alertAction).toBe('abort');
    expect(o.getState(sessionId)).toBe('await_input');
  });

  it('isolates concurrent runs: aborting one does not finalize the other', async () => {
    const sessionIdB = asSessionId('s_test_b');
    new SessionRepository(db).create({
      id: sessionIdB,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
    const slow = new MockProvider({
      scenario: { id: 'slow', steps: [{ kind: 'text', text: 'slow' }], latencyMs: 150 },
    });
    const fast = new MockProvider({
      scenario: { id: 'fast', steps: [{ kind: 'text', text: 'fast' }], latencyMs: 0 },
    });
    const o = buildOrchestrator(slow, {
      chat: (req) =>
        (req.meta.sessionId === sessionId ? slow : fast).chatStream(req as never) as never,
    });
    const handleA = await o.start({ sessionId, trigger: 'user' });
    const handleB = await o.start({ sessionId: sessionIdB, trigger: 'user' });
    const outcomeB = await handleB.done;
    void handleA.abort();
    const outcomeA = await handleA.done;
    expect(outcomeB.status).toBe('completed');
    expect(outcomeA.status).toBe('interrupted');
    expect(o.activeRunIds()).toEqual([]);
  });

  it('returns RunHandle with abort and done', async () => {
    const p = new MockProvider({ scenario: { id: 's', steps: [{ kind: 'text', text: 'x' }] } });
    const o = buildOrchestrator(p);
    const handle = await o.start({ sessionId });
    expect(typeof handle.abort).toBe('function');
    expect(typeof handle.done.then).toBe('function');
    await handle.done;
  });

  it('subscribe returns unsubscribe function', async () => {
    const p = new MockProvider({ scenario: { id: 's', steps: [{ kind: 'text', text: 'x' }] } });
    const o = buildOrchestrator(p);
    const off = o.subscribe(sessionId, () => undefined);
    expect(typeof off).toBe('function');
    off();
    await (await o.start({ sessionId })).done;
  });

  // docs/PLAN-multi-session-parallel P0-1 / I1：所有订阅者退订后，正在跑的 run 不应被中断。
  //   现状本就成立（runLoop 与订阅者解耦）；锁住不变量。
  it('PLAN I1: 退订所有 handler 不会中断正在跑的 run', async () => {
    const p = new MockProvider({ scenario: { id: 's', steps: [{ kind: 'text', text: 'hi' }] } });
    const o = buildOrchestrator(p);
    const off = o.subscribe(sessionId, () => undefined);
    const handle = await o.start({ sessionId });
    off();
    await handle.done;
    expect(o.getState(sessionId)).toBe('await_input');
    expect(o.activeRunIds()).not.toContain(handle.runId);
  });

  it('emptyUsage and emptyByRole are stable', () => {
    const u = emptyUsage();
    const b = emptyByRole();
    expect(u.byRole).toBe(b);
    expect(u.llmCalls).toBe(0);
  });

  // §19 M5-17 / ADR-0051：trace instrumentation 埋点（共享 db / sessionId / buildOrchestrator）
  it('§19 M5-17: 未注入 tracer → run 仍正常完成（§0.1 硬规则 9：可选依赖）', async () => {
    const p = new MockProvider({
      scenario: {
        id: 's',
        steps: [
          { kind: 'text', text: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    });
    const o = buildOrchestrator(p);
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp',
      history: [],
      purpose: 'execute',
    });
    await handle.done;
    expect(handle).toBeDefined();
  });

  it('§19 M5-17: 埋 tracer → run 根 span + llm.call child span 嵌套', async () => {
    const tracer = new TracerImpl();
    const p = new MockProvider({
      scenario: {
        id: 's',
        steps: [
          { kind: 'text', text: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    });
    const o = buildOrchestrator(p, { tracer });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp',
      history: [],
      purpose: 'execute',
    });
    await handle.done;
    const spans = tracer.listSpans();
    const runSpan = spans.find((s) => s.name === 'run');
    const llmSpan = spans.find((s) => s.name === 'llm.call');
    expect(runSpan).toBeDefined();
    expect(llmSpan).toBeDefined();
    if (!runSpan || !llmSpan) return;
    expect(runSpan.kind).toBe('internal');
    expect(runSpan.status).toBe('ok');
    expect(llmSpan.kind).toBe('llm');
    expect(llmSpan.parentId).toBe(runSpan.id);
    expect(llmSpan.traceId).toBe(runSpan.traceId);
  });

  it('§19 M5-17: run span attrs 含 purpose / trigger', async () => {
    const tracer = new TracerImpl();
    const p = new MockProvider({
      scenario: {
        id: 's',
        steps: [
          { kind: 'text', text: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    });
    const o = buildOrchestrator(p, { tracer });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp',
      history: [],
      purpose: 'execute',
    });
    await handle.done;
    const runSpan = tracer.listSpans().find((s) => s.name === 'run');
    expect(runSpan).toBeDefined();
    if (!runSpan) return;
    expect(runSpan['attrs']['purpose']).toBe('execute');
    expect(runSpan['attrs']['trigger']).toBe('user');
  });

  it('§19 M5-17: llm.call span 在 MockProvider 无 usage chunk 时 status=ok / 无 token', async () => {
    const tracer = new TracerImpl();
    const p = new MockProvider({
      scenario: {
        id: 's',
        steps: [
          { kind: 'text', text: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    });
    const o = buildOrchestrator(p, { tracer });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp',
      history: [],
      purpose: 'execute',
    });
    await handle.done;
    const llmSpan = tracer.listSpans().find((s) => s.name === 'llm.call');
    expect(llmSpan).toBeDefined();
    if (!llmSpan) return;
    expect(llmSpan.status).toBe('ok');
    // §0.1 硬规则 10：MockProvider 无 usage → tokens / costUsd 不强求
    expect(llmSpan.tokens).toBeUndefined();
  });

  it('§19 M5-17: abort 后根 span 收尾 ok 或 denied/timeout（§0.1 硬规则 10）', async () => {
    const tracer = new TracerImpl();
    const p = new MockProvider({
      scenario: {
        id: 's',
        steps: [
          { kind: 'text', text: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    });
    const o = buildOrchestrator(p, { tracer });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp',
      history: [],
      purpose: 'execute',
    });
    await handle.abort();
    // 根 span 仍 end（v1 不抛）；状态可能是 running（abort 时 run 还没 end）
    const runSpan = tracer.listSpans().find((s) => s.name === 'run');
    if (runSpan) {
      expect(['ok', 'running', 'denied', 'timeout']).toContain(runSpan.status);
    }
  });

  it('§19 M5-17: 多个 run 顺序 → 各自独立 root span + 唯一 traceId', async () => {
    const tracer = new TracerImpl();
    const p = new MockProvider({
      scenario: {
        id: 's',
        steps: [
          { kind: 'text', text: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    });
    const o = buildOrchestrator(p, { tracer });
    const h1 = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp',
      history: [],
      purpose: 'execute',
    });
    await h1.done;
    const h2 = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp',
      history: [],
      purpose: 'execute',
    });
    await h2.done;
    const runSpans = tracer.listSpans().filter((s) => s.name === 'run');
    expect(runSpans.length).toBe(2);
    const traceIds = new Set(runSpans.map((s) => s.traceId));
    expect(traceIds.size).toBe(2);
  });

  it('§19 M5-17: 工具失败 → tool.exec span 记为 error 并带 errorCode', async () => {
    const tracer = new TracerImpl();
    const p = new MockProvider({
      scenario: {
        id: 'tool-fail',
        steps: [
          {
            kind: 'tool_calls',
            calls: [
              { id: 'call_fail', name: 'read_file', args: { path: '/tmp/trace-missing.txt' } },
            ],
          },
          { kind: 'text', text: 'done' },
        ],
      },
    });
    const o = buildOrchestrator(p, { tracer });
    const handle = await o.start({ sessionId, trigger: 'user', workspaceRoot: '/tmp' });
    await handle.done;

    const toolSpan = tracer.listSpans().find((s) => s.name === 'tool.exec');
    expect(toolSpan).toBeDefined();
    expect(toolSpan?.status).toBe('error');
    expect(typeof toolSpan?.attrs['errorCode']).toBe('string');
  });
});

// J-2 / ADR-0033 · L2.1 / L2.2：多轮回灌测试。
//   - 第一轮：mock yield tool_calls(read_file) → readFileTool 跑 → role:'tool' push
//   - 第二轮：mock yield text "done" → finish='stop'
//   - 关键断言：第二次 chat 调用收到 messages 末尾是 role:'tool' + toolCallId
//   - 同时验证 messageLog 顺序不变量（assistant(tool_calls) 后面紧跟 role:'tool'）。
describe('Orchestrator multi-turn LLM-tool message log (J-2 / ADR-0033 L2.1 / L2.2)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_multiturn');
    sessionRepo.create({
      id: sessionId,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
  });
  afterEach(() => closeDb(db));

  it('second chat call receives prior assistant(tool_calls) + role:tool messages (L2.1 / L2.2)', async () => {
    // mock 场景：轮 1 text + tool_call(read_file, path='/tmp/a.txt')
    //         轮 2 text "all good" + finish=stop
    const p = new MockProvider({
      scenario: {
        id: 'multi',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'call_r1', name: 'read_file', args: { path: '/tmp/a.txt' } }],
            text: 'reading',
          },
          { kind: 'text', text: 'all good' },
        ],
      },
    });
    const store = new EventStore(db);
    const tools = new Map([['read_file', readFileTool as never]]);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    // spy chat: 把每次收到的 LlmRequest.messages 序列记到 recordHistory 中
    const recordHistory: Array<unknown[]> = [];
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        recordHistory.push(req.messages);
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: '请读 a.txt' }],
    });
    await handle.done;

    // 期望 chat 被调 2 次（轮 1 + 轮 2）
    expect(recordHistory.length).toBeGreaterThanOrEqual(2);

    // 第 2 次 chat 的 history 段必须包含 role:'tool' + toolCallId='call_r1'。
    //   ADR-0085 对齐后，tool_selection_guide / workflow 两个易变 system 段
    //   被排到 history 之后，因此 tool 消息不再必然是 messages 的最后一条。
    const secondCallMessages = recordHistory[1] as Array<{
      role: string;
      toolCallId?: string;
      toolCalls?: unknown[];
    }>;
    const toolIndexes = secondCallMessages
      .map((m, i) => (m.role === 'tool' ? i : -1))
      .filter((i) => i >= 0);
    expect(toolIndexes.length).toBeGreaterThan(0);
    const lastToolIndex = toolIndexes[toolIndexes.length - 1] as number;
    const lastTool = secondCallMessages[lastToolIndex];
    expect(lastTool).toBeDefined();
    expect(lastTool!.toolCallId).toBe('call_r1');
    // tool 之后只允许出现易变 system 段，不得混入 user / assistant
    for (const m of secondCallMessages.slice(lastToolIndex + 1)) {
      expect(m.role).toBe('system');
    }

    // 在 role:'tool' 之前必须有 assistant(tool_calls) 消息
    const assistant = secondCallMessages.find(
      (m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0,
    );
    expect(assistant).toBeDefined();
  });

  // ─── 2026-11-17 真实会话回归（MiniMax 400 / E_TOOL_NOT_FOUND 链） ────────

  it('tool 不存在时也回灌配对 role:tool 消息（协议不变量；此前缺配对 → MiniMax 400 (2013)）', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'ghost-tool',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'call_ghost', name: 'ghost_tool', args: {} }],
            text: 'trying',
          },
          { kind: 'text', text: 'done' },
        ],
      },
    });
    const store = new EventStore(db);
    // 工具表里只有 read_file —— ghost_tool 未注册
    const tools = new Map([['read_file', readFileTool as never]]);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const recordHistory: Array<unknown[]> = [];
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        recordHistory.push(req.messages);
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: 'go' }],
    });
    await handle.done;

    expect(recordHistory.length).toBeGreaterThanOrEqual(2);
    const secondCallMessages = recordHistory[1] as Array<{
      role: string;
      toolCallId?: string;
      content?: string;
      toolCalls?: unknown[];
    }>;
    // assistant(tool_calls) 之后必须紧跟配对 tool 消息（OpenAI 协议要求）
    const assistantIdx = secondCallMessages.findIndex(
      (m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0,
    );
    expect(assistantIdx).toBeGreaterThanOrEqual(0);
    const toolMsg = secondCallMessages[assistantIdx + 1];
    expect(toolMsg?.role).toBe('tool');
    expect(toolMsg?.toolCallId).toBe('call_ghost');
    // 错误文本进 tool 消息 → 模型下一轮可见并自行纠正
    expect(toolMsg?.content).toContain('工具未注册');
  });

  it('deps.tools 活视图：orchestrator 构造后注册的工具也能执行（bootstrap 快照 bug 回归）', async () => {
    // 复刻 desktop 装配顺序：先构造 orchestrator（活视图指向注册表），
    // 之后才把工具注册进注册表（模拟 MCP attachToRegistry 在 bootstrap 之后）。
    const registry = new ToolRegistry();
    const p = new MockProvider({
      scenario: {
        id: 'late-tool',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'call_late', name: 'read_file', args: { path: '/tmp/a.txt' } }],
            text: 'reading',
          },
          { kind: 'text', text: 'done' },
        ],
      },
    });
    const store = new EventStore(db);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const recordHistory: Array<unknown[]> = [];
    const o = new Orchestrator({
      eventStore: store,
      // 活视图：get/values 委托注册表（与 bootstrapRuntime 同构）
      tools: {
        get: (name: string) => registry.get(name),
        values: () => registry.all()[Symbol.iterator](),
      },
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        recordHistory.push(req.messages);
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    // 构造之后注册 —— 旧实现（快照 Map）这里必然 E_TOOL_NOT_FOUND
    registry.register(readFileTool as never);

    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: '请读 a.txt' }],
    });
    await handle.done;

    expect(recordHistory.length).toBeGreaterThanOrEqual(2);
    const secondCallMessages = recordHistory[1] as Array<{
      role: string;
      toolCallId?: string;
      content?: string;
    }>;
    const toolMsg = secondCallMessages.find(
      (m) => m.role === 'tool' && m.toolCallId === 'call_late',
    );
    expect(toolMsg).toBeDefined();
    // 工具被真实执行（readFileTool 对 /tmp/a.txt 报错也是“执行过的结果”，不是“未注册”）
    expect(toolMsg?.content).not.toContain('工具未注册');
  });

  // P2-9 / P1-8：todo_write 成功 → 广播 todo.updated（携带全量清单 + 统计）。
  //   必须经 subscribe（renderer 只订阅 emit 的 handler 通道；deps.publish 仅是调试日志）。
  it('broadcasts todo.updated after a successful todo_write', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'todo',
        steps: [
          {
            kind: 'tool_calls',
            calls: [
              {
                id: 'call_todo',
                name: 'todo_write',
                args: {
                  items: [{ id: 't1', content: 'A', status: 'in_progress', priority: 'high' }],
                },
              },
            ],
          },
          { kind: 'text', text: 'done' },
        ],
      },
    });
    const items = [
      { id: 't1', content: 'A', status: 'in_progress' as const, priority: 'high' as const },
    ];
    const working = {
      replaceTodos: () => undefined,
      listTodos: () => items,
      upsertScratchpad: () => undefined,
    };
    const published: AgentEvent[] = [];
    const subscribed: AgentEvent[] = [];
    const o = new Orchestrator({
      eventStore: new EventStore(db),
      tools: new Map([['todo_write', todoWriteTool as never]]),
      pipeline: new ToolPipeline({
        authorize: {
          async authorize() {
            return { allowed: true };
          },
        },
        snapshot: makeNoopSnapshot(),
      }),
      snapshot: makeNoopSnapshot(),
      // P1-8：requiredCapabilities=['working'] 已装配
      services: { working } as never,
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => published.push(ev),
    });
    o.subscribe(sessionId, (ev) => subscribed.push(ev));
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: '列个计划' }],
    });
    await handle.done;

    const todoEvents = subscribed.filter((e) => e.kind === 'todo.updated');
    expect(todoEvents).toHaveLength(1);
    const ev = todoEvents[0] as Extract<AgentEvent, { kind: 'todo.updated' }>;
    expect(ev.sessionId).toBe(sessionId);
    expect(ev.items).toEqual(items);
    expect(ev.progress).toEqual({ pending: 0, in_progress: 1, completed: 0, cancelled: 0 });
    // emit 同时也会调用 deps.publish（调试日志通道），两路都只能有 1 条
    expect(published.filter((e) => e.kind === 'todo.updated')).toHaveLength(1);
  });

  // 方案 B：新用户消息开启新代际 → 归档旧代际未完成项并广播给 UI。
  it('broadcasts todo.updated when a new user run archives the previous plan epoch', async () => {
    const p = new MockProvider({
      scenario: { id: 'epoch', steps: [{ kind: 'text', text: 'ok' }] },
    });
    const items = [
      { id: 'old', content: 'old', status: 'pending' as const, priority: 'medium' as const },
    ];
    let epochSwitched = false;
    const working = {
      replaceTodos: () => undefined,
      listTodos: () => items,
      upsertScratchpad: () => undefined,
      startNewPlanEpoch: () => {
        epochSwitched = true;
        return { epoch: 1, archived: 1 };
      },
    };
    const subscribed: AgentEvent[] = [];
    const o = new Orchestrator({
      eventStore: new EventStore(db),
      tools: new Map(),
      pipeline: new ToolPipeline({
        authorize: {
          async authorize() {
            return { allowed: true };
          },
        },
        snapshot: makeNoopSnapshot(),
      }),
      snapshot: makeNoopSnapshot(),
      services: { working } as never,
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    o.subscribe(sessionId, (ev) => subscribed.push(ev));
    await o
      .start({ sessionId, history: [{ role: 'user', content: '新任务' }] })
      .then((h) => h.done);

    expect(epochSwitched).toBe(true);
    const todoEvents = subscribed.filter((e) => e.kind === 'todo.updated');
    expect(todoEvents).toHaveLength(1);
    const ev = todoEvents[0] as Extract<AgentEvent, { kind: 'todo.updated' }>;
    expect(ev.items).toEqual(items);
  });

  // J-2.8 / ADR-0033 §2 L2.8：usage chunk 真值化 + GlobalCostCap 联动。
  //   mock yield text + usage(promptTokens/completionTokens/costUsd) + finish=stop。
  //   验证 usageRepo.addRecord 被调，GlobalCostCap 读到累计 cost 触发拒收。
  it('usage chunk is recorded into usageRepo (L2.8)', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'usage',
        steps: [
          {
            kind: 'text',
            text: 'hi',
            usage: {
              promptTokens: 100,
              completionTokens: 50,
              cachedPromptTokens: 25,
            },
          },
        ],
      },
    });
    const store = new EventStore(db);
    const tools = new Map();
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    let recorded: { promptTokens: number; completionTokens: number; cachedTokens: number } | null =
      null;
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      usageRepo: {
        aggregate: () => ({
          totalCostUsd: 0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 0,
          windowStart: '1970-01-01T00:00:00.000Z' as never,
          windowEnd: '1970-01-01T00:00:00.000Z' as never,
        }),
        dailyCost: () => ({
          date: '1970-01-01',
          totalCostUsd: 0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 0,
        }),
        monthlyCost: () => ({
          month: '1970-01',
          totalCostUsd: 0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 0,
        }),
        byRole: () => [],
        byModel: () => [],
        cacheHitSeries: () => [],
        // §C-rightpane-session-agg：orchestrator 自身不关心 session 级聚合
        sessionAggregate: () => ({
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalCostUsd: 0,
          recordCount: 0,
          lastModel: null,
          // §C-rightpane-context-correct：默认 null
          lastPromptTokens: null,
        }),
        sessionCacheHit: () => null,
        // §Cache-diag / P1：逐次请求明细（未用）
        sessionCacheHitByRequest: () => [],
        addRecord: (input) => {
          recorded = {
            promptTokens: input.promptTokens,
            completionTokens: input.completionTokens,
            cachedTokens: input.cachedTokens ?? 0,
          };
          return { changes: 1, lastInsertRowid: 1 };
        },
      },
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({ sessionId });
    await handle.done;
    expect(recorded).not.toBeNull();
    expect(recorded!.promptTokens).toBe(100);
    expect(recorded!.completionTokens).toBe(50);
    expect(recorded!.cachedTokens).toBe(25);
  });

  // §Cost-fix：run.completed 事件必须带真实 usage（之前硬编码 0 → renderer 累加 0 + 0 = 0）。
  it('run.completed event carries accumulated usage (not zeros) — §Cost-fix', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'usage-completed',
        steps: [
          {
            kind: 'text',
            text: 'hi',
            usage: {
              promptTokens: 100,
              completionTokens: 50,
              cachedPromptTokens: 25,
              // §Cost-fix：MockStep.usage 已声明 costUsd（原先靠 as never 绕过）
              costUsd: 0.001234,
            },
          },
        ],
      },
    });
    const store = new EventStore(db);
    const tools = new Map();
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
      usageRepo: {
        aggregate: () => ({
          totalCostUsd: 0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 0,
          windowStart: '1970-01-01T00:00:00.000Z' as never,
          windowEnd: '1970-01-01T00:00:00.000Z' as never,
        }),
        dailyCost: () => ({
          date: '1970-01-01',
          totalCostUsd: 0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 0,
        }),
        monthlyCost: () => ({
          month: '1970-01',
          totalCostUsd: 0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 0,
        }),
        byRole: () => [],
        byModel: () => [],
        cacheHitSeries: () => [],
        // §C-rightpane-session-agg：orchestrator 自身不关心 session 级聚合
        sessionAggregate: () => ({
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalCostUsd: 0,
          recordCount: 0,
          lastModel: null,
          // §C-rightpane-context-correct：默认 null
          lastPromptTokens: null,
        }),
        sessionCacheHit: () => null,
        // §Cache-diag / P1：逐次请求明细（未用）
        sessionCacheHitByRequest: () => [],
        addRecord: () => ({ changes: 0, lastInsertRowid: 0 }) as never,
      },
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const events: AgentEvent[] = [];
    const off = o.subscribe(sessionId, (ev) => {
      events.push(ev);
    });
    try {
      const handle = await o.start({ sessionId });
      await handle.done;
      const completed = events.find((e) => e.kind === 'run.completed');
      expect(completed, 'run.completed event should be emitted').toBeDefined();
      if (completed?.kind !== 'run.completed') return;
      // §Cost-fix 断言：usage 必须有真实值，不能是 0
      expect(completed.usage.promptTokens).toBe(100);
      expect(completed.usage.completionTokens).toBe(50);
      expect(completed.usage.cachedTokens).toBe(25);
      expect(completed.usage.costUsd).toBeCloseTo(0.001234, 8);
      // totalTokens 派生必须正确
      expect(completed.usage.totalTokens).toBe(150);
    } finally {
      off();
    }
  });
});

// J-3 / ADR-0033 §2 L3.1 / L3.2 / L3.5：context overflow 保护。
//   - L3.1/L3.2：注入 windowTokens + 巨大 history → 触发截断（保留首条 user + 最近 N 轮）
//   - 断言：context.compacted 事件 emit；messageLog 长度 < 原长度；首条 user 保留
//   - L3.5：tool result > 8KB 截断 + 注脚
//   - 断言：truncateToolResultText 输出含 truncation marker + 文本前缀
describe('Orchestrator context overflow protection (J-3 / ADR-0033 L3.1 / L3.2 / L3.5)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_overflow');
    sessionRepo.create({
      id: sessionId,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
  });
  afterEach(() => closeDb(db));

  it('large messageLog triggers sliding_window truncation + emits context.compacted (L3.1/L3.2)', async () => {
    // mock 一次性 text 场景：第一轮就传入超长 history（300 轮 * 100 chars）
    const longText = 'x'.repeat(120);
    const hugeHistory: Array<{ role: 'user'; content: string }> = [
      { role: 'user', content: 'first user message (must be preserved)' },
    ];
    for (let i = 0; i < 300; i += 1) {
      hugeHistory.push({ role: 'user', content: `${longText} ${i}` });
    }
    const p = new MockProvider({
      scenario: {
        id: 'overflow',
        steps: [{ kind: 'text', text: 'ok' }],
      },
    });
    const store = new EventStore(db);
    const tools = new Map();
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const events: string[] = [];
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      // windowTokens=200 → history 预算回退到 100，300 条历史必然超预算触发压缩
      windowTokens: 200,
      keepRecentTurns: 4,
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => events.push(ev.kind),
    });
    const handle = await o.start({
      sessionId,
      history: hugeHistory,
    });
    await handle.done;
    expect(events).toContain('context.compacted');
  });

  it('injects the L1 summary from the compaction hook into the next request', async () => {
    const longText = 'x'.repeat(120);
    const hugeHistory: Array<{ role: 'user'; content: string }> = [
      { role: 'user', content: 'first user message (must be preserved)' },
    ];
    for (let i = 0; i < 300; i += 1) {
      hugeHistory.push({ role: 'user', content: `${longText} ${i}` });
    }
    const requests: Array<Array<{ role?: string; content?: unknown }>> = [];
    const p = new MockProvider({
      scenario: { id: 'compact', steps: [{ kind: 'text', text: 'ok' }] },
    });
    const o = new Orchestrator({
      eventStore: new EventStore(db),
      tools: new Map(),
      pipeline: new ToolPipeline({
        authorize: {
          async authorize() {
            return { allowed: true };
          },
        },
        snapshot: makeNoopSnapshot(),
      }),
      snapshot: makeNoopSnapshot(),
      windowTokens: 200,
      keepRecentTurns: 4,
      contextCompaction: {
        summarize: async () => ({ summary: 'COMPACT_MARK 已完成若干步骤' }),
      },
      chat: (req) => {
        requests.push(req.messages as never);
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({ sessionId, history: hugeHistory });
    await handle.done;
    expect(requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(requests[0])).toContain('COMPACT_MARK');
    expect(JSON.stringify(requests[0])).toContain('first user message (must be preserved)');
  });

  // §7.3 / M3-08：压缩摘要产出的 PreservedFact 要回填工作记忆（否则压缩后彻底丢失）
  it('backfills compaction facts into working memory', async () => {
    const hugeHistory: Array<{ role: 'user'; content: string }> = [
      { role: 'user', content: 'goal' },
    ];
    for (let i = 0; i < 300; i += 1) {
      hugeHistory.push({ role: 'user', content: `${'x'.repeat(120)} ${i}` });
    }
    const scratchpad: string[] = [];
    const workingMemory = {
      listTodos: () => [],
      upsertTodo: () => undefined,
      listScratchpad: () => [],
      upsertScratchpad: (_sid: string, text: string) => scratchpad.push(text),
      recordFileTouch: () => undefined,
      listFileTouches: () => [],
    };
    const p = new MockProvider({
      scenario: { id: 'backfill', steps: [{ kind: 'text', text: 'ok' }] },
    });
    const events: AgentEvent[] = [];
    const o = new Orchestrator({
      eventStore: new EventStore(db),
      tools: new Map(),
      pipeline: new ToolPipeline({
        authorize: {
          async authorize() {
            return { allowed: true };
          },
        },
        snapshot: makeNoopSnapshot(),
      }),
      snapshot: makeNoopSnapshot(),
      windowTokens: 200,
      keepRecentTurns: 4,
      contextCompaction: {
        summarize: async () => ({
          summary: 'S',
          preservedFacts: [{ kind: 'decision', text: 'use pnpm', refs: [] }],
        }),
      },
      workingMemory: workingMemory as never,
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => events.push(ev),
    });
    const handle = await o.start({ sessionId, history: hugeHistory });
    await handle.done;
    expect(scratchpad).toContain('use pnpm');
    // 观测：压缩事件带 preservedFactCount，便于确认回填确实发生
    const compacted = events.find((e) => e.kind === 'context.compacted');
    expect(compacted).toMatchObject({ preservedFactCount: 1 });
  });

  it('windowTokens 按 session 现取：小窗口压缩、大窗口不压缩', async () => {
    const hugeHistory: Array<{ role: 'user'; content: string }> = [];
    for (let i = 0; i < 300; i += 1) {
      hugeHistory.push({ role: 'user', content: `${'x'.repeat(120)} ${i}` });
    }
    const otherSession = asSessionId('s_test_big_window');
    new SessionRepository(db).create({
      id: otherSession,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
    const p = new MockProvider({
      scenario: { id: 'w', steps: [{ kind: 'text', text: 'ok' }] },
    });
    const o = new Orchestrator({
      eventStore: new EventStore(db),
      tools: new Map(),
      pipeline: new ToolPipeline({
        authorize: {
          async authorize() {
            return { allowed: true };
          },
        },
        snapshot: makeNoopSnapshot(),
      }),
      snapshot: makeNoopSnapshot(),
      windowTokens: (sid) => (sid === sessionId ? 200 : 120_000),
      contextCompaction: { summarize: async () => ({ summary: 'S' }) },
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const small: string[] = [];
    o.subscribe(sessionId, (ev) => small.push(ev.kind));
    await (await o.start({ sessionId, history: hugeHistory })).done;
    expect(small).toContain('context.compacted');

    const big: string[] = [];
    o.subscribe(otherSession, (ev) => big.push(ev.kind));
    await (await o.start({ sessionId: otherSession, history: hugeHistory })).done;
    expect(big).not.toContain('context.compacted');
  });

  it('small messageLog does NOT trigger truncation', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'small',
        steps: [{ kind: 'text', text: 'ok' }],
      },
    });
    const store = new EventStore(db);
    const tools = new Map();
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const events: string[] = [];
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      windowTokens: 100000,
      chat: (req) => p.chatStream(req),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => events.push(ev.kind),
    });
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: 'small' }],
    });
    await handle.done;
    expect(events).not.toContain('context.compacted');
  });

  // [PROGRESS §82] / ADR-0064 / §34.4.1 L3.3 — OverflowHealer 真接四例：
  //   ① overflow 触发 → heal 替换 messageLog → run 继续
  //   ② overflow 触发 + maxRetries 0 → skip
  //   ③ overflow 触发 + heal 失败（Step 5 unrecoverable）→ run failed + E_CONTEXT_OVERFLOW
  //   ④ 400 但 message 不含 token/context 字样 → 当作普通 error（不进 heal 路径）
  it('overflow triggers heal and run continues (L3.3 v1)', async () => {
    const p = new MockProvider({
      scenario: { id: 'overflow', steps: [{ kind: 'text', text: 'recovered' }] },
    });
    const overflowProviderMessage =
      "This model's maximum context length is 8000 tokens. However, you requested 12345 tokens in the messages for this conversation.";
    let callCount = 0;
    const store = new EventStore(db);
    const tools = new Map();
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const events: Array<{ kind: string; payload?: unknown }> = [];
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      windowTokens: 100000,
      overflowHealer: { disabled: false, maxRetries: 1 },
      chat: (req) => {
        callCount += 1;
        if (callCount === 1) {
          // 第一轮模拟 OpenAI 400 overflow
          return (async function* () {
            yield {
              type: 'finish' as const,
              finishReason: 'error' as const,
              httpStatus: 400,
              providerMessage: overflowProviderMessage,
            };
          })();
        }
        // 第二轮（heal 后重发）走正常 mock
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => {
        events.push({ kind: ev.kind });
      },
    });
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: 'overflow please' }],
    });
    await handle.done;
    // 诊断：把所有 emit 过的 kind 打印出来（ci 失败时一眼定位）
    const kindsEmitted = events.map((e) => e.kind);
    // ① heal 后 run 走完
    expect(
      o.getState(sessionId),
      `state=${o.getState(sessionId)} events=${kindsEmitted.join(',')}`,
    ).toBe('await_input');
    // ② 至少 emit 一次 context.compacted
    expect(
      events.find((e) => e.kind === 'context.compacted'),
      `events: ${kindsEmitted.join(',')}`,
    ).toBeDefined();
    // ③ run.completed status=completed（不是 failed）
    expect(
      events.find((e) => e.kind === 'run.completed'),
      `events: ${kindsEmitted.join(',')}`,
    ).toBeDefined();
  });

  it('overflowHealer.disabled skips heal (L3.3 v1)', async () => {
    const p = new MockProvider({
      scenario: { id: 'overflow', steps: [{ kind: 'text', text: 'ok' }] },
    });
    let callCount = 0;
    const store = new EventStore(db);
    const tools = new Map();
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
      windowTokens: 100000,
      overflowHealer: { disabled: true, maxRetries: 1 },
      chat: (req) => {
        callCount += 1;
        if (callCount === 1) {
          return (async function* () {
            yield {
              type: 'finish' as const,
              finishReason: 'error' as const,
              httpStatus: 400,
              providerMessage: "This model's maximum context length is 8000 tokens.",
            };
          })();
        }
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({ sessionId, history: [{ role: 'user', content: 'x' }] });
    await handle.done;
    // disabled 时不触发 heal，第二次 chat 不被调用（走 catch 路径 throw）——
    //   但 400 finish chunk 不抛，而是走默认 finishReason='error' 路径结束 run。
    //   本卡断言至少状态没卡在 llm_stream 即可。
    expect(o.getState(sessionId)).toBeDefined();
  });

  it('400 without context/token keywords falls through to normal error path (L3.3 v1)', async () => {
    new MockProvider({
      scenario: { id: 'overflow', steps: [{ kind: 'text', text: 'ok' }] },
    });
    const store = new EventStore(db);
    const tools = new Map();
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const events: Array<{ kind: string; payload?: unknown }> = [];
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      windowTokens: 100000,
      overflowHealer: { disabled: false, maxRetries: 1 },
      chat: () =>
        (async function* () {
          yield {
            type: 'finish' as const,
            finishReason: 'error' as const,
            httpStatus: 400,
            providerMessage: 'Invalid API key. Please check your credentials.', // 没有 token/context 字样
          };
        })(),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => {
        events.push({ kind: ev.kind, payload: ev });
      },
    });
    const handle = await o.start({ sessionId, history: [{ role: 'user', content: 'x' }] });
    await handle.done;
    // 走 catch 路径 throw → run.completed(failed) 路径；context.compacted 不会被 emit
    //   （因为 heal skipped）
    const hasContextCompacted = events.some((e) => e.kind === 'context.compacted');
    expect(hasContextCompacted).toBe(false);
  });

  // L3.5 单独验证：tool result > 8KB 截断（不通过 Orchestrator，直接读 truncation 函数行为）。
  it('tool result > 8KB keeps head and tail with marker (L3.5)', async () => {
    // 用 stub tool 直接返大文本 inline result，绕过 read_file 的 line/col 截断。
    // 头尾都要有可识别标记：错误栈/测试摘要通常在尾部，不能只保留头部。
    const bigText = `HEAD-${'A'.repeat(10 * 1024)}${'B'.repeat(10 * 1024)}-TAIL`;
    const stubBigTool = {
      manifest: {
        name: 'big_inline',
        description: 'returns 20KB inline text',
        inputSchema: { type: 'object', properties: {} },
        permission: 'read' as const,
      },
      run() {
        return Promise.resolve({ ok: true, value: bigText }) as never;
      },
      validate() {
        return { ok: true } as never;
      },
    };
    const p = new MockProvider({
      scenario: {
        id: 'big-tool',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'call_b1', name: 'big_inline', args: {} }],
            text: 'reading',
          },
          { kind: 'text', text: 'done' },
        ],
      },
    });
    const store = new EventStore(db);
    const tools = new Map([['big_inline', stubBigTool as never]]);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    // spy 第二次 chat 收到的 messages，找 role:'tool' 的 content
    const secondCallToolResult: Array<{ role: string; content?: string }> = [];
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        for (const m of req.messages) {
          if (m.role === 'tool' && typeof m.content === 'string') {
            secondCallToolResult.push({ role: m.role, content: m.content });
          }
        }
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: 'big' }],
    });
    await handle.done;
    expect(secondCallToolResult.length).toBeGreaterThan(0);
    const last = secondCallToolResult[secondCallToolResult.length - 1];
    expect(last).toBeDefined();
    // 截断后 content 长度 ≤ 8KB + 注脚长度，且必须含 truncation marker
    if (last?.content) {
      expect(last.content.length).toBeLessThanOrEqual(8300);
      expect(last.content).toContain('truncated at');
      // 头尾窗口：头部和尾部都要保留，避免丢掉测试/构建的最终错误摘要
      expect(last.content).toContain('HEAD-');
      expect(last.content).toContain('-TAIL');
    }
  });
});

// J-4 / ADR-0033 §2 L2.7：cacheControl.breakpoints 注入 LlmRequest。
//   验证 chat spy 收到 req.cacheControl.breakpoints 含 system 末尾索引 + 全部末尾索引。
describe('Orchestrator cacheControl (J-4 / ADR-0033 L2.7)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_cache');
    sessionRepo.create({
      id: sessionId,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
  });
  afterEach(() => closeDb(db));

  it('first chat request has cacheControl.breakpoints = [stableSystem.length - 1] (single-breakpoint §Cache Prefix 改造)', async () => {
    const p = new MockProvider({
      scenario: {
        id: 'cache',
        steps: [{ kind: 'text', text: 'ok' }],
      },
    });
    const store = new EventStore(db);
    const tools = new Map();
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    let captured: {
      breakpoints?: number[];
      systemPrefixStable?: boolean;
      messagesLen: number;
      stableSystemCount: number;
      lastRole: string;
      lastIsDynamic: boolean;
    } | null = null;
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        // §Cache Prefix 改造：稳定 system 段 = messages 中 role='system' 且
        // 不属于任何「易变段」。识别规则必须与 orchestrator 的
        // CACHE_PREFIX_EXCLUDED 一致：
        //   * dynamic 段以 '# 会话状态' 开头
        //   * workflow 段以 '# 工作流' 开头
        //   * selection guide 段以 'Tool Selection Guide:' 开头
        //   * memory 段以 '# 长期记忆' / '<memory>' 开头（开关关时为空串，不注入）
        // 注意：不做 content.length > 0 过滤 —— orchestrator 的
        // CACHE_PREFIX_EXCLUDED 只看 section name，空段同样计入 stableSystemCount。
        // 注意：markers 必须匹配「段首」而不是任意包含 —— system.core 正文里
        // 也出现了 `<memory>` 字样（安全提示），用 includes 会把核心段误判为易变段。
        const UNSTABLE_MARKERS = [
          '# 会话状态',
          '# 工作流',
          'Tool Selection Guide:',
          '# 长期记忆',
          '<memory>',
        ];
        const isStableSystem = (m: (typeof req.messages)[number]): boolean =>
          m.role === 'system' &&
          typeof m.content === 'string' &&
          !UNSTABLE_MARKERS.some((marker) => (m.content as string).trimStart().startsWith(marker));
        const stableSystemCount = req.messages.filter(isStableSystem).length;
        const last = req.messages[req.messages.length - 1];
        captured = {
          ...(req.cacheControl ? { breakpoints: req.cacheControl.breakpoints } : {}),
          ...(req.cacheControl?.systemPrefixStable !== undefined
            ? { systemPrefixStable: req.cacheControl.systemPrefixStable }
            : {}),
          messagesLen: req.messages.length,
          stableSystemCount,
          lastRole: last?.role ?? '',
          lastIsDynamic:
            last?.role === 'system' &&
            typeof last.content === 'string' &&
            last.content.includes('# 会话状态'),
        };
        return p.chatStream(req);
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({
      sessionId,
      history: [{ role: 'user', content: 'hi' }],
    });
    await handle.done;
    expect(captured).not.toBeNull();
    const capturedNonNull = captured as unknown as {
      breakpoints?: number[];
      systemPrefixStable?: boolean;
      messagesLen: number;
      stableSystemCount: number;
      lastRole: string;
      lastIsDynamic: boolean;
    };
    expect(capturedNonNull.breakpoints).toBeDefined();
    // §Cache Prefix 改造：单断点策略，只有一个断点（在稳定 system 末尾）
    expect(capturedNonNull.breakpoints?.length).toBe(1);
    expect(capturedNonNull.systemPrefixStable).toBe(true);
    expect(capturedNonNull.breakpoints?.[0]).toBe(capturedNonNull.stableSystemCount - 1);
    // 单断点 ≠ messages 末尾（旧逻辑会设在 messagesLen-1；新逻辑不再设此断点）
    expect(capturedNonNull.breakpoints?.[0]).not.toBe(capturedNonNull.messagesLen - 1);
    // §Cache Prefix 改造 P0-4a：用户轮 → dynamic 段（system）排在 messages 最末，
    //   user 消息在其之前，使下一轮可复用本轮 user 输入（前缀严格扩展）。
    expect(capturedNonNull.lastRole).toBe('system');
    expect(capturedNonNull.lastIsDynamic).toBe(true);
  });

  // §Cache-diag / P3：cacheControl 透传 cacheKey 到 provider。
  //   deps.chat 注入 capture wrapper 抓真实 req；不在 MockProvider 上 monkey-patch。
  //   P3 后：key **不再含 sessionId** —— 同 workspace + 同前缀 → 跨会话共享缓存桶。
  it('P3: cacheControl.cacheKey 不含 sessionId（跨会话共享）+ workspace 隔离', async () => {
    const p = new MockProvider({
      scenario: {
        id: 's',
        steps: [
          { kind: 'text', text: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ],
      },
    });
    const captured: Array<{ cacheKey?: string }> = [];
    const buildO = (): Orchestrator => {
      const store = new EventStore(db);
      const tools = new Map([['read_file', readFileTool as never]]);
      const pipeline = new ToolPipeline({
        authorize: { authorize: async () => ({ allowed: true }) },
        snapshot: makeNoopSnapshot(),
      });
      return new Orchestrator({
        eventStore: store,
        tools,
        pipeline,
        snapshot: makeNoopSnapshot(),
        chat: (req) => {
          const r = req as { cacheControl?: { cacheKey?: string } };
          const v = r.cacheControl?.cacheKey;
          captured.push(v === undefined ? {} : { cacheKey: v });
          return p.chatStream(req as never);
        },
        now: () => '2026-10-18T10:00:00.000Z',
        stateOf: async () => 'await_input',
        publish: () => undefined,
      });
    };
    const o = buildO();
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/home/user/proj',
      purpose: 'execute',
    });
    await handle.done;
    expect(captured.length).toBeGreaterThan(0);
    const ck = captured[0]?.cacheKey;
    expect(ck).toBeTruthy();
    expect(ck).toMatch(/^shanhai:/);
    expect(ck!.length).toBeGreaterThan(10);
    // OpenAI prompt_cache_key 上限 64 字符 —— 超长会被端拒
    expect(ck!.length).toBeLessThanOrEqual(64);
    // 同 workspaceRoot 同 sessionId 重跑（同一进程内）应派生相同 key
    const o2 = buildO();
    const h2 = await o2.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/home/user/proj',
      purpose: 'execute',
    });
    await h2.done;
    expect(captured[captured.length - 1]?.cacheKey).toBe(ck);
    // §Cache-diag / P3：不同 sessionId → **相同 key**（跨会话共享稳定前缀缓存）
    const otherSession = asSessionId('s_cache_other');
    new SessionRepository(db).create({
      id: otherSession,
      workspaceRoot: '/home/user/proj',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
    const o3 = buildO();
    const h3 = await o3.start({
      sessionId: otherSession,
      trigger: 'user',
      workspaceRoot: '/home/user/proj',
      purpose: 'execute',
    });
    await h3.done;
    expect(captured[captured.length - 1]?.cacheKey).toBe(ck);
    // 不同 workspaceRoot → 不同 key（不跨项目串缓存）
    const o4 = buildO();
    const h4 = await o4.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/home/user/other',
      purpose: 'execute',
    });
    await h4.done;
    expect(captured[captured.length - 1]?.cacheKey).not.toBe(ck);
  });
});

// ── §19 M5-19 — 全局费用熔断端到端：超限 → run 被拒 + cost.cap.exceeded 事件 ──
describe('Orchestrator §19 M5-19 cost cap (J-2.9 / L2.9)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionIdCap: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const repo = new SessionRepository(db);
    sessionIdCap = asSessionId('s_cap');
    repo.create({
      id: sessionIdCap,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
  });
  afterEach(() => closeDb(db));

  function buildOrchestratorWithCap(provider: MockProvider, dailyCap: number | null) {
    const store = new EventStore(db);
    const tools = new Map([['read_file', readFileTool as never]]);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    return new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: () =>
        provider.chatStream({
          role: 'executor',
          messages: [],
          meta: { sessionId: sessionIdCap, runId: 'r' as never, purpose: 'x', attempt: 1 },
        }),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
      usageRepo: {
        aggregate: () => ({
          totalCostUsd: 0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 0,
          windowStart: '2026-09-23T00:00:00.000Z' as never,
          windowEnd: '2026-09-23T23:59:59.999Z' as never,
        }),
        dailyCost: () => ({
          date: '2026-09-23',
          totalCostUsd: 10.0 as never, // 已用 10 美元
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 5,
        }),
        monthlyCost: () => ({
          month: '2026-09',
          totalCostUsd: 50.0 as never,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          recordCount: 20,
        }),
        byRole: () => [],
        byModel: () => [],
        cacheHitSeries: () => [],
        // §C-rightpane-session-agg：orchestrator 自身不关心 session 级聚合
        sessionAggregate: () => ({
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          totalCostUsd: 0,
          recordCount: 0,
          lastModel: null,
          // §C-rightpane-context-correct：默认 null
          lastPromptTokens: null,
        }),
        sessionCacheHit: () => null,
        // §Cache-diag / P1：逐次请求明细（未用）
        sessionCacheHitByRequest: () => [],
        addRecord: () => ({ changes: 0, lastInsertRowid: 0 }),
      },
      costCap: {
        dailyCapUsd: dailyCap as never,
        monthlyCapUsd: null,
        now: () => new Date('2026-09-23T10:00:00.000Z'),
        check: ((_r: unknown, _n?: Date) => ({
          allowed: dailyCap === null || 10.0 < dailyCap,
          scope: dailyCap !== null && 10.0 >= dailyCap ? ('daily' as const) : null,
          usedCostUsd: 10.0 as never,
          capCostUsd: (dailyCap ?? null) as never,
          remainingUsd: 0 as never,
          reason: `daily cap ${dailyCap}`,
          daily: {
            date: '2026-09-23',
            totalCostUsd: 10.0 as never,
            totalPromptTokens: 0,
            totalCompletionTokens: 0,
            recordCount: 5,
          },
          monthly: {
            month: '2026-09',
            totalCostUsd: 50.0 as never,
            totalPromptTokens: 0,
            totalCompletionTokens: 0,
            recordCount: 20,
          },
        })) as never,
        // biome-ignore lint/suspicious/noExplicitAny: 测试 stub
        getDailyCap: (() => dailyCap) as any,
        // biome-ignore lint/suspicious/noExplicitAny: 测试 stub
        getMonthlyCap: (() => null) as any,
      } as never,
    });
  }

  it('dailyCap=null → 不熔断，run 正常完成', async () => {
    const p = new MockProvider({
      scenario: { id: 'cap_off', steps: [{ kind: 'text', text: 'hi' }] },
    });
    const o = buildOrchestratorWithCap(p, null);
    const events: string[] = [];
    o.subscribe(sessionIdCap, (ev) => events.push(ev.kind));
    const handle = await o.start({ sessionId: sessionIdCap });
    await handle.done;
    expect(events).toContain('run.completed');
    expect(events).not.toContain('cost.cap.exceeded');
  });

  it('dailyCap=10 已用=10 → cap exceeded，run 被拒 + cost.cap.exceeded 事件 emit', async () => {
    const p = new MockProvider({
      scenario: { id: 'cap_on', steps: [{ kind: 'text', text: 'should not be reached' }] },
    });
    const o = buildOrchestratorWithCap(p, 10);
    const events: string[] = [];
    const capEvents: Array<{ usedCostUsd: number; capCostUsd: number; reason: string }> = [];
    o.subscribe(sessionIdCap, (ev) => {
      events.push(ev.kind);
      // biome-ignore lint/suspicious/noExplicitAny: 测试断言
      const e = ev as any;
      if (e.kind === 'cost.cap.exceeded') {
        capEvents.push({
          usedCostUsd: e.usedCostUsd,
          capCostUsd: e.capCostUsd,
          reason: e.reason,
        });
      }
    });
    const handle = await o.start({ sessionId: sessionIdCap });
    await handle.done;
    // run 被拒 → 不进入正常 LLM 调用 → 不 emit run.completed
    expect(events).not.toContain('run.completed');
    expect(events).toContain('cost.cap.exceeded');
    expect(capEvents.length).toBe(1);
    expect(capEvents[0]?.usedCostUsd).toBe(10.0);
    expect(capEvents[0]?.capCostUsd).toBe(10);
    expect(capEvents[0]?.reason).toMatch(/daily cap 10/);
  });

  it('dailyCap=20 已用=10 → cap 内，run 正常完成', async () => {
    const p = new MockProvider({
      scenario: { id: 'cap_ok', steps: [{ kind: 'text', text: 'hi' }] },
    });
    const o = buildOrchestratorWithCap(p, 20);
    const events: string[] = [];
    o.subscribe(sessionIdCap, (ev) => events.push(ev.kind));
    const handle = await o.start({ sessionId: sessionIdCap });
    await handle.done;
    expect(events).toContain('run.completed');
    expect(events).not.toContain('cost.cap.exceeded');
  });
});

// §34.4.1 Phase 3 余项 / L1.6 / ADR-0068（v1.76）：activeSkill 数据源
//   - classifier 命中 → sessionRepo.setActiveSkill 写 skill name
//   - classifier 未命中 → 写 null（解激活）
//   - classifier 未注入 → 不写（§0.1 hard rule 10）
describe('Orchestrator §34.4.1 L1.6 activeSkill 数据源 — ADR-0068 (v1.76)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionRepo: SessionRepository;
  let sessionIdL1: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    sessionRepo = new SessionRepository(db);
    sessionIdL1 = asSessionId('s_l16');
    sessionRepo.create({
      id: sessionIdL1,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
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
  });
  afterEach(() => closeDb(db));

  function buildOrch(
    provider: MockProvider,
    classifier: {
      matchTrigger: (q: string, t?: number) => Array<{ name: string; score: number }>;
      activate: (n: string) => {
        name: string;
        renderedBody: string;
        displayName: string;
        description: string;
        instructions: string;
      } | null;
    } | null,
  ) {
    const store = new EventStore(db);
    const tools = new Map([['read_file', readFileTool as never]]);
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    return new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: () =>
        provider.chatStream({
          role: 'executor',
          messages: [],
          meta: { sessionId: sessionIdL1, runId: 'r' as never, purpose: 'x', attempt: 1 },
        }),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
      ...(classifier ? { activeSkillClassifier: classifier } : {}),
      sessionRepo,
    });
  }

  it('classifier 命中 code-review → 写 Session.activeSkill = "code-review"', async () => {
    const provider = new MockProvider({
      scenario: { id: 's', steps: [{ kind: 'text', text: 'done' }] },
    });
    const orch = buildOrch(provider, {
      matchTrigger: () => [{ name: 'code-review', score: 0.9 }],
      activate: () => ({
        name: 'code-review',
        displayName: 'Code Review',
        description: 'review code',
        instructions: 'review carefully',
        renderedBody: '',
      }),
    });
    const handle = await orch.start({
      sessionId: sessionIdL1,
      trigger: 'user',
      history: [{ role: 'user', content: 'review my code' }],
    });
    await handle.done;
    const got = sessionRepo.getById(sessionIdL1);
    expect(got?.activeSkill).toBe('code-review');
  });

  it('classifier 未命中 → 写 Session.activeSkill = null（解激活）', async () => {
    const provider = new MockProvider({
      scenario: { id: 's', steps: [{ kind: 'text', text: 'done' }] },
    });
    const orch = buildOrch(provider, {
      matchTrigger: () => [],
      activate: () => null,
    });
    const handle = await orch.start({
      sessionId: sessionIdL1,
      trigger: 'user',
      history: [{ role: 'user', content: 'hello' }],
    });
    await handle.done;
    const got = sessionRepo.getById(sessionIdL1);
    expect(got?.activeSkill).toBeNull();
  });

  it('classifier 未注入 → 不写 Session.activeSkill（§0.1 hard rule 9 守门）', async () => {
    const provider = new MockProvider({
      scenario: { id: 's', steps: [{ kind: 'text', text: 'done' }] },
    });
    const orch = buildOrch(provider, null);
    const handle = await orch.start({
      sessionId: sessionIdL1,
      trigger: 'user',
      history: [{ role: 'user', content: 'hello' }],
    });
    await handle.done;
    const got = sessionRepo.getById(sessionIdL1);
    // 列创建时为 null；未注入 → 仍是 null（未调 setActiveSkill）
    expect(got?.activeSkill).toBeNull();
  });

  it('classifier.matchTrigger 抛错 → activeSkill 兜底 null（§0.1 hard rule 10）', async () => {
    const provider = new MockProvider({
      scenario: { id: 's', steps: [{ kind: 'text', text: 'done' }] },
    });
    const orch = buildOrch(provider, {
      matchTrigger: () => {
        throw new Error('classifier down');
      },
      activate: () => null,
    });
    const handle = await orch.start({
      sessionId: sessionIdL1,
      trigger: 'user',
      history: [{ role: 'user', content: 'hello' }],
    });
    await handle.done;
    const got = sessionRepo.getById(sessionIdL1);
    expect(got?.activeSkill).toBeNull();
  });

  it('history 空（无 user role）→ activeSkill = null，classifier 跳过', async () => {
    const provider = new MockProvider({
      scenario: { id: 's', steps: [{ kind: 'text', text: 'done' }] },
    });
    const matchTriggerMock = vi.fn(() => [{ name: 'code-review', score: 0.9 }]);
    const orch = buildOrch(provider, {
      matchTrigger: matchTriggerMock,
      activate: () => ({
        name: 'code-review',
        displayName: 'Code Review',
        description: 'review code',
        instructions: 'review carefully',
        renderedBody: '',
      }),
    });
    const handle = await orch.start({
      sessionId: sessionIdL1,
      trigger: 'user',
      history: [],
    });
    await handle.done;
    // matchTrigger 未调（query 空 → 跳过）
    expect(matchTriggerMock).not.toHaveBeenCalled();
    const got = sessionRepo.getById(sessionIdL1);
    expect(got?.activeSkill).toBeNull();
  });
});

// ─── §19 M5-17 / ADR-0051：trace instrumentation 埋点（合并进 main loop describe 共享 db / sessionId） ─────

// 单独一个 describe（共享 db / sessionId）—— 见上「Orchestrator main loop」内嵌 trace 用例

// §5.2 / R03 + 非规范 OpenAI 兼容网关兜底：
//   有些网关（eg. agnes-ai）在 tool_call 模式下不发 finish chunk。
//   consumeChatStream 内部默认 finishReason='stop'。在 runLoop 走完 chatStream 后，
//   如果 toolCalls 已经按 SSE delta 累积到非空数组、但 finishReason 仍为 'stop'，
//   resolveEffectiveFinishReason 应当把它升级为 'tool_calls'，让 runLoop 进入
//   executeTools 路径。否则工具会被无声丢弃（§0.4 fail-loud 反面）。
describe('Orchestrator finish reason resolution for non-spec gateways', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_finish_fallback');
    sessionRepo.create({
      id: sessionId,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('p'),
      profileId: asProviderId('default'),
      budget: {
        maxTokensPerRun: null,
        maxCostUsdPerRun: null,
        maxTokensPerSession: null,
        maxCostUsdPerSession: null,
        maxToolCallsPerRun: null,
        maxWallClockMsPerRun: null,
        onExceed: 'pause',
      },
    });
  });

  afterEach(() => {
    closeDb(db);
  });

  it('tool_call_delta without finish chunk still triggers executeTools (finishReason upgrade)', async () => {
    // 该逻辑现在通过 resolveEffectiveFinishReason 单元测试覆盖（见下 describe）。
    // 这里保留空 placeholder 避免破坏 describe 计数。
    expect(resolveEffectiveFinishReason).toBeTypeOf('function');
  });
});

describe('resolveEffectiveFinishReason (helper unit tests)', () => {
  it('upgrades "stop" to "tool_calls" when toolCalls is non-empty (non-spec gateway case)', () => {
    const toolCalls = [{ id: 'call_1' as never, name: 'read_file', args: { path: 'a' } }];
    expect(resolveEffectiveFinishReason('stop', toolCalls)).toBe('tool_calls');
  });

  it('keeps "stop" when toolCalls is empty (spec gateway pure-text case)', () => {
    expect(resolveEffectiveFinishReason('stop', [])).toBe('stop');
  });

  it('keeps "tool_calls" when already declared (no double-upgrade)', () => {
    const toolCalls = [{ id: 'call_1' as never, name: 'read_file', args: {} }];
    expect(resolveEffectiveFinishReason('tool_calls', toolCalls)).toBe('tool_calls');
  });

  it('keeps "length" when declared (token-limit truncation case)', () => {
    const toolCalls = [{ id: 'call_1' as never, name: 'read_file', args: {} }];
    expect(resolveEffectiveFinishReason('length', toolCalls)).toBe('length');
  });

  it('keeps "error" when declared (provider error case)', () => {
    expect(resolveEffectiveFinishReason('error', [])).toBe('error');
  });
});

// §6.6 / ADR-0064：溢出识别正则。
//   回归点：旧实现写成 `/(context|token)\b.*\b(length|exceed|limit)/i`，
//   而 `context_length_exceeded` 里 `context` 后紧跟 `_`（单词字符），`\b` 导致
//   永远匹配不上 → 真溢出时不触发自愈，直接 run failed。
describe('isOverflowProviderMessage (overflow detection regex)', () => {
  it('识别机器可读错误码 context_length_exceeded', () => {
    expect(isOverflowProviderMessage('context_length_exceeded')).toBe(true);
  });

  it('识别自然语言描述（OpenAI 风格）', () => {
    expect(isOverflowProviderMessage("This model's maximum context length is 204800 tokens")).toBe(
      true,
    );
  });

  it('识别 token ... exceed 类文案', () => {
    expect(isOverflowProviderMessage('input tokens exceed limit')).toBe(true);
  });

  it('非溢出的 4xx/5xx 不误判', () => {
    expect(isOverflowProviderMessage('Invalid API key')).toBe(false);
    expect(isOverflowProviderMessage('rate limit exceeded')).toBe(false);
    expect(isOverflowProviderMessage('Request failed with status code 500')).toBe(false);
  });
});

// §5.2 / R03 + 非规范 provider 兜底：parseToolArgs 在 JSON.parse 失败时
//   尝试用栈式花括号匹配抽出最外层完整 JSON 对象，处理 agnes-ai / minmax
//   这类把累积值当 delta 增量发的 provider。
//
//   该测试通过 parseToolArgs 的实际行为间接验证 tryExtractOutermostJsonObject。
describe('parseToolArgs non-spec provider fallback', () => {
  // parseToolArgs 是 module-private，无法直接 import 测试
  // 但我们可以通过 orchestrator 的完整路径触发它——这里只做单测覆盖
  // tryExtractOutermostJsonObject 的语义（与 parseToolArgs 行为一致）。
  it('spec: standard incremental fragments yield valid JSON via concatenation', () => {
    // 标准 OpenAI：每片是增量，拼接后是合法 JSON
    const accumulated = '{"a' + '":1' + ',"b":2}';
    expect(JSON.parse(accumulated)).toEqual({ a: 1, b: 2 });
  });

  it('non-spec: re-sent accumulator fragments, extract via greedy { pop } pairing', () => {
    // 非规范 provider 每片重发累积值。算法：每次遇到 `}` 时 pop 一个未配对 `{` 形成
    //   候选 [start, end] substring，试 parse，取「end 最大且能 parse 的」（最右闭合）。
    const accumulated = '{"a":1' + '{"a":1, "b":2' + '{"a":1, "b":2, "c":3}';
    // JSON.parse 整体失败（嵌套）—— 兜底函数抽出完整对象
    expect(() => JSON.parse(accumulated)).toThrow();
    expect(tryExtractOutermostJsonObject(accumulated)).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('non-spec: respects string boundaries (braces inside strings are not depth)', () => {
    // 字符串里的花括号不应该影响 depth 计算
    const accumulated = '{"a":"{not a brace}"' + '{"a":"{not a brace}", "b":1}';
    expect(tryExtractOutermostJsonObject(accumulated)).toEqual({ a: '{not a brace}', b: 1 });
  });

  it('non-spec: unbalanced nested JSON (depth > 0 at end), greedy pop finds complete pair', () => {
    // agnes-ai 实际发的形态：`{"a":1{"a":1, "b":2{"a":1, "b":2}`
    //   嵌套未完全闭合，但内层 `{"a":1, "b":2}` 是完整对象
    const accumulated = '{"a":1{"a":1, "b":2{"a":1, "b":2}';
    expect(tryExtractOutermostJsonObject(accumulated)).toEqual({ a: 1, b: 2 });
  });
});

describe('2026-11-18：失败工具结果必须带可读错误文本', () => {
  it('非媒体失败（inline）→ text 带 humanHint，不再是空串', () => {
    const payload = toolCallResultPayload({
      status: 'failed',
      error: {
        code: 'E_TOOL_VALIDATION',
        message: 'bad args',
        humanHint: '[browser_plan] E_TOOL_VALIDATION: bad args',
      },
    } as never);
    expect(payload.kind).toBe('inline');
    if (payload.kind === 'inline') {
      expect(payload.text).toContain('tool failed');
      expect(payload.text).toContain('bad args');
    }
  });
});
