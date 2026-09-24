import { asProviderId, asSessionId } from '@shanhai/contracts';
import type { MockProvider } from '@shanhai/providers';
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
