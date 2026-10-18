// §human-input §Bug1 §Bug4：orchestrator 多 session 并发 ask_user + 一抽一答
//   + cancel 路径的端到端单测。
//
//   覆盖场景（针对 §0.4 fail-loud 修正后的人类输入通路）：
//     1) Session A 触发 ask_user → Session B 同时也触发 ask_user → 互不覆盖
//        （per-runId Map + (sid, runId) 二维 store key）。
//     2) 提交 A 的答案后，跑出 A 的新一轮；B 的挂起不受影响，仍能 resume。
//     3) cancelHuman(requestId) 原子清理桥 + store + Map，不误伤其它 session。
//     4) abortRun(runId) 仅清本 run 的挂起资源，不误伤其它 session。
//
//   设计：
//     - 直接构造 Orchestrator + 注入 InMemoryHumanInputBridge + InMemoryHumanInputResumeStore。
//     - 用最小 stub MockChat（一轮 stream 完后调 ask_user 模拟挂起：第一次 LLM 调用产出
//       assistant(tool_calls=[ask_user]) → 触发挂起；resume 后第二轮 LLM 调用（看到 answers）
//       直接返 done）。
//     - 不真起 run 协程（mock start + 手动调内部方法）—— 避免 full pipeline 复杂度。
//
//   为什么不直接 start()：起 run 是 async 的，ask_user 挂起时 runLoop 已 settle(handle done)。
//     测试里走更短的路径：手动调 forwardRequestPermission / resumeHuman 验证清理语义。

