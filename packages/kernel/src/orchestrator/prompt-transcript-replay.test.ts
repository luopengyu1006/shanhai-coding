// 方案 A：跨轮 prompt transcript 集成测试。
//   第一轮触发一次工具调用，结束后 transcript 落库；
//   第二轮（text-only history）启动时必须能重放上一轮的 assistant(tool_calls)
//   和 role:'tool' 结果，而不是只剩文本。
import {
  asProjectKeyId,
  asProviderId,
  asSessionId,
  type LlmRequest,
  type LlmStreamChunk,
  type SessionId,
  type Tool,
} from '@shanhai/contracts';
import {
  closeDb,
  EventStore,
  openDb,
  PromptTranscriptRepository,
  runMigrations,
  SessionRepository,
} from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from './../tools/tool-pipeline.ts';
import { Orchestrator } from './orchestrator.ts';

describe('Orchestrator — 方案 A transcript replay', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: SessionId;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    sessionId = asSessionId('s_transcript_replay');
    new SessionRepository(db).create({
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

  it('第二轮请求包含上一轮 assistant(tool_calls) + tool result', async () => {
    const stubTool = {
      manifest: {
        name: 'stub_tool',
        description: 'returns a fixed text',
        inputSchema: { type: 'object', properties: {} },
        permission: 'read' as const,
      },
      run() {
        return Promise.resolve({ ok: true, value: 'stub-output' }) as never;
      },
      validate() {
        return { ok: true } as never;
      },
    };

    const requests: LlmRequest[] = [];
    let chatCall = 0;
    const orchestrator = new Orchestrator({
      eventStore: new EventStore(db),
      tools: new Map<string, Tool>([['stub_tool', stubTool as never]]),
      pipeline: new ToolPipeline({
        authorize: {
          async authorize() {
            return { allowed: true };
          },
        },
        snapshot: makeNoopSnapshot(),
      }),
      snapshot: makeNoopSnapshot(),
      promptTranscript: new PromptTranscriptRepository(db),
      chat: (req): AsyncIterable<LlmStreamChunk> => {
        requests.push(req);
        const nth = chatCall++;
        return (async function* () {
          if (nth === 0) {
            yield {
              type: 'tool_call_delta' as const,
              index: 0,
              id: 'call_1' as never,
              name: 'stub_tool',
              argsJsonFragment: '{}',
            };
            yield { type: 'finish' as const, finishReason: 'tool_calls' as const };
            return;
          }
          yield { type: 'text_delta' as const, text: 'done' };
          yield { type: 'finish' as const, finishReason: 'stop' as const };
        })();
      },
      now: () => '2026-10-10T00:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
    });

    // 第一轮：user → assistant(tool_calls) → tool result → assistant('done')
    const first = await orchestrator.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: 'use the tool' }],
    });
    await first.done;

    // 第二轮：IPC 从 EventStore 重建的是 text-only history（没有 tool 链路）
    const second = await orchestrator.start({
      sessionId,
      trigger: 'user',
      history: [
        { role: 'user', content: 'use the tool' },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'follow up' },
      ],
    });
    await second.done;

    const secondReq = requests[requests.length - 1];
    expect(secondReq).toBeDefined();
    const toolMsg = secondReq?.messages.find((m) => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg?.toolCallId).toBe('call_1');
    expect(toolMsg?.content).toContain('stub-output');
    const assistantWithCalls = secondReq?.messages.find(
      (m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.id === 'call_1'),
    );
    expect(assistantWithCalls).toBeDefined();
    const lastUser = [...(secondReq?.messages ?? [])].reverse().find((m) => m.role === 'user');
    expect(lastUser).toMatchObject({ role: 'user', content: 'follow up' });
  });
});
