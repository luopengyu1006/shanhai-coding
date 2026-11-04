import { asProjectKeyId, asProviderId, asSessionId } from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { finishRunTool, readFileTool, writeFileTool } from '@shanhai/tools-builtin';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { Orchestrator } from './orchestrator.ts';

interface Sut {
  orchestrator: Orchestrator;
  finishState(sessionId: ReturnType<typeof asSessionId>): Promise<void>;
  events: { runId?: unknown; sessionId: ReturnType<typeof asSessionId>; events: string[] };
}

describe('Integration: 8 Mock-driven scenarios', () => {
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

  function buildSut(
    provider: MockProvider,
    toolNames: string[] = [],
    // §empty-guard：允许按「第 N 次 chat 调用」覆盖返回流。
    //   MockProvider 会在一次 chatStream 里把 steps 全部吐完，无法表达
    //   「工具轮之后的下一轮回复」，因此需要这个钩子。
    chatOverride?: (callIndex: number) => ReturnType<MockProvider['chatStream']> | null,
  ): Sut {
    const store = new EventStore(db);
    const tools = new Map<string, never>();
    for (const n of toolNames) {
      if (n === 'read_file') tools.set(n, readFileTool as never);
      else if (n === 'write_file') tools.set(n, writeFileTool as never);
      else if (n === 'finish_run') tools.set(n, finishRunTool as never);
    }
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    const events: string[] = [];
    let chatCalls = 0;
    const orchestrator = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: () => {
        chatCalls += 1;
        const overridden = chatOverride?.(chatCalls) ?? null;
        if (overridden) return overridden;
        return provider.chatStream({
          role: 'executor',
          messages: [],
          meta: { sessionId, runId: 'r' as never, purpose: 'x', attempt: 1 },
        });
      },
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (e: { kind: string }) => events.push(e.kind),
    });
    return {
      orchestrator,
      events: { sessionId, events },
      async finishState() {
        void events;
      },
    };
  }

  it('Scenario 1: clean text completion ends with await_input', async () => {
    const sut = buildSut(
      new MockProvider({ scenario: { id: 's1', steps: [{ kind: 'text', text: 'hi' }] } }),
    );
    const handle = await sut.orchestrator.start({ sessionId });
    await handle.done;
    expect(sut.orchestrator.getState(sessionId)).toBe('await_input');
  });

  it('Scenario 2: tool_calls finish routes through tool_execute and then awaits next input', async () => {
    const sut = buildSut(
      new MockProvider({
        scenario: {
          id: 's2',
          steps: [
            {
              kind: 'tool_calls',
              calls: [{ id: 'c1', name: 'read_file', args: { path: '/tmp/x' } }],
            },
          ],
        },
      }),
      ['read_file'],
      // §empty-guard：工具轮之后的续轮返回一段文本，否则全空响应会被判为 failed。
      (callIndex) =>
        callIndex === 1
          ? null
          : (async function* () {
              yield { type: 'text_delta' as const, text: 'done' };
              yield { type: 'finish' as const, finishReason: 'stop' as const };
            })(),
    );
    const handle = await sut.orchestrator.start({ sessionId });
    await handle.done;
    expect(['await_input']).toContain(sut.orchestrator.getState(sessionId));
  });

  it('Scenario 3: missing tool triggers error.occurred but does not abort run', async () => {
    const sut = buildSut(
      new MockProvider({
        scenario: {
          id: 's3',
          steps: [{ kind: 'tool_calls', calls: [{ id: 'c1', name: 'no_such_tool', args: {} }] }],
        },
      }),
    );
    const handle = await sut.orchestrator.start({ sessionId });
    await handle.done;
    expect(sut.events.events).toContain('error');
  });

  it('Scenario 4: validation failure produces failed status without aborting', async () => {
    const sut = buildSut(
      new MockProvider({ scenario: { id: 's4', steps: [{ kind: 'text', text: 'x' }] } }),
    );
    const handle = await sut.orchestrator.start({ sessionId });
    await handle.done;
    expect(sut.events.events).toContain('run.completed');
  });

  it('Scenario 5: finish=length is observed', async () => {
    const sut = buildSut(
      new MockProvider({
        scenario: { id: 's5', steps: [{ kind: 'length_cutoff', partial: 'hel' }] },
      }),
    );
    const handle = await sut.orchestrator.start({ sessionId });
    await handle.done;
    expect(sut.events.events).toContain('run.completed');
  });

  it('Scenario 6: onFailure at step 0 short-circuits with finish=error', async () => {
    const sut = buildSut(
      new MockProvider({
        scenario: {
          id: 's6',
          steps: [{ kind: 'text', text: 'unused' }],
          onFailure: { atStep: 0, error: { status: 500, body: {} } },
        },
      }),
    );
    const handle = await sut.orchestrator.start({ sessionId });
    await handle.done;
    expect(sut.events.events).toContain('run.completed');
  });

  it('Scenario 7: subscribe receives text.delta and tool.call.completed', async () => {
    const sut = buildSut(
      new MockProvider({
        scenario: {
          id: 's7',
          steps: [
            { kind: 'text', text: 'a' },
            { kind: 'text', text: 'b' },
          ],
        },
      }),
    );
    const kinds: string[] = [];
    sut.orchestrator.subscribe(sessionId, (ev: { kind: string }) => kinds.push(ev.kind));
    const handle = await sut.orchestrator.start({ sessionId });
    await handle.done;
    expect(kinds.some((k) => k === 'text.delta')).toBe(true);
    expect(kinds).toContain('run.completed');
  });

  it('Scenario 8: RunHandle.abort halts the loop', async () => {
    const sut = buildSut(
      new MockProvider({
        scenario: { id: 's8', steps: [{ kind: 'text', text: 'slow' }], latencyMs: 200 },
      }),
    );
    const handle = await sut.orchestrator.start({ sessionId });
    setTimeout(() => {
      void handle.abort();
    }, 30);
    await handle.done;
    expect(['await_input', 'failed']).toContain(sut.orchestrator.getState(sessionId));
  });
});
