import { type AgentEvent, type LlmMessage, newRunId, type SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { appendSteerToMessageLog, buildSteerPromptContent, Orchestrator } from './orchestrator.ts';

const SID = 'sess-steer' as SessionId;
const RID = newRunId();
const AT = '2026-10-23T00:00:00.000Z' as never;

function makeOrchestrator(events: AgentEvent[] = []): Orchestrator {
  return new Orchestrator({
    publish: (ev: AgentEvent) => events.push(ev),
    now: () => AT,
  } as never);
}

/** 测试专用：直接置 active run（生产由 start() 写入）。 */
function markActive(o: Orchestrator, runId = RID): void {
  (o as unknown as { aborts: Map<string, AbortController> }).aborts.set(
    runId,
    new AbortController(),
  );
}

describe('Orchestrator.steer（P2 插话）', () => {
  it('未知 / 已结束的 run → 拒绝', () => {
    const o = makeOrchestrator();
    expect(o.steer(RID, '改方向')).toBe(false);
  });

  it('空文本不进入队列', () => {
    const o = makeOrchestrator();
    markActive(o);
    expect(o.steer(RID, '   ')).toBe(false);
    expect(o.steer(RID, '')).toBe(false);
  });

  it('活跃 run 入队，run 结束未生效时可由 takeUndeliveredSteers 回收（保序）', () => {
    const o = makeOrchestrator();
    markActive(o);
    expect(o.steer(RID, ' 用 JWT ')).toBe(true);
    expect(o.steer(RID, '不要 Cookie')).toBe(true);

    // run 收尾（cleanupRun 是 steer 剩余消息的回收点）
    (o as unknown as { cleanupRun: (id: string, o: unknown) => void }).cleanupRun(RID, {
      keepPendingHumanInput: false,
    });

    expect(o.takeUndeliveredSteers(RID)).toEqual([{ text: '用 JWT' }, { text: '不要 Cookie' }]);
    // 取回后清空，避免重复投递
    expect(o.takeUndeliveredSteers(RID)).toEqual([]);
  });

  it('flush 时注入 messageLog 并 emit steer.applied（含落库 hook）', () => {
    const events: AgentEvent[] = [];
    const persisted: Array<{ sessionId: string; runId: string; text: string }> = [];
    const o = new Orchestrator({
      publish: (ev: AgentEvent) => events.push(ev),
      now: () => AT,
      appendUserMessage: (input: { sessionId: string; runId: string; text: string }) => {
        persisted.push(input);
      },
    } as never);
    markActive(o);
    o.steer(RID, '改用 JWT');

    const messageLog: Array<{ role: string; content: string }> = [
      { role: 'tool', content: 'tool result' },
    ];
    const runCtx = { sessionId: SID, runId: RID, messageLog } as never;

    (
      o as unknown as {
        applyPendingSteers: (sid: SessionId, rid: string, log: unknown[], ctx: never) => void;
      }
    ).applyPendingSteers(SID, RID, messageLog, runCtx);

    expect(messageLog).toHaveLength(2);
    expect(messageLog[0]).toEqual({ role: 'tool', content: 'tool result' });
    // 合并 + 标注：只新增一条 user 消息，内容带「运行中插话」标记与原意
    expect(messageLog[1]?.role).toBe('user');
    expect(messageLog[1]?.content).toContain('改用 JWT');
    expect(messageLog[1]?.content).toContain('运行中插话');
    // 落库 / UI 仍按条：一条原文
    expect(persisted).toEqual([{ sessionId: SID, runId: RID, text: '改用 JWT' }]);
    expect(events.filter((e) => e.kind === 'steer.applied')).toHaveLength(1);

    // 生效后不再有残余
    (o as unknown as { cleanupRun: (id: string, o: unknown) => void }).cleanupRun(RID, {
      keepPendingHumanInput: false,
    });
    expect(o.takeUndeliveredSteers(RID)).toEqual([]);
  });

  it('带图片的插话：注入带 parts 的 user 消息，事件/落库携带附件（让 Agent 看这一屏）', () => {
    const events: AgentEvent[] = [];
    const persisted: Array<{ text: string; images?: unknown[] }> = [];
    const o = new Orchestrator({
      publish: (ev: AgentEvent) => events.push(ev),
      now: () => AT,
      appendUserMessage: (input: { text: string; images?: unknown[] }) => {
        persisted.push(input);
      },
    } as never);
    markActive(o);
    const IMG = { mimeType: 'image/jpeg', data: 'QUJD', source: 'browser_preview' as const };
    expect(o.steer(RID, '请看这一屏', [IMG])).toBe(true);

    const messageLog: LlmMessage[] = [{ role: 'tool', content: 'tool result' }];
    const runCtx = { sessionId: SID, runId: RID, messageLog } as never;
    (
      o as unknown as {
        applyPendingSteers: (sid: SessionId, rid: string, log: unknown[], ctx: never) => void;
      }
    ).applyPendingSteers(SID, RID, messageLog, runCtx);

    // 消息形态：content 是标注文本，parts = [text, image]
    const userMsg = messageLog[1];
    expect(userMsg?.role).toBe('user');
    expect(userMsg?.content).toContain('请看这一屏');
    expect(userMsg?.parts).toEqual([
      { type: 'text', text: expect.stringContaining('请看这一屏') },
      { type: 'image', mimeType: 'image/jpeg', data: 'QUJD' },
    ]);
    // 落库带原图；事件带 dataUrl 附件（气泡缩略图用）
    expect(persisted).toEqual([
      {
        sessionId: SID,
        runId: RID,
        text: '请看这一屏',
        images: [{ mimeType: 'image/jpeg', data: 'QUJD', source: 'browser_preview' }],
      },
    ]);
    const applied = events.find((e) => e.kind === 'steer.applied');
    expect(
      (applied as { attachments?: Array<{ kind: string; dataUrl: string }> } | undefined)
        ?.attachments,
    ).toEqual([
      {
        kind: 'image',
        name: expect.any(String),
        mimeType: 'image/jpeg',
        dataUrl: 'data:image/jpeg;base64,QUJD',
      },
    ]);
  });

  it('纯文本批量与带图插话同批：文本合并、带图单独成条', () => {
    const o = makeOrchestrator();
    markActive(o);
    o.steer(RID, '文本一');
    o.steer(RID, '带图的', [{ mimeType: 'image/jpeg', data: 'QQ==' }]);
    const messageLog: LlmMessage[] = [];
    const runCtx = { sessionId: SID, runId: RID, messageLog } as never;
    (
      o as unknown as {
        applyPendingSteers: (sid: SessionId, rid: string, log: unknown[], ctx: never) => void;
      }
    ).applyPendingSteers(SID, RID, messageLog, runCtx);
    // 两条：一条纯文本合并消息 + 一条带图 parts 消息
    expect(messageLog).toHaveLength(2);
    expect(messageLog[0]?.parts).toBeUndefined();
    expect(messageLog[1]?.parts?.some((p) => p.type === 'image')).toBe(true);
  });

  it('空文本 + 有图也能入队（只发图不写字）', () => {
    const o = makeOrchestrator();
    markActive(o);
    expect(o.steer(RID, '', [{ mimeType: 'image/jpeg', data: 'QQ==' }])).toBe(true);
    expect(o.steer(RID, '   ', [])).toBe(false); // 无文本且无图 → 拒绝
  });

  it('落库 hook 抛错不影响注入', () => {
    const o = new Orchestrator({
      publish: () => undefined,
      now: () => AT,
      appendUserMessage: () => {
        throw new Error('db down');
      },
    } as never);
    markActive(o);
    o.steer(RID, '仍然要注入');
    const messageLog: Array<{ role: string; content: string }> = [];
    const runCtx = { sessionId: SID, runId: RID, messageLog } as never;
    expect(() =>
      (
        o as unknown as {
          applyPendingSteers: (sid: SessionId, rid: string, log: unknown[], ctx: never) => void;
        }
      ).applyPendingSteers(SID, RID, messageLog, runCtx),
    ).not.toThrow();
    expect(messageLog).toHaveLength(1);
    expect(messageLog[0]?.content).toContain('仍然要注入');
  });

  it('同批多条插话合并成一条 user 消息（编号列表），落库/事件仍按条', () => {
    const events: AgentEvent[] = [];
    const persisted: Array<{ text: string }> = [];
    const o = new Orchestrator({
      publish: (ev: AgentEvent) => events.push(ev),
      now: () => AT,
      appendUserMessage: (input: { text: string }) => {
        persisted.push(input);
      },
    } as never);
    markActive(o);
    o.steer(RID, '改用 JWT');
    o.steer(RID, '别动登录页样式');

    const messageLog: Array<{ role: string; content: string }> = [
      { role: 'tool', content: 'tool result' },
    ];
    const runCtx = { sessionId: SID, runId: RID, messageLog } as never;
    (
      o as unknown as {
        applyPendingSteers: (sid: SessionId, rid: string, log: unknown[], ctx: never) => void;
      }
    ).applyPendingSteers(SID, RID, messageLog, runCtx);

    // 合并：只多一条 user，且是编号列表（避免连续 user 被当成并行指令）
    expect(messageLog).toHaveLength(2);
    const content = messageLog[1]?.content ?? '';
    expect(content).toContain('1. 改用 JWT');
    expect(content).toContain('2. 别动登录页样式');
    // 落库 / UI 仍是两条原文
    expect(persisted.map((p) => p.text)).toEqual(['改用 JWT', '别动登录页样式']);
    expect(events.filter((e) => e.kind === 'steer.applied')).toHaveLength(2);
  });
});

describe('appendSteerToMessageLog（P2 合并策略）', () => {
  it('buildSteerPromptContent：单条不编号，多条编号', () => {
    expect(buildSteerPromptContent(['a'])).toContain('\na');
    expect(buildSteerPromptContent(['a'])).not.toContain('1. a');
    expect(buildSteerPromptContent(['a', 'b'])).toContain('1. a\n2. b');
  });

  it('末尾已是 user（首轮注入）→ 拼接进原消息，不新增连续 user', () => {
    const log: LlmMessage[] = [{ role: 'user', content: '原始问题' }];
    appendSteerToMessageLog(log, [{ text: '补充说明' }]);
    expect(log).toHaveLength(1);
    expect(log[0]?.content).toContain('原始问题');
    expect(log[0]?.content).toContain('补充说明');
  });

  it('末尾不是 user（工具结果之后）→ 新起一条 user', () => {
    const log: LlmMessage[] = [{ role: 'tool', content: 'result' }];
    appendSteerToMessageLog(log, [{ text: '补充说明' }]);
    expect(log).toHaveLength(2);
    expect(log[1]?.role).toBe('user');
  });

  it('末尾 user 只有 parts 没有 content → 不覆盖，新起一条', () => {
    const log: LlmMessage[] = [
      { role: 'user', parts: [{ type: 'image', mimeType: 'image/png', data: 'x' }] },
    ];
    appendSteerToMessageLog(log, [{ text: '补充说明' }]);
    expect(log).toHaveLength(2);
  });

  it('带图插话不参与拼接：总是新起一条带 parts 的 user', () => {
    const log: LlmMessage[] = [{ role: 'user', content: '原始问题' }];
    appendSteerToMessageLog(log, [
      { text: '看这张图', images: [{ mimeType: 'image/jpeg', data: 'QQ==' }] },
    ]);
    expect(log).toHaveLength(2);
    expect(log[0]?.content).toBe('原始问题'); // 原消息不动
    expect(log[1]?.parts?.some((p) => p.type === 'image')).toBe(true);
  });
});
