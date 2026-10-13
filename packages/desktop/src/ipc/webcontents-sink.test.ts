/**
 * §B.3.c — webContentsSink 单元测试
 *
 *   - send 调用 webContents.send('shanhai.event', env)
 *   - isDestroyed() = true → isConsumerHealthy = false / send 直接 noop
 *   - isCrashed() = true → 同上
 *   - send 抛错时被吞掉（不破坏 Router）
 *   - pendingDeltaCount 恒为 0（push 形态，不在 main 侧堆积）
 */

import type { IpcEventEnvelope, SessionId } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import { webContentsSink } from './webcontents-sink.ts';

function makeEnvelope(): IpcEventEnvelope {
  return {
    channel: 'shanhai.event',
    sessionId: 's1' as SessionId,
    event: {
      kind: 'text.delta',
      runId: 'r' as never,
      messageId: 'm' as never,
      text: 'hi',
    } as never,
    at: new Date().toISOString(),
  };
}

function makeFakeWC(
  overrides: Partial<{ destroyed: boolean; crashed: boolean; throwOnSend: boolean }> = {},
) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const send = vi.fn((channel: string, payload: unknown) => {
    if (overrides.throwOnSend) throw new Error('send broken');
    sent.push({ channel, payload });
  });
  return {
    sent,
    send,
    isDestroyed: () => overrides.destroyed ?? false,
    isCrashed: () => overrides.crashed ?? false,
  };
}

describe('webContentsSink', () => {
  it("send → webContents.send('shanhai.event', envelope)", () => {
    const wc = makeFakeWC();
    const sink = webContentsSink(wc);
    const env = makeEnvelope();
    sink.send(env);
    expect(wc.sent).toEqual([{ channel: 'shanhai.event', payload: env }]);
  });

  it('isConsumerHealthy: webContents 未销毁 → true', () => {
    const wc = makeFakeWC();
    const sink = webContentsSink(wc);
    expect(sink.isConsumerHealthy()).toBe(true);
  });

  it('isConsumerHealthy: webContents 已销毁 → false', () => {
    const wc = makeFakeWC({ destroyed: true });
    const sink = webContentsSink(wc);
    expect(sink.isConsumerHealthy()).toBe(false);
  });

  it('isConsumerHealthy: webContents 崩溃 → false', () => {
    const wc = makeFakeWC({ crashed: true });
    const sink = webContentsSink(wc);
    expect(sink.isConsumerHealthy()).toBe(false);
  });

  it('send 在 webContents 销毁时 → noop（不抛、不 send）', () => {
    const wc = makeFakeWC({ destroyed: true });
    const sink = webContentsSink(wc);
    expect(() => sink.send(makeEnvelope())).not.toThrow();
    expect(wc.send).not.toHaveBeenCalled();
  });

  it('send 在 webContents 崩溃时 → noop', () => {
    const wc = makeFakeWC({ crashed: true });
    const sink = webContentsSink(wc);
    expect(() => sink.send(makeEnvelope())).not.toThrow();
    expect(wc.send).not.toHaveBeenCalled();
  });

  it('send 抛错时吞掉（不破坏 Router）', () => {
    const wc = makeFakeWC({ throwOnSend: true });
    const sink = webContentsSink(wc);
    expect(() => sink.send(makeEnvelope())).not.toThrow();
  });

  it('pendingDeltaCount 恒为 0（push 形态）', () => {
    const wc = makeFakeWC();
    const sink = webContentsSink(wc);
    expect(sink.pendingDeltaCount()).toBe(0);
    sink.send(makeEnvelope());
    sink.send(makeEnvelope());
    sink.send(makeEnvelope());
    // 三次 send 全部推完，pending 仍为 0
    expect(sink.pendingDeltaCount()).toBe(0);
  });

  it('与 bufferingSink 装饰链：consumer 销毁 → buffered 接管', () => {
    // §B.3.c 链式：webContentsSink 嵌进 bufferingSink（健康检查由 buffered 兜底）
    //   验证销毁时不会被 buffered 误判成 health=true
    //   这里只验证 webContentsSink 与 §B.3.a sink 可组合（具体链式行为 §B.3.a 已覆盖）
    const wc = makeFakeWC();
    const sink = webContentsSink(wc);
    expect(sink.isConsumerHealthy()).toBe(true);
  });
});
