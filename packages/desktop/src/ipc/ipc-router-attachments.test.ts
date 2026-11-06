/**
 * §M4-18-a — 输入框图片附件经 IPC 进入 prompt 的通路。
 *
 *   这里用纯 stub runtime（不建 SQLite），覆盖三条契约：
 *     1. 图片附件 → user message.parts（ContentPart{type:'image'}）落库；
 *     2. 同一轮 StartInput.history 的 user turn 带 LlmMessagePart{type:'image'}；
 *     3. 运行中（有 active run）带图片发送 → E_BAD_REQUEST，而不是静默丢弃。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RendererEvent } from '@shanhai/contracts';
import { ArtifactStore } from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeHandle } from './../runtime/runtime-bootstrap.ts';
import { IpcRouter } from './ipc-router.ts';

const SID = 'sess_img_000000000000000000000000000' as never;
const IMAGE = { kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'QUJD' };

function makeRouter(
  opts: { activeRunId?: string | null } = {},
  runtimeExtra: Record<string, unknown> = {},
) {
  const appendUserMessage = vi.fn(() => 1);
  const start = vi.fn(() => ({
    sessionId: SID,
    runId: 'run-img' as never,
    abort: async () => undefined,
    done: Promise.resolve({ status: 'completed', runId: 'run-img' as never }),
  }));
  const runtime = {
    orchestrator: {
      start,
      subscribe: vi.fn(() => () => undefined),
      getState: vi.fn(() => 'await_input' as const),
      getActiveRunId: vi.fn(() => opts.activeRunId ?? null),
    },
    eventStore: { lastSeq: () => -1 },
    turnCheckpoints: {
      beginTurn: vi.fn(),
      finalizeTurn: vi.fn(async () => undefined),
      abortTurn: vi.fn(),
    },
    ...runtimeExtra,
  } as unknown as RuntimeHandle;
  const history = {
    appendUserMessage,
    loadBySession: () => ({ events: [], lastSeq: 0 }),
  };
  const sink = {
    isConsumerHealthy: () => true,
    pendingDeltaCount: () => 0,
    send: (_env: { channel: string; event: RendererEvent; sessionId: string }) => undefined,
  };
  const router = new IpcRouter({
    runtime,
    pool: { acquire: () => ({}), release: () => undefined } as never,
    history: history as never,
    sink,
  });
  return { router, start, appendUserMessage };
}

async function send(router: IpcRouter, withImage: boolean) {
  return (await router.handle('shanhai.session.send', {
    params: { sessionId: SID, text: '看图', ...(withImage ? { attachments: [IMAGE] } : {}) },
  } as never)) as { ok: boolean; error?: { code?: string } };
}

describe('IpcRouter — §M4-18-a 图片附件', () => {
  it('图片落库为 message.parts，并进入 StartInput.history 的 user parts', async () => {
    const ctx = makeRouter();
    const r = await send(ctx.router, true);
    expect(r.ok).toBe(true);

    const [sid, text, , runId, parts] = ctx.appendUserMessage.mock.calls[0] as unknown as [
      string,
      string,
      string,
      null,
      Array<{ type: string; mimeType?: string; data?: string }>,
    ];
    expect(sid).toBe(SID);
    expect(text).toBe('看图');
    expect(runId).toBeNull();
    expect(parts).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'QUJD', source: 'user_upload' },
    ]);

    const input = (ctx.start.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    const history = input['history'] as Array<{
      role: string;
      content: string;
      parts?: Array<{ type: string }>;
    }>;
    const lastUser = history[history.length - 1];
    expect(lastUser?.role).toBe('user');
    expect(lastUser?.parts).toEqual([
      { type: 'text', text: '看图' },
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
    ]);
    void ctx.router.dispose();
  });

  it('纯文本发送不带 parts（不改变旧行为）', async () => {
    const ctx = makeRouter();
    const r = await send(ctx.router, false);
    expect(r.ok).toBe(true);
    const [, , , , parts] = ctx.appendUserMessage.mock.calls[0] as unknown as [
      unknown,
      unknown,
      unknown,
      unknown,
      unknown[],
    ];
    expect(parts).toEqual([]);
    const input = (ctx.start.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    const history = input['history'] as Array<{ parts?: unknown }>;
    expect(history[history.length - 1]?.parts).toBeUndefined();
    void ctx.router.dispose();
  });

  it('运行中带图片 → E_BAD_REQUEST（不排队、不静默丢图）', async () => {
    const ctx = makeRouter({ activeRunId: 'run-active' });
    const r = await send(ctx.router, true);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('E_BAD_REQUEST');
    expect(ctx.start).not.toHaveBeenCalled();
    expect(ctx.appendUserMessage).not.toHaveBeenCalled();
    void ctx.router.dispose();
  });

  it('非法附件（非图片 / 空 data）被过滤，不影响文本发送', async () => {
    const ctx = makeRouter();
    const r = (await ctx.router.handle('shanhai.session.send', {
      params: {
        sessionId: SID,
        text: 'hi',
        attachments: [
          { kind: 'image', mimeType: 'application/pdf', data: 'QUJD' },
          { kind: 'image', mimeType: 'image/png', data: '' },
        ],
      },
    } as never)) as { ok: boolean };
    expect(r.ok).toBe(true);
    const [, , , , parts] = ctx.appendUserMessage.mock.calls[0] as unknown as [
      unknown,
      unknown,
      unknown,
      unknown,
      unknown[],
    ];
    expect(parts).toEqual([]);
    void ctx.router.dispose();
  });
});

/**
 * 回归：复制 md / 长文本 → 输入框显示附件胶囊 → 历史回放不能把附件正文
 * 还原成用户输入。消息只落 displayText + attachment_ref，正文只进 prompt。
 */
