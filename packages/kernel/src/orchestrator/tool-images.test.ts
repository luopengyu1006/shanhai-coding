// ADR-0091：工具结果图片 → ToolResultContent{kind:'image'} → LLM parts（门控）→
//   vision 修复诊断（≤2 次/任务）→ transcript 落盘剥离。端到端级（MockProvider + 真 pipeline）。
import {
  asProjectKeyId,
  asProviderId,
  asSessionId,
  type LlmMessage,
  type LlmRequest,
  type LlmStreamChunk,
  type Tool,
} from '@shanhai/contracts';
import { MockProvider } from '@shanhai/providers';
import { closeDb, openDb, runMigrations, SessionRepository } from '@shanhai/storage';
import { makeManifest } from '@shanhai/tools-builtin';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNoopSnapshot, ToolPipeline } from '../tools/tool-pipeline.ts';
import { Orchestrator, type VisionRepairPort } from './orchestrator.ts';

const IMG = { mimeType: 'image/jpeg', data: 'aGVsbG8=' };

function screenshotTool(opts: { fail?: boolean; value?: unknown; mediaCount?: number } = {}): Tool {
  const media = Array.from({ length: opts.mediaCount ?? 1 }, () => IMG);
  return {
    manifest: makeManifest({
      name: 'shot_tool',
      title: 'shot',
      description: 'test screenshot tool',
      whenToUse: 'test',
      schema: { type: 'object', properties: {} },
      permission: 'read',
      cost: { tier: 'low' },
      stages: ['explore'],
      tags: [],
      concurrencySafe: true,
      origin: 'builtin',
    }),
    validate: () => ({ ok: true, value: {} }),
    execute: async () =>
      opts.fail === true
        ? { ok: false, error: new Error('page is a canvas'), media }
        : {
            ok: true,
            value: opts.value ?? { text: 'shot ok', path: 'C:/artifacts/shot.jpeg' },
            media,
          },
  };
}

