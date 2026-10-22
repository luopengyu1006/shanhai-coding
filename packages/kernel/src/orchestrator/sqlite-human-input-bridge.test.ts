// §human-input §cross-restart-recovery：SQLiteHumanInputBridge 单测
//   * request → DB row
//   * submit → DELETE row + wait resolve
//   * cancel → DELETE row + wait resolve
//   * listPending 返 record
//   * sweepExpired 清超时
//   * 跨重启恢复：构造新 bridge 后 listPending 仍能看到上一进程的 pending

import { asHumanInputRequestId, asRunId, asSessionId, asToolCallId } from '@shanhai/contracts';
import {
  closeDb,
  HumanInputPendingRepository,
  openDb,
  runMigrations,
  SessionRepository,
} from '@shanhai/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SQLiteHumanInputBridge } from './sqlite-human-input-bridge.ts';

const SID_A = asSessionId('s_a_0000000000000000000000000000000');
const SID_B = asSessionId('s_b_0000000000000000000000000000000');
const RUN_A = asRunId('r-A');
const RUN_B = asRunId('r-B');
const TC_A = asToolCallId('tc-A');
const TC_B = asToolCallId('tc-B');

describe('SQLiteHumanInputBridge', () => {
  let db: ReturnType<typeof openDb>;
  let repo: HumanInputPendingRepository;
  let bridge: SQLiteHumanInputBridge;

  beforeEach(() => {
    vi.useRealTimers();
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    // §007 FK ON DELETE CASCADE：human_input_pending.session_id FK → session(id)，
    //   必须先建 session 行，否则 INSERT 失败、bridge.request 内部静默 fallback 到 cancelled。
    const sessionRepo = new SessionRepository(db);
    sessionRepo.create({
      id: SID_A,
      workspaceRoot: '/tmp',
      projectKey: 'p' as never,
      profileId: 'default' as never,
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
    sessionRepo.create({
      id: SID_B,
      workspaceRoot: '/tmp',
      projectKey: 'p' as never,
      profileId: 'default' as never,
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
    repo = new HumanInputPendingRepository(db);
    bridge = new SQLiteHumanInputBridge({ repo, defaultTimeoutMs: 60_000 });
  });
  afterEach(() => closeDb(db));

  it('request → DB row 写入；listPending 拿到', () => {
    const ret = bridge.request({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      questions: [
        {
          question: 'pick',
          header: 'h',
          options: [{ label: 'a', description: '' }],
          multiSelect: false,
        },
      ],
    });
    expect(ret.requestId).toMatch(/^h-/);

    const pending = bridge.listPending(SID_A);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.sessionId).toBe(SID_A);
    expect(pending[0]?.requestId).toBe(ret.requestId);
    expect(pending[0]?.questions).toHaveLength(1);
  });

  it('submit → DELETE row + wait resolve 为 ok: true answers', async () => {
    const ret = bridge.request({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      questions: [],
    });
    const submitOk = bridge.submit({
      requestId: ret.requestId,
      answers: { q0: 'a' },
    });
    expect(submitOk).toBe(true);

    await expect(ret.wait).resolves.toMatchObject({ ok: true, answers: { q0: 'a' } });
    expect(bridge.listPending(SID_A)).toHaveLength(0);
  });

  it('cancel → DELETE row + wait resolve 为 ok: false cancelled', async () => {
    const ret = bridge.request({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      questions: [],
    });
    const cancelOk = bridge.cancel({ requestId: ret.requestId, reason: 'user_cancelled' });
    expect(cancelOk).toBe(true);

    await expect(ret.wait).resolves.toMatchObject({
      ok: false,
      cancelled: true,
      reason: 'user_cancelled',
    });
    expect(bridge.listPending(SID_A)).toHaveLength(0);
  });

  it('updateMessageLogForRequest + updateLlmToolCallIdForRequest 都落 DB', () => {
    const ret = bridge.request({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      questions: [{ question: 'q', header: 'h', options: [], multiSelect: false }],
    });
    const r1 = bridge.updateMessageLogForRequest(ret.requestId, [
      { role: 'assistant', content: 'think...' },
    ]);
    expect(r1.ok).toBe(true);
    const r2 = bridge.updateLlmToolCallIdForRequest(ret.requestId, 'call-llm-abc');
    expect(r2.ok).toBe(true);
    const got = bridge.getPendingPayload(ret.requestId);
    expect(got?.llmToolCallId).toBe('call-llm-abc');
    expect(got?.messageLog).toEqual([{ role: 'assistant', content: 'think...' }]);
  });

  it('§cross-restart-recovery：新进程构造 bridge 后 listPending 拿到遗留 request', () => {
    // 进程 A
    const retA = bridge.request({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      questions: [{ question: 'q', header: 'h', options: [], multiSelect: false }],
    });
    bridge.updateMessageLogForRequest(retA.requestId, [{ role: 'assistant', content: 'plan' }]);

    // 模拟进程死亡 + 重启：构造新 bridge（同一 db in-memory 模拟 SQLite 持久化）
    void bridge;
    const repo2 = new HumanInputPendingRepository(db);
    const bridge2 = new SQLiteHumanInputBridge({ repo: repo2 });
    const recovered = bridge2.listPending(SID_A);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.requestId).toBe(retA.requestId);
    const payload = bridge2.getPendingPayload(recovered[0]?.requestId as never);
    expect(payload?.messageLog).toEqual([{ role: 'assistant', content: 'plan' }]);
  });

  it('sweepExpired 删所有 timeout_at 已过期的 row，不影响未过期', () => {
    bridge.request({
      sessionId: SID_A,
      runId: RUN_A,
      toolCallId: TC_A,
      questions: [],
      timeoutMs: -1, // 立即超时
    });
    bridge.request({
      sessionId: SID_A,
      runId: asRunId('r-fresh'),
      toolCallId: TC_A,
      questions: [],
      timeoutMs: 60_000,
    });
    expect(bridge.listPending(SID_A)).toHaveLength(2);
    // sweep 现在（timeout 已过）
    const r = bridge.sweepExpired();
    expect(r.ok).toBe(true);
    expect(bridge.listPending(SID_A)).toHaveLength(1);
  });

  it('cancelAll 把所有 in-flight wait resolve + 清表', async () => {
    const a = bridge.request({ sessionId: SID_A, runId: RUN_A, toolCallId: TC_A, questions: [] });
    const b = bridge.request({ sessionId: SID_B, runId: RUN_B, toolCallId: TC_B, questions: [] });
    bridge.cancelAll('process_exit');
    await expect(a.wait).resolves.toMatchObject({ ok: false, cancelled: true });
    await expect(b.wait).resolves.toMatchObject({ ok: false, cancelled: true });
    expect(bridge.listPending()).toHaveLength(0);
  });

  it('submit / cancel 不存在的 requestId 返 false（不抛错）', () => {
    expect(bridge.submit({ requestId: asHumanInputRequestId('does-not-exist'), answers: {} })).toBe(
      false,
    );
    expect(bridge.cancel({ requestId: asHumanInputRequestId('does-not-exist'), reason: 'x' })).toBe(
      false,
    );
  });

  // §Bug5 §timeout-cleanup：5min ask_user 没答时 onTimeout 钩子被 fire-and-forget 触发
  describe('onTimeout 钩子（§Bug5 §timeout-cleanup）', () => {
    it('setTimer 到期后 wait resolve 为 timeout，且 onTimeout 被调用', async () => {
      const onTimeout = vi.fn();
      bridge.setOnTimeout(onTimeout);
      // 用 50ms 短 timeout 跑一轮
      const shortBridge = new SQLiteHumanInputBridge({
        repo,
        setTimeout: ((cb: () => void, ms: number) => setTimeout(cb, ms)) as never,
        defaultTimeoutMs: 50,
      });
      shortBridge.setOnTimeout(onTimeout);
      const ret = shortBridge.request({
        sessionId: SID_A,
        runId: RUN_A,
        toolCallId: TC_A,
        questions: [],
      });
      // 等待 timeout 触发
      await expect(ret.wait).resolves.toMatchObject({ ok: false, timeout: true });
      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(onTimeout).toHaveBeenCalledWith({
        requestId: ret.requestId,
        runId: RUN_A,
        sessionId: SID_A,
      });
      // row 已删
      expect(shortBridge.listPending(SID_A)).toHaveLength(0);
    });

    it('setOnTimeout 后置注入覆盖构造时传入的 onTimeout（runtime 装配顺序保护）', async () => {
      const ctorFn = vi.fn();
      const lateFn = vi.fn();
      const ctorBridge = new SQLiteHumanInputBridge({
        repo,
        setTimeout: ((cb: () => void, ms: number) => setTimeout(cb, ms)) as never,
        defaultTimeoutMs: 50,
        onTimeout: ctorFn,
      });
      ctorBridge.setOnTimeout(lateFn);
      const ret = ctorBridge.request({
        sessionId: SID_A,
        runId: RUN_A,
        toolCallId: TC_A,
        questions: [],
      });
      await expect(ret.wait).resolves.toMatchObject({ ok: false, timeout: true });
      expect(ctorFn).not.toHaveBeenCalled();
      expect(lateFn).toHaveBeenCalledTimes(1);
    });

    it('onTimeout 抛错不影响 wait resolve（§0.1 hard rule 10）', async () => {
      const onTimeout = vi.fn(() => {
        throw new Error('orchestrator boom');
      });
      bridge.setOnTimeout(onTimeout);
      const shortBridge = new SQLiteHumanInputBridge({
        repo,
        setTimeout: ((cb: () => void, ms: number) => setTimeout(cb, ms)) as never,
        defaultTimeoutMs: 50,
      });
      shortBridge.setOnTimeout(onTimeout);
      const ret = shortBridge.request({
        sessionId: SID_A,
        runId: RUN_A,
        toolCallId: TC_A,
        questions: [],
      });
      // wait 仍正常 resolve 为 timeout —— bridge 契约不依赖外部行为
      await expect(ret.wait).resolves.toMatchObject({ ok: false, timeout: true });
      expect(onTimeout).toHaveBeenCalled();
    });

    it('未注入 onTimeout 时 timeout 行为降级（兼容旧契约，wait 仍 resolve 为 timeout）', async () => {
      const shortBridge = new SQLiteHumanInputBridge({
        repo,
        setTimeout: ((cb: () => void, ms: number) => setTimeout(cb, ms)) as never,
        defaultTimeoutMs: 50,
      });
      // 不调 setOnTimeout —— 模拟老 runtime 没装配钩子
      const ret = shortBridge.request({
        sessionId: SID_A,
        runId: RUN_A,
        toolCallId: TC_A,
        questions: [],
      });
      await expect(ret.wait).resolves.toMatchObject({ ok: false, timeout: true });
      // row 已删
      expect(shortBridge.listPending(SID_A)).toHaveLength(0);
    });

    it('submit 后 timeout 不再触发（已 settled）', async () => {
      const onTimeout = vi.fn();
      const shortBridge = new SQLiteHumanInputBridge({
        repo,
        setTimeout: ((cb: () => void, ms: number) => setTimeout(cb, ms)) as never,
        defaultTimeoutMs: 30,
      });
      shortBridge.setOnTimeout(onTimeout);
      const ret = shortBridge.request({
        sessionId: SID_A,
        runId: RUN_A,
        toolCallId: TC_A,
        questions: [],
      });
      // 立刻 submit
      shortBridge.submit({ requestId: ret.requestId, answers: { q0: 'a' } });
      await expect(ret.wait).resolves.toMatchObject({ ok: true });
      // 等 timeout 时长过去，验证 onTimeout 没被触发
      await new Promise((r) => setTimeout(r, 80));
      expect(onTimeout).not.toHaveBeenCalled();
    });
  });
});
