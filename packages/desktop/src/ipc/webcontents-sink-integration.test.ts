/**
 * §B.3.c — webContentsSink + IpcRouter 集成测试
 *
 *   验证 main.ts 装配切换后整条管线：
 *     1) ipcMain.handle(channel, listener) 注册 listener
 *     2) listener 调 router.handleEnvelope(envelope) → 返 IpcResponseEnvelope（完整字段）
 *     3) runtime 事件经 route → webContentsSink.send → webContents.send('shanhai.event', env)
 *     4) sink.isConsumerHealthy 反映 webContents 销毁状态
 *
 *   不需要 Electron 进程；fake ipcMain + fake webContents 即可。
 */

import { IPC_ROUTER_SKIPLIST, IPC_WHITELIST, type IpcRequestEnvelope } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { IpcRouter } from './ipc-router.ts';
import { webContentsSink } from './webcontents-sink.ts';

function makeFakeIpcMain() {
  const handlers = new Map<string, (e: unknown, p: unknown) => Promise<unknown> | unknown>();
  return {
    handlers,
    handle(
      channel: string,
      listener: (e: unknown, p: unknown) => Promise<unknown> | unknown,
    ): void {
      handlers.set(channel, listener);
    },
  };
}

function makeFakeWebContents(opts: { destroyed?: boolean; crashed?: boolean } = {}) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  return {
    sent,
    send: (channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    },
    isDestroyed: () => opts.destroyed ?? false,
    isCrashed: () => opts.crashed ?? false,
  };
}

function makeStubRouter(sink: ReturnType<typeof webContentsSink>) {
  return new IpcRouter({
    runtime: { orchestrator: {} } as never,
    pool: { acquire: () => ({}), release: () => undefined, status: () => ({}) } as never,
    taskQueue: {} as never,
    guard: {} as never,
    history: {} as never,
    usage: {} as never,
    globalCostCap: {} as never,
    traceRepository: {} as never,
    skillsLoader: {} as never,
    slashRegistry: {} as never,
    dataDir: '/tmp',
    sink,
  });
}