describe('IpcRouter — 附件正文与用户消息分离', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-att-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeRouterWithArtifacts() {
    const artifacts = new ArtifactStore({
      baseDir: join(dir, 'artifacts'),
      inlineThreshold: 2_000,
      maxBytesPerSession: 50 * 1024 * 1024,
    });
    return makeRouter({}, { artifacts, dataDir: dir });
  }

  async function sendTextAttachment(
    router: IpcRouter,
    text: string,
    body: string,
  ): Promise<{ ok: boolean; error?: { code?: string } }> {
    const ctx = router as unknown as {
      handle: (
        channel: string,
        env: unknown,
      ) => Promise<{ ok: boolean; error?: { code?: string } }>;
    };
    const r = await ctx.handle('shanhai.session.send', {
      params: {
        sessionId: SID,
        text,
        attachments: [{ kind: 'text', name: 'notes.md', mimeType: 'text/markdown', text: body }],
      },
    });
    void router.dispose();
    return r as never;
  }

  it('落库文本只含用户输入，正文放进 attachment_ref', async () => {
    const marker = 'ATTACHMENT_BODY_MARKER';
    const ctx = makeRouterWithArtifacts();
    const r = await sendTextAttachment(ctx.router, '帮我总结', `${marker}\n正文内容`);
    expect(r.ok).toBe(true);

    const call = ctx.appendUserMessage.mock.calls[0] as unknown as [
      string,
      string,
      string,
      null,
      Array<Record<string, unknown>>,
    ];
    expect(call[1]).toBe('帮我总结');
    expect(call[1]).not.toContain(marker);
    expect(call[4]).toHaveLength(1);
    expect(call[4][0]).toMatchObject({
      type: 'attachment_ref',
      name: 'notes.md',
      kind: 'text',
      status: 'ready',
    });
    expect(typeof call[4][0]?.['artifactAlias']).toBe('string');
  });

  it('小文本内联进 prompt（模型能直接读），但不进消息正文', async () => {
    const marker = 'SMALL_BODY_MARKER';
    const ctx = makeRouterWithArtifacts();
    const r = await sendTextAttachment(ctx.router, '看看这个', `${marker}\n一小段内容`);
    expect(r.ok).toBe(true);

    const input = (ctx.start.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    const history = input['history'] as Array<{ role: string; content: string }>;
    const lastUser = history[history.length - 1];
    expect(lastUser?.role).toBe('user');
    expect(lastUser?.content).toContain(marker);
    expect(lastUser?.content).not.toContain('attachment_ref');

    const call = ctx.appendUserMessage.mock.calls[0] as unknown as [string, string];
    expect(call[1]).not.toContain(marker);
  });

  it('大文本只给清单与 artifact 引用，正文不进入 history', async () => {
    const marker = 'HUGE_BODY_MARKER';
    const body = `${marker}\n${'长文本内容'.repeat(8_000)}`;
    const ctx = makeRouterWithArtifacts();
    const r = await sendTextAttachment(ctx.router, '总结要点', body);
    expect(r.ok).toBe(true);

    const input = (ctx.start.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    const history = input['history'] as Array<{ role: string; content: string }>;
    const lastUser = history[history.length - 1];
    expect(lastUser?.role).toBe('user');
    expect(lastUser?.content).not.toContain(marker);
    expect(lastUser?.content).toContain('附件清单');
    expect(lastUser?.content).toContain('artifact_read');

    const call = ctx.appendUserMessage.mock.calls[0] as unknown as [string, string];
    expect(call[1]).toBe('总结要点');
  });
});
