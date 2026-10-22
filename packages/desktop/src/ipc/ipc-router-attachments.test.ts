/**
 * §M4-18-a — 输入框图片附件经 IPC 进入 prompt 的通路。
 *
 *   这里用纯 stub runtime（不建 SQLite），覆盖三条契约：
 *     1. 图片附件 → user message.parts（ContentPart{type:'image'}）落库；
 *     2. 同一轮 StartInput.history 的 user turn 带 LlmMessagePart{type:'image'}；
 *     3. 运行中（有 active run）带图片发送 → E_BAD_REQUEST，而不是静默丢弃。
 */
import type { RendererEvent } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeHandle } from './../runtime/runtime-bootstrap.ts';
import { IpcRouter } from './ipc-router.ts';

const SID = 'sess_img_000000000000000000000000000' as never;
const IMAGE = { kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'QUJD' };

function makeRouter(opts: { activeRunId?: string | null } = {}) {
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
