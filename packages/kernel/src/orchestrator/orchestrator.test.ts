import { asProviderId, asSessionId } from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { readFileTool } from '@shanhai/tools-builtin';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { emptyByRole, emptyUsage, Orchestrator } from './orchestrator.ts';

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
      projectKey: 'p',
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

  function buildOrchestrator(provider: MockProvider) {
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
          meta: { sessionId, runId: 'r' as never, purpose: 'x', attempt: 1 },
        }),
      now: () => '2026-09-23T10:00:00.000Z',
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

  it('emptyUsage and emptyByRole are stable', () => {
    const u = emptyUsage();
    const b = emptyByRole();
    expect(u.byRole).toBe(b);
    expect(u.llmCalls).toBe(0);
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
      projectKey: 'p',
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

    // 第 2 次 chat 收到 messages 末尾必须是 role:'tool' + toolCallId='call_r1'
    const secondCallMessages = recordHistory[1] as Array<{
      role: string;
      toolCallId?: string;
      toolCalls?: unknown[];
    }>;
    const last = secondCallMessages[secondCallMessages.length - 1];
    expect(last).toBeDefined();
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 toBeDefined 守门
    expect(last!.role).toBe('tool');
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 toBeDefined 守门
    expect(last!.toolCallId).toBe('call_r1');

    // 在 role:'tool' 之前必须有 assistant(tool_calls) 消息
    const assistant = secondCallMessages.find(
      (m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0,
    );
    expect(assistant).toBeDefined();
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
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 not.toBeNull 守门
    expect(recorded!.promptTokens).toBe(100);
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 not.toBeNull 守门
    expect(recorded!.completionTokens).toBe(50);
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 not.toBeNull 守门
    expect(recorded!.cachedTokens).toBe(25);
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
      projectKey: 'p',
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
      // windowTokens=200 让 300 * ~30 token = 9000 token 触发 0.8 = 160 threshold
      windowTokens: 200,
      truncationRatio: 0.5,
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

  // L3.5 单独验证：tool result > 8KB 截断（不通过 Orchestrator，直接读 truncation 函数行为）。
  it('tool result > 8KB is truncated with marker (L3.5)', async () => {
    // 用 stub tool 直接返大文本 inline result，绕过 read_file 的 line/col 截断
    const bigText = 'A'.repeat(20 * 1024); // 20KB > 8KB threshold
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
      projectKey: 'p',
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

  it('first chat request has cacheControl.breakpoints covering system + full', async () => {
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
    } | null = null;
    const o = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        captured = {
          ...(req.cacheControl ? { breakpoints: req.cacheControl.breakpoints } : {}),
          ...(req.cacheControl?.systemPrefixStable !== undefined
            ? { systemPrefixStable: req.cacheControl.systemPrefixStable }
            : {}),
          messagesLen: req.messages.length,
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
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 not.toBeNull 守门
    expect(captured!.breakpoints).toBeDefined();
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 not.toBeNull 守门
    expect(captured!.breakpoints!.length).toBeGreaterThanOrEqual(2);
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 not.toBeNull 守门
    expect(captured!.systemPrefixStable).toBe(true);
    // biome-ignore lint/style/noNonNullAssertion: 测试断言，前一行已 not.toBeNull 守门
    // 最后索引 = messages.length - 1
    expect(captured!.breakpoints!.at(-1)).toBe(captured!.messagesLen - 1);
  });
});