describe('B.3.c webContentsSink + IpcRouter 装配集成', () => {
  it('ipcMain.handle 注册后调 listener 走 handleEnvelope', async () => {
    const fakeIpcMain = makeFakeIpcMain();
    const wc = makeFakeWebContents();
    const router = makeStubRouter(webContentsSink(wc));
    router.attachToIpcMain(fakeIpcMain);
    // §B.3.c：验证白名单中**非 skiplist** 的 channel 全注册；
    //   skiplist（window.* + memorySettings.*）由 caller 在 attachToIpcMain 之后
    //   自行 ipcMain.handle，不挂 envelope（避免重复注册报错）。
    const skip = new Set<string>(IPC_ROUTER_SKIPLIST);
    for (const ch of IPC_WHITELIST) {
      if (skip.has(ch)) continue;
      expect(fakeIpcMain.handlers.has(ch), `missing handler for ${ch}`).toBe(true);
    }
    // 触发一个未实现的 channel → 走 E_NOT_IMPLEMENTED
    const env: IpcRequestEnvelope = {
      channel: 'shanhai.config.get' as IpcRequestEnvelope['channel'],
      requestId: 'req-1' as IpcRequestEnvelope['requestId'],
      params: {},
      at: '2026-10-13T10:00:00.000Z',
    };
    const handler = fakeIpcMain.handlers.get('shanhai.config.get');
    if (!handler) throw new Error('handler shanhai.config.get not registered');
    const resp = (await handler({}, env)) as {
      ok: boolean;
      channel: string;
      requestId: string;
      at: string;
      error?: { code: string };
    };
    expect(resp.channel).toBe('shanhai.config.get');
    expect(resp.requestId).toBe('req-1');
    expect(resp.at.length).toBeGreaterThan(0);
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('E_NOT_IMPLEMENTED');
  });

  it("runtime 事件经 route → webContents.send('shanhai.event', env)", () => {
    const wc = makeFakeWebContents();
    const router = makeStubRouter(webContentsSink(wc));
    // state-change 类事件（tool.call.completed）不走 bufferText，立即 forward
    router.route({
      sessionId: 's1' as never,
      event: {
        kind: 'tool.call.completed',
        runId: 'r' as never,
        toolCallId: 't1' as never,
        result: { kind: 'inline', text: 'ok' },
        isError: false,
        durationMs: 5,
      },
    });
    expect(wc.sent.length).toBe(1);
    expect(wc.sent[0]?.channel).toBe('shanhai.event');
    const env = wc.sent[0]?.payload as { sessionId: string; event: { kind: string } };
    expect(env.sessionId).toBe('s1');
    expect(env.event.kind).toBe('tool.call.completed');
  });

  it('webContents 销毁时 sink.isConsumerHealthy 反映', () => {
    const wcHealthy = makeFakeWebContents();
    const wcDead = makeFakeWebContents({ destroyed: true });
    const sinkH = webContentsSink(wcHealthy);
    const sinkD = webContentsSink(wcDead);
    expect(sinkH.isConsumerHealthy()).toBe(true);
    expect(sinkD.isConsumerHealthy()).toBe(false);
  });

  it('webContents 销毁后 route 不会 send（不抛）', () => {
    const wc = makeFakeWebContents({ destroyed: false });
    const router = makeStubRouter(webContentsSink(wc));
    // 模拟 webContents 销毁
    wc.isDestroyed = () => true;
    expect(() =>
      router.route({
        sessionId: 's1' as never,
        event: {
          kind: 'tool.call.completed',
          runId: 'r' as never,
          toolCallId: 't1' as never,
          result: { kind: 'inline', text: 'ok' },
          isError: false,
          durationMs: 5,
        },
      }),
    ).not.toThrow();
    expect(wc.sent.length).toBe(0);
  });

  it('webContents 崩溃时 sink 不 send', () => {
    const wc = makeFakeWebContents({ crashed: true });
    const router = makeStubRouter(webContentsSink(wc));
    router.route({
      sessionId: 's1' as never,
      event: {
        kind: 'tool.call.completed',
        runId: 'r' as never,
        toolCallId: 't1' as never,
        result: { kind: 'inline', text: 'ok' },
        isError: false,
        durationMs: 5,
      },
    });
    expect(wc.sent.length).toBe(0);
  });

  it('同 channel 多次 invoke → 独立 envelope（互不污染）', async () => {
    const fakeIpcMain = makeFakeIpcMain();
    const wc = makeFakeWebContents();
    const router = makeStubRouter(webContentsSink(wc));
    router.attachToIpcMain(fakeIpcMain);
    const handler = fakeIpcMain.handlers.get('shanhai.config.get');
    if (!handler) throw new Error('handler shanhai.config.get not registered');
    const env1: IpcRequestEnvelope = {
      channel: 'shanhai.config.get' as IpcRequestEnvelope['channel'],
      requestId: 'req-1' as IpcRequestEnvelope['requestId'],
      params: {},
      at: '2026-10-13T10:00:00.000Z',
    };
    const env2: IpcRequestEnvelope = {
      channel: 'shanhai.config.get' as IpcRequestEnvelope['channel'],
      requestId: 'req-2' as IpcRequestEnvelope['requestId'],
      params: {},
      at: '2026-10-13T10:00:01.000Z',
    };
    const r1 = (await handler({}, env1)) as { requestId: string };
    const r2 = (await handler({}, env2)) as { requestId: string };
    expect(r1.requestId).toBe('req-1');
    expect(r2.requestId).toBe('req-2');
  });

  it('注册的 listener 数量 = IPC_WHITELIST.length - IPC_ROUTER_SKIPLIST.length（skiplist 由 caller 自挂）', () => {
    const fakeIpcMain = makeFakeIpcMain();
    const wc = makeFakeWebContents();
    const router = makeStubRouter(webContentsSink(wc));
    router.attachToIpcMain(fakeIpcMain);
    expect(fakeIpcMain.handlers.size).toBe(IPC_WHITELIST.length - IPC_ROUTER_SKIPLIST.length);
  });

  it('sink 抛错被吞（verify_sink_error_swallowing）', () => {
    // 模拟 send 抛错的 webContents
    const sent: unknown[] = [];
    const wc = {
      send: vi.fn(() => {
        throw new Error('wc.send broken');
      }),
      isDestroyed: () => false,
      isCrashed: () => false,
    };
    const sink = webContentsSink(wc);
    expect(() =>
      sink.send({
        channel: 'shanhai.event',
        sessionId: 's1' as never,
        event: { kind: 'text.delta' } as never,
        at: new Date().toISOString(),
      }),
    ).not.toThrow();
    expect(sent.length).toBe(0);
  });
});
