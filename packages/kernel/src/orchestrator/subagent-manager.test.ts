import { asProjectKeyId, asProviderId, asRunId, asSessionId } from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { readFileTool } from '@shanhai/tools-builtin';
import { beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { Orchestrator } from './orchestrator.ts';
import { buildSubagentSpec, SubagentManager } from './subagent-manager.ts';

describe('SubagentManager (M2-07)', () => {
  let db: ReturnType<typeof openDb>;
  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const r = new SessionRepository(db);
    r.create({
      id: asSessionId('s'),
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

  function makeOrchestrator(): Orchestrator {
    const provider = new MockProvider({
      scenario: { id: 'x', steps: [{ kind: 'text', text: 'ok' }] },
    });
    const evStore = new EventStore(db);
    const tools = new Map([['read_file', readFileTool as never]]);
    return new Orchestrator({
      eventStore: evStore,
      tools,
      pipeline: new ToolPipeline({
        authorize: {
          async authorize() {
            return { allowed: true };
          },
        },
        snapshot: makeNoopSnapshot(),
      }),
      snapshot: makeNoopSnapshot(),
      chat: () =>
        provider.chatStream({
          role: 'executor',
          messages: [],
          meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
        }),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
  }

  it('spawn returns a success result by default', async () => {
    const events: string[] = [];
    const mgr = new SubagentManager(makeOrchestrator(), { emit: (e) => events.push(e.kind) });
    const spec = buildSubagentSpec({
      task: 'investigate foo.ts',
      sessionId: asSessionId('sub_1'),
      parentSessionId: asSessionId('s'),
      parentRunId: asRunId('r1'),
    });
    const result = await mgr.spawn(spec);
    expect(result.status).toBe('success');
    expect(result.summary).toContain('investigate foo.ts');
    expect(events).toContain('subagent.started');
    expect(events).toContain('subagent.spawned');
    expect(events).toContain('subagent.completed');
  });

  it('queues when concurrency limit reached', async () => {
    let concurrent = 0;
    let peak = 0;
    const mgr = new SubagentManager(makeOrchestrator(), {
      maxConcurrent: 1,
      async runSubagent() {
        concurrent += 1;
        peak = Math.max(peak, concurrent);
        await new Promise((r) => setTimeout(r, 20));
        concurrent -= 1;
        return {
          status: 'success' as const,
          summary: 's',
          tokensUsed: 0,
          costUsd: 0,
          artifacts: [],
          toolCallCount: 0,
        };
      },
    });
    const spec = (i: number) =>
      buildSubagentSpec({
        task: `t${i}`,
        sessionId: asSessionId(`sub_${i}`),
        parentSessionId: asSessionId('s'),
        parentRunId: asRunId('r1'),
      });
    const results = await Promise.all([mgr.spawn(spec(1)), mgr.spawn(spec(2)), mgr.spawn(spec(3))]);
    expect(results.length).toBe(3);
    expect(peak).toBe(1);
    expect(results.every((r) => r.status === 'success')).toBe(true);
  });

  it('cancelAll clears queue', async () => {
    const mgr = new SubagentManager(makeOrchestrator(), {
      maxConcurrent: 1,
      async runSubagent() {
        await new Promise((r) => setTimeout(r, 50));
        return {
          status: 'success' as const,
          summary: 's',
          tokensUsed: 0,
          costUsd: 0,
          artifacts: [],
          toolCallCount: 0,
        };
      },
    });
    void mgr.spawn(
      buildSubagentSpec({
        task: 'a',
        sessionId: asSessionId('sub_a'),
        parentSessionId: asSessionId('s'),
        parentRunId: asRunId('r1'),
      }),
    );
    void mgr.spawn(
      buildSubagentSpec({
        task: 'b',
        sessionId: asSessionId('sub_b'),
        parentSessionId: asSessionId('s'),
        parentRunId: asRunId('r1'),
      }),
    );
    void mgr.spawn(
      buildSubagentSpec({
        task: 'c',
        sessionId: asSessionId('sub_c'),
        parentSessionId: asSessionId('s'),
        parentRunId: asRunId('r1'),
      }),
    );
    expect(mgr.queuedCount).toBe(2);
    mgr.cancelAll();
    expect(mgr.queuedCount).toBe(0);
  });

  it('depth and concurrencyLimit are exposed', () => {
    const mgr = new SubagentManager(makeOrchestrator(), { maxDepth: 1, maxConcurrent: 3 });
    expect(mgr.depth).toBe(1);
    expect(mgr.concurrencyLimit).toBe(3);
  });

  it('summary is clipped to maxSummaryTokens', async () => {
    const mgr = new SubagentManager(makeOrchestrator(), { emit: () => undefined });
    const big = 'x'.repeat(2000);
    const r = await mgr.spawn(
      buildSubagentSpec({
        task: big,
        sessionId: asSessionId('sub_big'),
        parentSessionId: asSessionId('s'),
        parentRunId: asRunId('r1'),
        maxSummaryTokens: 100,
      }),
    );
    expect(r.summary.length).toBeLessThanOrEqual(100);
  });
});

void closeDb;