describe('ADR-0091 tool result images (orchestrator wiring)', () => {
  let db: ReturnType<typeof openDb>;
  let sessionId: ReturnType<typeof asSessionId>;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionId = asSessionId('s_img');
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

  interface CapturedRun {
    requests: LlmRequest[];
    savedTranscripts: LlmMessage[][];
  }

  function build(
    tool: Tool,
    captured: CapturedRun,
    opts: {
      attachToolImages?: () => boolean;
      visionRepair?: VisionRepairPort;
    } = {},
  ): Orchestrator {
    const provider = new MockProvider({
      scenario: {
        id: 'shot',
        steps: [
          { kind: 'tool_calls', calls: [{ id: 'call_1', name: 'shot_tool', args: {} }] },
          { kind: 'text', text: 'done' },
        ],
      },
    });
    const pipeline = new ToolPipeline({
      authorize: {
        async authorize() {
          return { allowed: true };
        },
      },
      snapshot: makeNoopSnapshot(),
    });
    return new Orchestrator({
      eventStore: { append: async () => 0 } as never,
      tools: new Map([['shot_tool', tool as never]]),
      pipeline,
      snapshot: makeNoopSnapshot(),
      chat: (req) => {
        captured.requests.push(req);
        return provider.chatStream(req);
      },
      now: () => '2026-11-17T10:00:00.000Z',
      stateOf: async () => 'await_input',
      publish: () => undefined,
      promptTranscript: {
        load: () => null,
        save: (_sid, messages) => {
          captured.savedTranscripts.push(messages.map((m) => ({ ...m })));
          return { ok: true };
        },
        clear: () => ({ ok: true }),
      },
      ...(opts.attachToolImages !== undefined ? { attachToolImages: opts.attachToolImages } : {}),
      ...(opts.visionRepair !== undefined ? { visionRepair: opts.visionRepair } : {}),
    });
  }

  function lastToolMsg(req: LlmRequest): LlmMessage | undefined {
    for (let i = req.messages.length - 1; i >= 0; i -= 1) {
      const m = req.messages[i];
      if (m && m.role === 'tool') return m;
    }
    return undefined;
  }

  it('门控开启：tool 消息携带 parts（text + image），text 含 [screenshot path] 标记', async () => {
    const captured: CapturedRun = { requests: [], savedTranscripts: [] };
    const o = build(screenshotTool(), captured, { attachToolImages: () => true });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: '请截图' }],
    });
    await handle.done;

    const second = captured.requests[1];
    expect(second).toBeDefined();
    const toolMsg = lastToolMsg(second as LlmRequest);
    expect(toolMsg).toBeDefined();
    expect(toolMsg?.parts).toBeDefined();
    expect(toolMsg?.parts?.[0]?.type).toBe('text');
    expect(toolMsg?.parts?.some((p) => p.type === 'image')).toBe(true);
    expect(toolMsg?.content).toContain('[screenshot');
    expect(toolMsg?.content).toContain('C:/artifacts/shot.jpeg');
  });

  it('门控关闭（默认）：无 parts，但标记保留 —— 显式降级，不静默', async () => {
    const captured: CapturedRun = { requests: [], savedTranscripts: [] };
    const o = build(screenshotTool(), captured);
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: '请截图' }],
    });
    await handle.done;

    const second = captured.requests[1] as LlmRequest;
    const toolMsg = lastToolMsg(second);
    expect(toolMsg).toBeDefined();
    expect(toolMsg?.parts).toBeUndefined();
    expect(toolMsg?.content).toContain('[screenshot');
    expect(toolMsg?.content).toContain('C:/artifacts/shot.jpeg');
  });

  it('门控关闭：明确告知模型看不到图，并给出替代手段（不再连拍截图）', async () => {
    const captured: CapturedRun = { requests: [], savedTranscripts: [] };
    const o = build(screenshotTool(), captured);
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: '请截图' }],
    });
    await handle.done;

    const toolMsg = lastToolMsg(captured.requests[1] as LlmRequest);
    expect(toolMsg?.content).toContain('截图没有随本轮下发给模型');
    expect(toolMsg?.content).toContain('browser_snapshot');
  });

  it('门控开启：不追加「看不到图」的提示', async () => {
    const captured: CapturedRun = { requests: [], savedTranscripts: [] };
    const o = build(screenshotTool(), captured, { attachToolImages: () => true });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: '请截图' }],
    });
    await handle.done;

    const toolMsg = lastToolMsg(captured.requests[1] as LlmRequest);
    expect(toolMsg?.content).not.toContain('截图没有随本轮下发给模型');
  });

  it('transcript 落盘剥离 tool 图片 parts（执行期 messageLog 不受影响）', async () => {
    const captured: CapturedRun = { requests: [], savedTranscripts: [] };
    const o = build(screenshotTool(), captured, { attachToolImages: () => true });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: '请截图' }],
    });
    await handle.done;

    const inRun = lastToolMsg(captured.requests[1] as LlmRequest);
    expect(inRun?.parts?.some((p) => p.type === 'image')).toBe(true);

    const saved = captured.savedTranscripts.at(-1);
    expect(saved).toBeDefined();
    const savedTool = saved?.find((m) => m.role === 'tool');
    expect(savedTool).toBeDefined();
    const images = savedTool?.parts?.filter((p) => p.type === 'image') ?? [];
    expect(images).toHaveLength(0);
    // 剥离后 parts 保留文本替换项（不是整体删除 parts）
    expect(
      savedTool?.parts?.some(
        (p) => p.type === 'text' && p.text === '[image omitted: stale screenshot]',
      ),
    ).toBe(true);
  });

  it('失败 + visionRepair：诊断追加进 LLM 可见文本（上限在 createVisionRepair 单测覆盖）', async () => {
    const calls: string[] = [];
    const visionRepair: VisionRepairPort = {
      diagnose: async () => {
        calls.push('diagnose');
        return '页面被登录墙挡住';
      },
    };
    const captured: CapturedRun = { requests: [], savedTranscripts: [] };
    const o = build(screenshotTool({ fail: true }), captured, {
      attachToolImages: () => true,
      visionRepair,
    });
    const handle = await o.start({
      sessionId,
      trigger: 'user',
      history: [{ role: 'user', content: '请截图' }],
    });
    await handle.done;

    const second = captured.requests[1] as LlmRequest;
    const toolMsg = lastToolMsg(second);
    expect(toolMsg?.content).toContain('[vision-repair] 页面被登录墙挡住');
    expect(toolMsg?.content).toContain('[tool failed]');
    // 失败结果同样带图（修复链路输入）
    expect(toolMsg?.parts?.some((p) => p.type === 'image')).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('ADR-0091 createVisionRepair（单元）', () => {
  it('disabled / 无 chat → undefined（未装配，不静默）', async () => {
    const { createVisionRepair } = await import('../tools/vision-repair.ts');
    expect(createVisionRepair({ enabled: false, chat: () => null as never })).toBeUndefined();
    expect(createVisionRepair({ enabled: true, chat: undefined })).toBeUndefined();
  });

  it('chat 流返回诊断文本；调用失败 → null；每任务键 2 次后拒绝', async () => {
    const { createVisionRepair } = await import('../tools/vision-repair.ts');
    let fail = false;
    let n = 0;
    const chunks = (text: string): LlmStreamChunk[] => [{ type: 'text_delta', text }];
    const port = createVisionRepair({
      enabled: true,
      chat: (req) => {
        n += 1;
        if (fail) throw new Error('vision endpoint 400');
        const messages = (req as { messages: Array<{ parts?: Array<{ type: string }> }> }).messages;
        const user = messages[1];
        const hasImage = user?.parts?.some((p) => p.type === 'image') ?? false;
        if (!hasImage) throw new Error('vision request missing image part');
        return (async function* () {
          yield* chunks(`诊断${n}`);
        })();
      },
    });
    expect(port).toBeDefined();

    const input = {
      toolName: 'browser_task',
      args: { taskKey: 'login' },
      errorCode: 'PROGRAM_STUCK',
      errorText: 'stuck',
      images: [IMG],
    };
    const d1 = await port?.diagnose(input);
    expect(d1).toBe('诊断1');
    const d2 = await port?.diagnose(input);
    expect(d2).toBe('诊断2');
    // 第 3 次：超限 → null（显式降级）
    expect(await port?.diagnose(input)).toBeNull();

    // 不同任务键独立计数
    const other = await port?.diagnose({ ...input, args: { taskKey: 'search' } });
    expect(other).toBe('诊断3');

    // chat 抛错 → null
    fail = true;
    expect(await port?.diagnose({ ...input, args: { taskKey: 'upload' } })).toBeNull();
  });
});