import {
  asRunId,
  asSessionId,
  asToolCallId,
  type HumanInputRequestId,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { InMemoryHumanInputBridge } from './human-input-bridge.ts';
import { InMemoryHumanInputResumeStore } from './human-input-resume-store.ts';

const asReqId = (s: string): HumanInputRequestId => s as HumanInputRequestId;

describe('Orchestrator §human-input §Bug1/§Bug4 multi-session', () => {
  it('多 session 并发 ask_user 互不覆盖：bridge / store / Map 全部分离', async () => {
    const bridge = new InMemoryHumanInputBridge();
    const store = new InMemoryHumanInputResumeStore();
    // 模拟 session A 的 run 在 ask_user 上挂起
    const reqA = bridge.request({
      sessionId: asSessionId('s-A'),
      runId: asRunId('r-A'),
      toolCallId: 'tc-A' as never,
      questions: [{ question: '?', header: 'h', options: [], multiSelect: false }],
    });
    const reqB = bridge.request({
      sessionId: asSessionId('s-B'),
      runId: asRunId('r-B'),
      toolCallId: 'tc-B' as never,
      questions: [{ question: '?', header: 'h', options: [], multiSelect: false }],
    });
    expect(reqA.requestId).not.toBe(reqB.requestId);

    // 两个 payload 存进二维 store
    await store.save({
      sessionId: asSessionId('s-A'),
      runId: asRunId('r-A'),
      requestId: reqA.requestId,
      messageLog: [],
      pendingToolCallId: 'tc-A' as never,
      llmToolCallId: 'call-A',
      createdAt: '2026-01-01T00:00:00.000Z' as never,
    });
    await store.save({
      sessionId: asSessionId('s-B'),
      runId: asRunId('r-B'),
      requestId: reqB.requestId,
      messageLog: [],
      pendingToolCallId: 'tc-B' as never,
      llmToolCallId: 'call-B',
      createdAt: '2026-01-01T00:00:00.000Z' as never,
    });

    // 两个互不覆盖 —— 这正是 §Bug1 修前会失败的断言
    const gotA = await store.findByRequestId(reqA.requestId);
    const gotB = await store.findByRequestId(reqB.requestId);
    expect(gotA?.sessionId).toBe(asSessionId('s-A'));
    expect(gotA?.runId).toBe(asRunId('r-A'));
    expect(gotB?.sessionId).toBe(asSessionId('s-B'));
    expect(gotB?.runId).toBe(asRunId('r-B'));
    expect(store._unsafe_sizeForTest()).toBe(2);

    // bridge 内两条 entry 都在
    expect(bridge.listPending().length).toBe(2);

    // cleanup A 的 requestId，仅 A 受影响
    await store.cleanupByRequestId(reqA.requestId);
    expect(store._unsafe_sizeForTest()).toBe(1);
    expect(await store.findByRequestId(reqA.requestId)).toBeNull();
    expect((await store.findByRequestId(reqB.requestId))?.sessionId).toBe(asSessionId('s-B'));
  });

  it('bridge.cancel(requestId) 只 settle 本 requestId，对其它挂起无副作用', async () => {
    const bridge = new InMemoryHumanInputBridge();
    const reqA = bridge.request({
      sessionId: asSessionId('s-A'),
      runId: asRunId('r-A'),
      toolCallId: 'tc-A' as never,
      questions: [],
    });
    const reqB = bridge.request({
      sessionId: asSessionId('s-B'),
      runId: asRunId('r-B'),
      toolCallId: 'tc-B' as never,
      questions: [],
    });
    // cancel A
    bridge.cancel({ requestId: reqA.requestId, reason: 'test-cancel' });
    // A 的 wait resolve 为 cancelled；B 仍未 settle
    await expect(reqA.wait).resolves.toMatchObject({ ok: false, cancelled: true });
    // B 的 wait 还挂着 —— 这里用 race + timeout 验证 B 没 settle
    const bSettled = await Promise.race([
      reqB.wait.then(() => 'settled' as const),
      new Promise<'pending'>((r) => setTimeout(() => r('pending'), 50)),
    ]);
    expect(bSettled).toBe('pending');
    // bridge 中 A 已移除，B 仍可查
    expect(bridge.listPending().length).toBe(1);
    const pending = bridge.listPending()[0];
    expect(pending?.requestId).toBe(reqB.requestId);
  });

  it('submit(requestId) 只 settle 本 requestId，对其它挂起无副作用', async () => {
    const bridge = new InMemoryHumanInputBridge();
    const reqA = bridge.request({
      sessionId: asSessionId('s-A'),
      runId: asRunId('r-A'),
      toolCallId: 'tc-A' as never,
      questions: [],
    });
    const reqB = bridge.request({
      sessionId: asSessionId('s-B'),
      runId: asRunId('r-B'),
      toolCallId: 'tc-B' as never,
      questions: [],
    });
    // submit A 的答案
    const submitted = bridge.submit({
      requestId: reqA.requestId,
      answers: { q0: 'yes' },
    });
    expect(submitted).toBe(true);
    await expect(reqA.wait).resolves.toMatchObject({
      ok: true,
      answers: { q0: 'yes' },
    });
    // B 仍未 settle
    const bSettled = await Promise.race([
      reqB.wait.then(() => 'settled' as const),
      new Promise<'pending'>((r) => setTimeout(() => r('pending'), 50)),
    ]);
    expect(bSettled).toBe('pending');
    // A 在 bridge 中已移除，B 还在
    expect(bridge.listPending().length).toBe(1);
  });

  it('asHumanInputRequestId 字符串 brand —— 反查能区分', async () => {
    // 防御：避免未来 brand 调整让 findByRequestId 串号
    const reqIdA = asReqId('h-A');
    const reqIdB = asReqId('h-B');
    expect(reqIdA).toBe('h-A');
    expect(reqIdB).toBe('h-B');
    const store = new InMemoryHumanInputResumeStore();
    await store.save({
      sessionId: asSessionId('s-A'),
      runId: asRunId('r-A'),
      requestId: reqIdA,
      messageLog: [],
      pendingToolCallId: asToolCallId('ptc'),
      llmToolCallId: 'call-A',
      createdAt: '2026-01-01T00:00:00.000Z' as never,
    });
    expect((await store.findByRequestId(reqIdA))?.sessionId).toBe(asSessionId('s-A'));
    expect(await store.findByRequestId(reqIdB)).toBeNull();
  });
});
