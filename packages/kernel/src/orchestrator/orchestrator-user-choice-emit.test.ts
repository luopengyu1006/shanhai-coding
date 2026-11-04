// §human-input §cross-restart-recovery（实时下发补齐）：kernel orchestrator.resumeHuman
//   提交 ask_user 答案后 emit 'user.choice.recorded' AgentEvent，renderer 据此
//   实时把 role='user_choice' 的 StoreMessage 推到 messagesBySession，ChatMessage
//   渲染 UserChoiceBubble（与 history.load 拉到 user_choice 走同一路径）。
//
//   覆盖：
//     1) 直接调 orchestrator.resumeHuman → deps.appendUserChoice 被调一次 +
//        emit 'user.choice.recorded' 一次（结构化 message 与 appendUserChoice 一致）。
//     2) appendUserChoice 抛错 → emit 仍走（§0.1 hard rule 10：不阻塞 resume）。
//     3) 多 session：emitted event 的 sessionId 与 payload.sessionId 对齐。
//     4) buildUserChoiceMessage 与 appendUserChoice 写入字段一致（共享 builder）。

import {
  type AgentEvent,
  asRunId,
  asSessionId,
  asToolCallId,
  type HumanInputQuestion,
  type RunId,
} from '@shanhai/contracts';
import { closeDb, EventStore, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { InMemoryHumanInputBridge } from './human-input-bridge.ts';
import { InMemoryHumanInputResumeStore } from './human-input-resume-store.ts';
import { Orchestrator } from './orchestrator.ts';

const SID_A = asSessionId('s_emit_a_00000000000000000000000000000');
const SID_B = asSessionId('s_emit_b_00000000000000000000000000000');
const RUN_A = asRunId('r-A');
const RUN_B = asRunId('r-B');
const TC_A = asToolCallId('tc-A');
const TC_B = asToolCallId('tc-B');

const QUESTIONS: readonly HumanInputQuestion[] = [
  {
    question: 'Which logger?',
    header: 'Logger',
    options: [
      { label: 'pino', description: 'fast JSON' },
      { label: 'winston', description: 'configurable' },
    ],
    multiSelect: false,
  },
];

describe('Orchestrator §human-input §cross-restart-recovery resumeHuman emit user.choice.recorded', () => {
  let db: ReturnType<typeof openDb>;
  let bridge: InMemoryHumanInputBridge;
  let resumeStore: InMemoryHumanInputResumeStore;
  let published: AgentEvent[];
  let orchestrator: Orchestrator;
  // §human-input §cross-restart-recovery：注入 appendUserChoice 测试桩
  let appendUserChoiceSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useRealTimers();
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    // FK ON DELETE CASCADE：human_input_pending.session_id FK → session(id)，必须先建 session 行
    const sessionRepo = new SessionRepository(db);
    sessionRepo.create({
      id: SID_A,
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
    sessionRepo.create({
      id: SID_B,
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
    bridge = new InMemoryHumanInputBridge();
    resumeStore = new InMemoryHumanInputResumeStore();
    published = [];
    appendUserChoiceSpy = vi.fn(() => undefined);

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
    orchestrator = new Orchestrator({
      eventStore: store,
      tools,
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: () =>
        // 不实际起 run —— 测试只调 resumeHuman（不走 start/runLoop）。
        // 这里 chat 不被调到（resumeHuman 内部不开新 run），但类型需要可调用；
        // 给一个 noop async iterable 防 TS 报错。
        (async function* () {
          // empty
        })(),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => published.push(ev),
      humanInput: bridge as never,
      humanInputResumeStore: resumeStore,
      appendUserChoice: appendUserChoiceSpy as never,
    });

    // 把 session A 的挂起 + payload 注入 bridge + resumeStore
    bridge.request({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      questions: QUESTIONS,
    });
    // 在 resumeStore 里预先放好 payload（resumeHuman 反查需要）
    void resumeStore.save({
      sessionId: SID_A,
      runId: RUN_A,
      requestId: bridge.listPending(SID_A)[0]?.requestId as never,
      messageLog: [
        {
          role: 'assistant',
          content: 'I need to ask',
          toolCalls: [{ id: 'call-llm-A' as never, name: 'ask_user', args: { questions: [] } }],
        },
      ] as never,
      pendingToolCallId: TC_A,
      llmToolCallId: 'call-llm-A',
      createdAt: '2026-09-23T10:00:00.000Z' as never,
    });
    // 把 questions 注入 orchestrator 的 pendingHumanInputs（模拟 forwardRequestPermission
    //   已塞过；不真正起 run 走 executeTools 那条路径）。
    const internalA = orchestrator as unknown as {
      pendingHumanInputs: Map<typeof RUN_A, { questions: typeof QUESTIONS }>;
    };
    internalA.pendingHumanInputs.set(RUN_A, { questions: QUESTIONS } as never);
  });
  afterEach(() => closeDb(db));

  function pickUcEvent(runId: RunId): Extract<AgentEvent, { kind: 'user.choice.recorded' }> | null {
    for (const e of published) {
      if (e.kind === 'user.choice.recorded' && e.runId === runId) return e;
    }
    return null;
  }

  it('§empty-guard：resumeHuman 把 ask_user 结果放到 tool_calls 声明顺序的位置', async () => {
    const reqId = bridge.listPending(SID_A)[0]?.requestId as never;
    expect(reqId).toBeDefined();
    // 覆盖 payload：assistant 同一轮声明了 [ask_user, read_file]，且 read_file 结果已入日志。
    //   旧实现会把 ask_user 的结果追加到末尾 → [read_file, ask_user]，与 tool_calls 顺序相反。
    await resumeStore.save({
      sessionId: SID_A,
      runId: RUN_A,
      requestId: reqId,
      messageLog: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call-ask', name: 'ask_user', args: { questions: [] } },
            { id: 'call-read', name: 'read_file', args: { path: '/a.ts' } },
          ],
        },
        { role: 'tool', name: 'read_file', toolCallId: 'call-read', content: 'file body' },
      ] as never,
      pendingToolCallId: TC_A,
      llmToolCallId: 'call-ask',
      createdAt: '2026-09-23T10:00:00.000Z' as never,
    });

    // 截获 start 的入参（本用例不跑真实 run）
    const internal = orchestrator as unknown as {
      start: (input: {
        _resumeMessageLog?: Array<{ role: string; toolCallId?: string }>;
      }) => unknown;
    };
    const captured: { log: Array<{ role: string; toolCallId?: string }> | null } = { log: null };
    const originalStart = orchestrator.start.bind(orchestrator);
    internal.start = (input) => {
      captured.log = input._resumeMessageLog ?? null;
      return Promise.resolve({ runId: RUN_A, done: Promise.resolve({ status: 'completed' }) });
    };
    try {
      await orchestrator.resumeHuman({
        sessionId: SID_A,
        requestId: reqId,
        answers: { '0': 'pino' },
      });
    } finally {
      (orchestrator as unknown as { start: unknown }).start = originalStart;
    }

    const log = captured.log;
    expect(log).not.toBeNull();
    expect(log?.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool']);
    expect(log?.[1]?.toolCallId).toBe('call-ask');
    expect(log?.[2]?.toolCallId).toBe('call-read');
  });

  it('resumeHuman → emit user.choice.recorded 一次（结构化 message 字段一致）', async () => {
    // 拿 requestId（A session 上挂的那条）
    const reqId = bridge.listPending(SID_A)[0]?.requestId;
    expect(reqId).toBeDefined();
    await orchestrator.resumeHuman({
      sessionId: SID_A,
      requestId: reqId as never,
      answers: { '0': 'pino' },
    });

    // 1) appendUserChoice 被调一次（写库路径）
    expect(appendUserChoiceSpy).toHaveBeenCalledTimes(1);
    // §dedupe：额外携带 messageId + at —— 让落库版本与 live 事件是同一条消息。
    expect(appendUserChoiceSpy).toHaveBeenCalledWith({
      sessionId: SID_A,
      questions: QUESTIONS,
      answers: { '0': 'pino' },
      runId: RUN_A,
      messageId: expect.any(String),
      at: '2026-09-23T10:00:00.000Z',
    });

    // 2) emit user.choice.recorded 一次
    const ev = pickUcEvent(RUN_A);
    expect(ev).not.toBeNull();
    expect(ev?.kind).toBe('user.choice.recorded');
    expect(ev?.sessionId).toBe(SID_A);
    expect(ev?.runId).toBe(RUN_A);
    expect(ev?.message.role).toBe('user_choice');
    // §dedupe：emit 与落库共用同一个 message id
    const firstAppendCall = appendUserChoiceSpy.mock.calls[0]?.[0] as
      | { messageId?: string }
      | undefined;
    expect(ev?.message.id).toBe(firstAppendCall?.messageId);
    expect(ev?.message.parts).toEqual([{ type: 'text', text: 'pino' }]);
    // meta.userChoice 结构化数据
    expect(ev?.message.meta?.userChoice?.questions).toHaveLength(1);
    expect(ev?.message.meta?.userChoice?.questions[0]?.header).toBe('Logger');
    expect(ev?.message.meta?.userChoice?.answers).toHaveLength(1);
    expect(ev?.message.meta?.userChoice?.answers[0]?.selectedLabels).toEqual(['pino']);
    expect(ev?.message.meta?.userChoice?.runId).toBe(RUN_A);
  });

  it('appendUserChoice 返回 seq → emit 的 user.choice.recorded 带同一 seq（seqGuard / lastSeq 前进）', async () => {
    const seqs: Array<number | undefined> = [];
    orchestrator.subscribe(SID_A, (e, seq) => {
      if (e.kind === 'user.choice.recorded') seqs.push(seq);
    });
    appendUserChoiceSpy.mockImplementationOnce(() => 42);
    const reqId = bridge.listPending(SID_A)[0]?.requestId;
    await orchestrator.resumeHuman({
      sessionId: SID_A,
      requestId: reqId as never,
      answers: { '0': 'pino' },
    });
    // renderer reducer 的 seqGuard 与 lastSeq 推进都依赖这个 seq
    expect(seqs).toEqual([42]);
  });

  it('appendUserChoice 抛错 → emit user.choice.recorded 仍走（§0.1 hard rule 10）', async () => {
    const reqId = bridge.listPending(SID_A)[0]?.requestId;
    // 让 appendUserChoice 抛错（模拟 SQLite unwritable）
    appendUserChoiceSpy.mockImplementationOnce(() => {
      throw new Error('SQLite unwritable');
    });
    await orchestrator.resumeHuman({
      sessionId: SID_A,
      requestId: reqId as never,
      answers: { '0': 'pino' },
    });
    // emit 仍触发 —— renderer 至少能拿到 live event（history.load 找不到 fallback）
    expect(pickUcEvent(RUN_A)).not.toBeNull();
  });

  it('未注入 deps.appendUserChoice → 不 emit user.choice.recorded（保持旧契约）', async () => {
    // 重新构造 orchestrator，不传 appendUserChoice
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
      chat: () => (async function* () {})(),
      now: () => '2026-09-23T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: (ev) => published.push(ev),
      humanInput: bridge as never,
      humanInputResumeStore: resumeStore,
      // 没传 appendUserChoice
    });
    const reqId = bridge.listPending(SID_A)[0]?.requestId;
    await o.resumeHuman({
      sessionId: SID_A,
      requestId: reqId as never,
      answers: { '0': 'pino' },
    });
    // 不发 user.choice.recorded（兼容旧部署：runtime 没把 history.appendUserChoice 注入）
    expect(pickUcEvent(RUN_A)).toBeNull();
  });

  it('多 session 并发 resumeHuman：emit 的 sessionId 与 requestId → runId 一一对应', async () => {
    // 注入 B session 的挂起 + payload
    bridge.request({
      sessionId: SID_B,
      runId: RUN_B,
      toolCallId: TC_B,
      questions: QUESTIONS,
    });
    const reqB = bridge.listPending(SID_B)[0]?.requestId;
    expect(reqB).toBeDefined();
    await resumeStore.save({
      sessionId: SID_B,
      runId: RUN_B,
      requestId: reqB as never,
      messageLog: [
        {
          role: 'assistant',
          content: 'I need to ask B',
          toolCalls: [{ id: 'call-llm-B' as never, name: 'ask_user', args: { questions: [] } }],
        },
      ] as never,
      pendingToolCallId: TC_B,
      llmToolCallId: 'call-llm-B',
      createdAt: '2026-09-23T10:00:00.000Z' as never,
    });
    // 把 questions 注入 pendingHumanInputs（B session）
    const internalB = orchestrator as unknown as {
      pendingHumanInputs: Map<typeof RUN_B, { questions: typeof QUESTIONS }>;
    };
    internalB.pendingHumanInputs.set(RUN_B, { questions: QUESTIONS } as never);

    // 串行触发两次 resumeHuman（A 再 B）
    const reqA = bridge.listPending(SID_A)[0]?.requestId;
    await orchestrator.resumeHuman({
      sessionId: SID_A,
      requestId: reqA as never,
      answers: { '0': 'pino' },
    });
    await orchestrator.resumeHuman({
      sessionId: SID_B,
      requestId: reqB as never,
      answers: { '0': 'winston' },
    });

    // 两个 emit 各归其 session / runId
    const evA = pickUcEvent(RUN_A);
    const evB = pickUcEvent(RUN_B);
    expect(evA?.sessionId).toBe(SID_A);
    expect(evA?.message.meta?.userChoice?.answers[0]?.selectedLabels).toEqual(['pino']);
    expect(evB?.sessionId).toBe(SID_B);
    expect(evB?.message.meta?.userChoice?.answers[0]?.selectedLabels).toEqual(['winston']);
    // appendUserChoice 被调 2 次（每次 resumeHuman 各自一次）
    expect(appendUserChoiceSpy).toHaveBeenCalledTimes(2);
  });

  it('方案 B：reopenQuestion 重新注册挂起 + 重新 emit question.asked，且可再次作答', async () => {
    // 模拟「回退到提问点」后旧挂起记录已随作答被清理
    const internal = orchestrator as unknown as {
      pendingHumanInputs: Map<RunId, unknown>;
      activeRunBySession: Map<unknown, RunId>;
    };
    internal.pendingHumanInputs.delete(RUN_A);
    internal.activeRunBySession.delete(SID_A);

    const messageLog = [
      { role: 'user', content: '帮我看看' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-llm-A', name: 'ask_user', args: { questions: [] } }],
      },
      { role: 'tool', toolCallId: 'call-llm-A', content: '{"suspended":true}' },
    ] as never;

    const reopened = await orchestrator.reopenQuestion({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      llmToolCallId: 'call-llm-A',
      questions: QUESTIONS,
      messageLog,
    });
    expect(reopened?.requestId).toBeTruthy();

    // 1) bridge 里出现新的挂起请求（旧 requestId 已失效）
    const pendingIds = bridge.listPending(SID_A).map((p) => p.requestId);
    expect(pendingIds).toContain(reopened?.requestId as never);

    // 2) renderer 收到新的 question.asked（据此重新弹卡）
    const asked = published.find(
      (e) => e.kind === 'question.asked' && e.requestId === reopened?.requestId,
    );
    expect(asked).toBeTruthy();
    expect(asked && 'questions' in asked ? asked.questions[0]?.header : null).toBe('Logger');

    // 3) resume payload 已按新 requestId 就位 → 用户可以再次作答
    const payload = await resumeStore.findByRequestId(reopened?.requestId as never);
    expect(payload?.llmToolCallId).toBe('call-llm-A');
    expect(payload?.sessionId).toBe(SID_A);
  });
});
