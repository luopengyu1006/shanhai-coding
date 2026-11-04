// J-1 / ADR-0033 · L0.1 + L0.2：Orchestrator 切到 PromptBuilder 路径后，
//   fake chat spy 收 LlmRequest 验证 system prompt 7 段 + tools schemas 都到达 LLM。

import {
  asProjectKeyId,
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
import type { PromptBuildInput } from '../prompt/prompt-builder.ts';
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

  it('sends system.core prompt (山海烛龙 Agent behavior) in req.messages[0]', async () => {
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
    expect(firstMsg?.content).toContain('山海烛龙');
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

  it('renders workingMemory section when working memory has data (L1.5)', async () => {
    // L1.5：workingMemory 段（system.session 内嵌的「工作记忆」块）
    //   必须经过 renderWorkingMemoryForInjection 输出，包含 todos / scratchpad 块
    const captured: LlmRequest[] = [];
    // 模拟 assembleContext 返回一个填好 workingMemory 的 PromptBuildInput
    const assembleCtx = (): PromptBuildInput => {
      return {
        session: {} as never,
        now: '2026-10-10T00:00:00.000Z',
        tools: [],
        memories: { renderedBlock: '' },
        projectKnowledge: { renderedBlock: '' },
        workingMemory: {
          renderedBlock:
            '<scratchpad>\n- 用户要求：fix greeting\n</scratchpad>\n<todos>\n- [in_progress] 修 greeting\n</todos>',
        },
        history: [],
        currentTurn: {
          role: 'user',
          parts: [{ type: 'text', text: 'x' }],
          createdAt: '2026-10-10T00:00:00.000Z',
        },
        stage: 'explore',
        activeSkill: null,
        loopGuardNudges: [],
        workspaceRoot: '/tmp',
        platform: 'linux',
        shellType: 'bash',
        profileId: 'default',
        yoloActive: false,
        budgetRemaining: 0,
      };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
      chat: (req): AsyncIterable<{ type: 'finish'; finishReason: 'stop' }> => {
        captured.push(req);
        return (async function* () {
          yield { type: 'finish', finishReason: 'stop' as const };
        })();
      },
      now: () => '2026-10-10T00:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
      assembleContext: assembleCtx,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'fix greeting' }],
    });
    await handle.done;
    expect(captured.length).toBeGreaterThan(0);
    const sessionMsgs = (captured[0] as LlmRequest).messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    expect(sessionMsgs).toContain('工作记忆');
    expect(sessionMsgs).toContain('scratchpad');
    expect(sessionMsgs).toContain('todos');
    expect(sessionMsgs).toContain('修 greeting');
  });

  it('renders memories section when assembleContext provides it (L1.3)', async () => {
    // L1.3：memoryService.recall(last user prompt[:200]) → system.memory 段
    const captured: LlmRequest[] = [];
    const assembleCtx = (): PromptBuildInput => ({
      session: {} as never,
      now: '2026-10-10T00:00:00.000Z',
      tools: [],
      // L1.3 标记：memories.renderedBlock 由 memoryService.recall 喂入
      memories: {
        renderedBlock:
          '# 长期记忆（命中 2/4）\n- 用户偏好 pnpm over npm\n- AGENTS.md 强制规定走 ts\n',
      },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [],
      currentTurn: {
        role: 'user',
        parts: [{ type: 'text', text: 'x' }],
        createdAt: '2026-10-10T00:00:00.000Z',
      },
      stage: 'explore',
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp',
      platform: 'linux',
      shellType: 'bash',
      profileId: 'default',
      yoloActive: false,
      budgetRemaining: 0,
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
    const o = new Orchestrator({
      eventStore: store,
      tools: new Map(),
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
      assembleContext: assembleCtx,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'use pnpm' }],
    });
    await handle.done;
    const sessionMsgs = (captured[0] as LlmRequest).messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    expect(sessionMsgs).toContain('长期记忆');
    expect(sessionMsgs).toContain('pnpm');
    expect(sessionMsgs).toContain('AGENTS.md');
  });

  it('renders stage + loopGuardNudges from real StageDetector + LoopGuard (L1.4)', async () => {
    // L1.4：StageDetector.getCurrentStage() + LoopGuard.getRecentNudgeMessages()
    const captured: LlmRequest[] = [];
    const { LoopGuard } = await import('../orchestrator/loop-guard.ts');
    const { StageDetector } = await import('../orchestrator/stage-detector.ts');

    const stageDetector = new StageDetector({
      mode: 'heuristic',
      classifierEnabled: false,
      stickyTurns: 3,
    });
    // 喂一条 file_modification 证据让 StageDetector 切换到 implement
    await stageDetector.detect({
      source: 'tool_call',
      weight: 1.0,
      observed: 'tool_call',
      suggestsStage: 'implement',
      intentTags: ['edit_code'],
      toolSignals: {
        runCommand: 0,
        writeFile: 1,
        readFile: 0,
        searchReplace: 1,
        applyPatch: 0,
      },
      turnIndex: 1,
    });
    const loopGuard = new LoopGuard({});
    // 直接 record 三个观察让 buffer 里有 nudge（满足 LoopGuardObservation 必填字段）
    const obs = {
      kind: 'tool_call' as const,
      occurrences: 1,
      windowSize: 10,
      evidence: {},
      name: 'read_file',
      argsHash: 'h-args',
      resultHash: 'hash-1',
      isError: true,
      turn: 5,
    };
    loopGuard.observe(obs);
    loopGuard.observe({ ...obs, turn: 6 });
    loopGuard.observe({ ...obs, turn: 7 });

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
      chat: (req): AsyncIterable<{ type: 'finish'; finishReason: 'stop' }> => {
        captured.push(req);
        return (async function* () {
          yield { type: 'finish', finishReason: 'stop' as const };
        })();
      },
      now: () => '2026-10-10T00:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
      stageDetector,
      loopGuard,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'fix greeting' }],
    });
    await handle.done;
    const sessionMsgs = (captured[0] as LlmRequest).messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    // L1.4 标记：system.session 段含 Stage（heuristic 默认 explore；真 stage 切换需真 run）
    expect(sessionMsgs).toContain('Stage: explore');
    // L1.4 标记：system.session 段含 LoopGuard 提示（buffer 里有 3 条 read_file 观察）
    // §Cache Prefix 改造 P0-4a 之后格式调整：nudge 来自 loopGuard.nudgeMessage（常量字符串），
    //   evidence（如 'tool=read_file count=3'）不再直接注入 system prompt，仅作内部判定。
    expect(sessionMsgs).toContain('LoopGuard 提示');
    expect(sessionMsgs).toContain('该调用已重复且结果相同');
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
    // §Cache Prefix 改造 P0-2：Stage 已从 system.session_stable 移入动态段
    //   → 改为在全部 system 消息中查找（动态段也是 role:'system'）。
    const allSystemMsgs = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content ?? '')
      .join('\n');
    expect(allSystemMsgs).toContain('explore');
  });

  // ADR-0085 对齐（v1.93）：`system.tool_selection_guide` / `system.workflow`
  //   必须与 cachePrefixSections 的排除表一致 —— 不进缓存前缀、排在 history 之后。
  //   回归背景：曾因 orchestrator 的过滤条件只排除了 dynamic/memory，
  //   这两段被算出 stableSystemMessages（breakpoint 推到第 6 条），
  //   任一段随工具集合 / stage 抖动都会让整个 history 缓存作废。
  it('ADR-0085 alignment: selection guide + workflow stay AFTER the cache breakpoint', async () => {
    const captured: LlmRequest[] = [];
    const assembleCtx = (): PromptBuildInput => ({
      session: {} as never,
      now: '2026-10-10T00:00:00.000Z',
      tools: [],
      memories: { renderedBlock: '' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '' },
      history: [],
      currentTurn: {
        role: 'user',
        parts: [{ type: 'text', text: 'x' }],
        createdAt: '2026-10-10T00:00:00.000Z',
      },
      stage: 'explore',
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp',
      platform: 'linux',
      shellType: 'bash',
      profileId: 'default',
      yoloActive: false,
      budgetRemaining: 0,
      selectionGuide: 'Tool Selection Guide:\n- read_file: when=读文件; not=写文件',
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
    const o = new Orchestrator({
      eventStore: store,
      tools: new Map(),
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
      assembleContext: assembleCtx,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'hi' }],
    });
    await handle.done;

    const req = captured[0] as LlmRequest;
    const messages = req.messages;
    // 稳定前缀只剩 4 段（core / capabilities / project / session_stable）
    const bp = req.cacheControl?.breakpoints?.[0];
    expect(bp).toBe(3);

    const guideIdx = messages.findIndex(
      (m) => m.role === 'system' && (m.content ?? '').includes('Tool Selection Guide:'),
    );
    const workflowIdx = messages.findIndex(
      (m) => m.role === 'system' && (m.content ?? '').includes('# 工作流'),
    );
    expect(guideIdx).toBeGreaterThan(bp as number);
    expect(workflowIdx).toBeGreaterThan(bp as number);
    // 两段都在 user 之前（用户轮），且 guide 在 workflow 之前（sections 顺序）
    const userIdx = messages.findIndex((m) => m.role === 'user');
    expect(guideIdx).toBeLessThan(userIdx);
    expect(workflowIdx).toBeLessThan(userIdx);
    expect(guideIdx).toBeLessThan(workflowIdx);
  });

  // §Cache Prefix 改造 P0-5（方案③）：memory 段移出稳定前缀，拼到 history 之后。
  //   用户轮：[稳定 system][history(不含末尾 user)][memory][user][dynamic]
  it('P0-5 user turn: memory sits before the last user message, dynamic stays last', async () => {
    const captured: LlmRequest[] = [];
    const assembleCtx = (): PromptBuildInput => ({
      session: {} as never,
      now: '2026-10-10T00:00:00.000Z',
      tools: [],
      memories: { renderedBlock: '# 长期记忆（命中 1/1）\n- 用户偏好 pnpm over npm' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '<scratchpad>\n- 备忘\n</scratchpad>' },
      history: [],
      currentTurn: {
        role: 'user',
        parts: [{ type: 'text', text: 'x' }],
        createdAt: '2026-10-10T00:00:00.000Z',
      },
      stage: 'explore',
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp',
      platform: 'linux',
      shellType: 'bash',
      profileId: 'default',
      yoloActive: false,
      budgetRemaining: 0,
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
    const o = new Orchestrator({
      eventStore: store,
      tools: new Map(),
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
      assembleContext: assembleCtx,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'use pnpm' }],
    });
    await handle.done;
    const messages = (captured[0] as LlmRequest).messages;
    const memoryIdx = messages.findIndex(
      (m) => m.role === 'system' && (m.content ?? '').includes('长期记忆'),
    );
    const userIdx = messages.findIndex((m) => m.role === 'user');
    const dynamicIdx = messages.findIndex(
      (m) => m.role === 'system' && (m.content ?? '').includes('# 会话状态'),
    );
    expect(memoryIdx).toBeGreaterThanOrEqual(0);
    expect(userIdx).toBeGreaterThan(memoryIdx);
    expect(dynamicIdx).toBe(messages.length - 1);
    // memory 不得位于头部稳定 system 段（首条是 system.core）
    expect(messages[0]?.content ?? '').not.toContain('长期记忆');
    // 缓存断点只覆盖稳定 system 段：memory / dynamic 都在断点之后
    const bp = (captured[0] as LlmRequest).cacheControl?.breakpoints?.[0];
    expect(bp).toBeDefined();
    expect(memoryIdx).toBeGreaterThan(bp as number);
  });

  // §Cache Prefix 改造 P0-5（方案③）+ ADR-0085 对齐：
  //   工具轮 = [稳定 system × 4][完整 history(assistant(tool_calls)+tool)][memory][guide/workflow]
  //   memory 与 guide/workflow 都在 history 之后；不插 dynamic。
  it('P0-5 tool turn: memory + guide/workflow appended after history, no dynamic section', async () => {
    const captured: LlmRequest[] = [];
    const assembleCtx = (): PromptBuildInput => ({
      session: {} as never,
      now: '2026-10-10T00:00:00.000Z',
      tools: [],
      memories: { renderedBlock: '# 长期记忆（命中 1/1）\n- 用户偏好 pnpm over npm' },
      projectKnowledge: { renderedBlock: '' },
      workingMemory: { renderedBlock: '<scratchpad>\n- 备忘\n</scratchpad>' },
      history: [],
      currentTurn: {
        role: 'user',
        parts: [{ type: 'text', text: 'x' }],
        createdAt: '2026-10-10T00:00:00.000Z',
      },
      stage: 'explore',
      activeSkill: null,
      loopGuardNudges: [],
      workspaceRoot: '/tmp',
      platform: 'linux',
      shellType: 'bash',
      profileId: 'default',
      yoloActive: false,
      budgetRemaining: 0,
    });
    const p = new MockProvider({
      scenario: {
        id: 'p5-tool-turn',
        steps: [
          {
            kind: 'tool_calls',
            calls: [{ id: 'call_p5', name: 'read_file', args: { path: '/tmp/a.txt' } }],
            text: 'reading',
          },
          { kind: 'text', text: 'all good' },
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
    const o = new Orchestrator({
      eventStore: store,
      tools: new Map([['read_file', readFileTool as never]]),
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        captured.push(req);
        return p.chatStream(req);
      },
      now: () => '2026-10-10T00:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
      assembleContext: assembleCtx,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: '请读 a.txt' }],
    });
    await handle.done;
    expect(captured.length).toBeGreaterThanOrEqual(2);
    const secondReq = captured[1] as LlmRequest;
    const messages = secondReq.messages;
    // 工具轮：history 之后依次是 memory 段、guide/workflow 段，全部为 system。
    const memoryIdx = messages.findIndex(
      (m) => m.role === 'system' && (m.content ?? '').includes('长期记忆'),
    );
    const toolIdx = messages.findIndex((m) => m.role === 'tool');
    expect(memoryIdx).toBeGreaterThan(toolIdx);
    // memory 之后只允许易变 system 段（guide/workflow），不得出现 user/assistant
    for (const m of messages.slice(memoryIdx + 1)) {
      expect(m.role).toBe('system');
    }
    // 工具轮不插入 dynamic 段（与改造前一致：工具轮看不到会话状态/工作记忆）
    const hasDynamic = messages.some(
      (m) => m.role === 'system' && (m.content ?? '').includes('# 会话状态'),
    );
    expect(hasDynamic).toBe(false);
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
      chat: (
        req,
      ): AsyncIterable<
        { type: 'text_delta'; text: string } | { type: 'finish'; finishReason: 'stop' }
      > => {
        captured.push(req);
        return (async function* () {
          // §empty-guard：空流会被判为失败；本用例验证的是 prompt/tools 装配，
          //   所以给一个最小的真实回复。
          yield { type: 'text_delta', text: 'ok' } as const;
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
