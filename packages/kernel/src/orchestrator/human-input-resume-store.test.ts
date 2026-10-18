// §human-input-resume-store 单测：
//   §Bug1 §multi-session 维度 —— 覆盖 save/load/delete 互不干扰 / findByRequestId / cleanupByRequestId。
//
//   设计重点：原版 InMemoryHumanInputResumeStore 按 sessionId 单维度存，多 session 并发
//   会覆盖。本卡修复后 store 按 (sessionId, runId) 二维 key，互不覆盖 + cleanupByRequestId
//   原子清理（cancel / abort 路径用）。

import {
  asRunId,
  asSessionId,
  asToolCallId,
  type HumanInputRequestId,
  type HumanInputResumePayload,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { InMemoryHumanInputResumeStore } from './human-input-resume-store.ts';

function makePayload(input: {
  sessionId: string;
  runId: string;
  requestId: string;
  messageLog?: HumanInputResumePayload['messageLog'];
}): HumanInputResumePayload {
  const sessionId = asSessionId(input.sessionId);
  const runId = asRunId(input.runId);
  return {
    sessionId,
    runId,
    requestId: input.requestId as HumanInputRequestId,
    messageLog: input.messageLog ?? [],
    pendingToolCallId: asToolCallId(`ptc-${input.runId}`),
    llmToolCallId: `call-llm-${input.runId}`,
    createdAt: '2026-01-01T00:00:00.000Z' as never,
  };
}

describe('InMemoryHumanInputResumeStore', () => {
  it('save + load 二维 key 互不干扰（多 session 并发）', async () => {
    const store = new InMemoryHumanInputResumeStore();
    // session A 跑 run R1 时挂起 ask_user
    const payloadA = makePayload({
      sessionId: 's-A',
      runId: 'r-1',
      requestId: 'h-A-1',
    });
    // session B 跑 run R2 时挂起 ask_user（同时刻，与 A 完全独立）
    const payloadB = makePayload({
      sessionId: 's-B',
      runId: 'r-2',
      requestId: 'h-B-1',
    });
    await store.save(payloadA);
    await store.save(payloadB);

    // 两个 payload 都得能取出来（不会互相覆盖）
    const gotA = await store.load(asSessionId('s-A'), asRunId('r-1'));
    const gotB = await store.load(asSessionId('s-B'), asRunId('r-2'));
    expect(gotA?.requestId).toBe('h-A-1');
    expect(gotB?.requestId).toBe('h-B-1');
    expect(store._unsafe_sizeForTest()).toBe(2);
  });

  it('同 (sessionId, runId) 二次 save 是覆盖，符合「同 run 反复挂起」语义', async () => {
    const store = new InMemoryHumanInputResumeStore();
    const sid = asSessionId('s-A');
    const rid = asRunId('r-1');
    await store.save(makePayload({ sessionId: 's-A', runId: 'r-1', requestId: 'h-1' }));
    await store.save(makePayload({ sessionId: 's-A', runId: 'r-1', requestId: 'h-2' }));
    const got = await store.load(sid, rid);
    expect(got?.requestId).toBe('h-2');
    // 反查索引同步 —— 只有最新 requestId 留下，旧 requestId 已被覆盖
    const lookup = await store.findByRequestId('h-1' as HumanInputRequestId);
    expect(lookup).toBeNull();
    const lookup2 = await store.findByRequestId('h-2' as HumanInputRequestId);
    expect(lookup2?.sessionId).toBe(sid);
  });

  it('delete 按 (sessionId, runId) 单条清理，不影响其它条目', async () => {
    const store = new InMemoryHumanInputResumeStore();
    await store.save(makePayload({ sessionId: 's-A', runId: 'r-1', requestId: 'h-A' }));
    await store.save(makePayload({ sessionId: 's-B', runId: 'r-2', requestId: 'h-B' }));
    // 仅删 A
    await store.delete(asSessionId('s-A'), asRunId('r-1'));
    const gotA = await store.load(asSessionId('s-A'), asRunId('r-1'));
    const gotB = await store.load(asSessionId('s-B'), asRunId('r-2'));
    expect(gotA).toBeNull();
    expect(gotB?.requestId).toBe('h-B');
  });

  it('findByRequestId 反查：多 session 并发时不会拿错 payload', async () => {
    const store = new InMemoryHumanInputResumeStore();
    await store.save(makePayload({ sessionId: 's-A', runId: 'r-1', requestId: 'h-A' }));
    await store.save(makePayload({ sessionId: 's-B', runId: 'r-2', requestId: 'h-B' }));
    const lookupA = await store.findByRequestId('h-A' as HumanInputRequestId);
    const lookupB = await store.findByRequestId('h-B' as HumanInputRequestId);
    expect(lookupA?.sessionId).toBe(asSessionId('s-A'));
    expect(lookupA?.runId).toBe(asRunId('r-1'));
    expect(lookupB?.sessionId).toBe(asSessionId('s-B'));
    expect(lookupB?.runId).toBe(asRunId('r-2'));
  });

  it('cleanupByRequestId 原子清理 payload + 反查索引', async () => {
    const store = new InMemoryHumanInputResumeStore();
    await store.save(makePayload({ sessionId: 's-A', runId: 'r-1', requestId: 'h-A' }));
    await store.cleanupByRequestId('h-A' as HumanInputRequestId);
    // 反查 null
    const lookup = await store.findByRequestId('h-A' as HumanInputRequestId);
    expect(lookup).toBeNull();
    // load 也 null
    const got = await store.load(asSessionId('s-A'), asRunId('r-1'));
    expect(got).toBeNull();
  });

  it('clear() 清所有 payload + 反查索引', async () => {
    const store = new InMemoryHumanInputResumeStore();
    await store.save(makePayload({ sessionId: 's-A', runId: 'r-1', requestId: 'h-A' }));
    await store.save(makePayload({ sessionId: 's-B', runId: 'r-2', requestId: 'h-B' }));
    store.clear();
    expect(store._unsafe_sizeForTest()).toBe(0);
    expect(await store.findByRequestId('h-A' as HumanInputRequestId)).toBeNull();
  });
});
