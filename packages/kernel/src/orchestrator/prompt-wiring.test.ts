// J-1 / ADR-0033 · L0.1 + L0.2：Orchestrator 切到 PromptBuilder 路径后，
//   fake chat spy 收 LlmRequest 验证 system prompt 7 段 + tools schemas 都到达 LLM。

import {
  asProviderId,
  asSessionId,
  asToolCallId,
  type LlmRequest,
  type SessionId,
  type Tool,
} from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import {
  finishRunTool,
  readFileTool,
  searchReplaceTool,
  todoWriteTool,
  writeFileTool,
} from '@shanhai/tools-builtin';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { Orchestrator } from './orchestrator.ts';

describe('Orchestrator prompt wiring (J-1/L0.1+L0.2)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: SessionId;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_prompt');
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

  // 把 5 个核心工具装进 registry；测试不依赖 ALL_M1_TOOLS 的全局耦合
  function buildTools(): ReadonlyMap<string, Tool> {
    return new Map<string, Tool>([
      ['read_file', readFileTool as never],
      ['write_file', writeFileTool as never],
      ['search_replace', searchReplaceTool as never],
      ['todo_write', todoWriteTool as never],
      ['finish_run', finishRunTool as never],
    ]);
  }

  function buildOrchestrator(opts: {
    tools: ReadonlyMap<string, Tool>;
    capturedReq: LlmRequest[];
  }) {
    const store = new EventStore(db);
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
      tools: opts.tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req): AsyncIterable<{ type: 'finish'; finishReason: 'stop' }> => {
        opts.capturedReq.push(req);
        return (async function* () {
          yield { type: 'finish', finishReason: 'stop' as const };
        })();
      },
      now: () => '2026-10-10T00:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
  }

  it('sends system.core prompt (山海编码 Agent behavior) in req.messages[0]', async () => {
    const captured: LlmRequest[] = [];
    const o = buildOrchestrator({ tools: buildTools(), capturedReq: captured });
    await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'fix greeting' }],
    });
    expect(captured.length).toBeGreaterThan(0);
    const firstReq = captured[0] as LlmRequest;
    const firstMsg = firstReq.messages[0];
    expect(firstMsg).toBeDefined();
    expect(firstMsg?.role).toBe('system');
    expect(firstMsg?.content).toContain('山海编码');
    expect(firstMsg?.content).toContain('行为准则');
    expect(firstMsg?.content).toContain('先理解再动手');
    expect(firstMsg?.content).toContain('finish_run');
  });

  it('sends system.capabilities (tool catalog) as second system message', async () => {
    const captured: LlmRequest[] = [];
    const o = buildOrchestrator({ tools: buildTools(), capturedReq: captured });
    await o.start({ sessionId, trigger: 'user', history: [{ role: 'user', content: 'x' }] });
    const messages = (captured[0] as LlmRequest).messages;
    const capMsg = messages.find((m) => m.content?.includes('当前可用工具'));
    expect(capMsg).toBeDefined();
    expect(capMsg?.content).toContain('read_file');
    expect(capMsg?.content).toContain('write_file');
    expect(capMsg?.content).toContain('search_replace');
  });

  it('fills req.tools with all registered tool schemas (LlmToolSchema shape)', async () => {
    const captured: LlmRequest[] = [];
    const o = buildOrchestrator({ tools: buildTools(), capturedReq: captured });
    await o.start({ sessionId, trigger: 'user', history: [{ role: 'user', content: 'x' }] });
    const tools = (captured[0] as LlmRequest).tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(5);
    const names = tools.map((t) => t.name);
    expect(names).toContain('read_file');
    expect(names).toContain('write_file');
    expect(names).toContain('search_replace');
    expect(names).toContain('todo_write');
    expect(names).toContain('finish_run');
    for (const t of tools) {
      expect(typeof t.name).toBe('string');
      expect(typeof t.description).toBe('string');
      expect(t.parameters).toBeDefined();
    }
  });

  it('includes user prompt at the end (history preserved)', async () => {
    const captured: LlmRequest[] = [];
    const o = buildOrchestrator({ tools: buildTools(), capturedReq: captured });
    await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'fix greeting please' }],
    });
    const messages = (captured[0] as LlmRequest).messages;
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    expect(lastUserMsg?.content).toBe('fix greeting please');
  });

  it('embeds session context (workspaceRoot / profileId / stage) in prompt', async () => {
    const captured: LlmRequest[] = [];
    const o = buildOrchestrator({ tools: buildTools(), capturedReq: captured });
    await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp/proj',
      history: [{ role: 'user', content: 'x' }],
    });
    const messages = (captured[0] as LlmRequest).messages;
    const sessionMsg = messages.find((m) => m.content?.includes('会话上下文'));
    expect(sessionMsg).toBeDefined();
    expect(sessionMsg?.content).toContain('/tmp/proj');
    expect(sessionMsg?.content).toContain('default');
    expect(sessionMsg?.content).toContain('explore');
  });

  it('round-trip: a noop mock provider can complete with prompt + tools wired', async () => {
    // 端到端验证：prompt + tools 装配后，run.completed 能正常返回
    const captured: LlmRequest[] = [];
    const store = new EventStore(db);
    const tools = buildTools();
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
      chat: (req): AsyncIterable<{ type: 'finish'; finishReason: 'stop' }> => {
        captured.push(req);
        return (async function* () {
          yield { type: 'finish', finishReason: 'stop' as const };
        })();
      },
      now: () => '2026-10-10T00:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: '/tmp/proj',
      history: [{ role: 'user', content: 'hello' }],
    });
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
    expect(captured.length).toBe(1);
    expect(captured[0]?.tools?.length).toBeGreaterThanOrEqual(5);
    expect(o.getState(sessionId)).toBe('await_input');
  });

  it('does NOT regress against legacy MockProvider (no-tools path)', async () => {
    // 回归：即使不加 tools 也得让 MockProvider 单轮文本跑通
    const p = new MockProvider({ scenario: { id: 's', steps: [{ kind: 'text', text: 'ok' }] } });
    const store = new EventStore(db);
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
      tools: new Map(),
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => p.chatStream(req),
      now: () => '2026-10-10T00:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });
    const handle = await o.start({ sessionId, history: [{ role: 'user', content: 'hi' }] });
    const outcome = await handle.done;
    expect(outcome.status).toBe('completed');
  });
});

// suppress noUnusedLocals：保留 asToolCallId 引用以备后续 multi-round 测试
void asToolCallId;
