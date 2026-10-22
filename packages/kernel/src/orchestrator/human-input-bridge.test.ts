// §human-input-bridge 单测：覆盖 request / submit / cancel / 幂等 / list / cancelAll。

import { asProjectKeyId, asProviderId, asSessionId } from '@shanhai/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryHumanInputBridge } from './human-input-bridge.ts';

const sessionId = asSessionId('s-test');
const runId = asProjectKeyId('r-1'); // 借用 brand（仅用于本测；不真用）
const toolCallId = asProviderId('tc-1'); // 借用 brand

function newBridge() {
  return new InMemoryHumanInputBridge();
}

describe('InMemoryHumanInputBridge', () => {
  let bridge: InMemoryHumanInputBridge;

  beforeEach(() => {
    bridge = newBridge();
  });

  it('request() 返回 requestId + 阻塞 wait Promise', async () => {
    const req = bridge.request({
      sessionId,
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    expect(req.requestId).toMatch(/^h-/);
    // 不 submit 的话 wait 永远不 resolve（这里用 race + timeout 验证）
    const settled = await Promise.race([
      req.wait.then(() => 'resolved' as const),
      new Promise<'pending'>((r) => setTimeout(() => r('pending'), 50)),
    ]);
    expect(settled).toBe('pending');
  });

  it('submit() 把 wait Promise resolve 为 { ok: true, answers }', async () => {
    const req = bridge.request({
      sessionId,
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    const waitPromise = req.wait;
    const submitted = bridge.submit({ requestId: req.requestId, answers: { q1: 'A' } });
    expect(submitted).toBe(true);
    const result = await waitPromise;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.answers).toEqual({ q1: 'A' });
  });

  it('submit 找不到 requestId: 返 false（不抛错）', () => {
    const ok = bridge.submit({
      requestId: 'h-doesnotexist' as never,
      answers: {},
    });
    expect(ok).toBe(false);
  });

  it('submit 同 requestId 两次：第二次返 false（避免 UI 双击）', () => {
    const req = bridge.request({
      sessionId,
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    expect(bridge.submit({ requestId: req.requestId, answers: {} })).toBe(true);
    expect(bridge.submit({ requestId: req.requestId, answers: {} })).toBe(false);
  });

  it('cancel() resolve wait 为 { ok: false, cancelled: true }', async () => {
    const req = bridge.request({
      sessionId,
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    const ok = bridge.cancel({ requestId: req.requestId, reason: 'abort' });
    expect(ok).toBe(true);
    const result = await req.wait;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect('cancelled' in result && result.cancelled).toBe(true);
      if ('reason' in result) expect(result.reason).toBe('abort');
    }
  });

  it('timeoutMs 到期自动 resolve 为 { ok: false, timeout: true }', async () => {
    vi.useFakeTimers();
    try {
      const req = bridge.request({
        sessionId,
        runId: runId as never,
        toolCallId: toolCallId as never,
        questions: [],
        timeoutMs: 100,
      });
      vi.advanceTimersByTime(150);
      const result = await req.wait;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect('timeout' in result && result.timeout).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('listPending() 返当前挂起清单；按 sessionId 过滤', () => {
    bridge.request({
      sessionId,
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    bridge.request({
      sessionId: asSessionId('other'),
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    const all = bridge.listPending();
    expect(all.length).toBe(2);
    const mine = bridge.listPending(sessionId);
    expect(mine.length).toBe(1);
    expect(mine[0]?.sessionId).toBe(sessionId);
  });

  it('cancelAll() 清掉所有挂起请求', async () => {
    const req1 = bridge.request({
      sessionId,
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    const req2 = bridge.request({
      sessionId: asSessionId('other'),
      runId: runId as never,
      toolCallId: toolCallId as never,
      questions: [],
    });
    bridge.cancelAll('bridge disposed');
    expect(bridge.listPending().length).toBe(0);
    const r1 = await req1.wait;
    const r2 = await req2.wait;
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
  });
});
