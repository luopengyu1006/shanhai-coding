// §human-input §multi-session / §cross-restart-recovery：HumanInputPendingRepository
//   单测 —— 直接建库 + 跑迁移 + 验证 CRUD + FK cascade + sweepExpired。
//
//   ABI 限制：better-sqlite3 binary 与本机 Node 不匹配时 skip 这些测（在测试环境下
//   也能正常 init openDb in-memory 后跑）。

import { asHumanInputRequestId, asRunId, asSessionId } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { HumanInputPendingRepository } from './human-input-pending-repository.ts';
import { SessionRepository } from './session-repository.ts';

describe('HumanInputPendingRepository — migration 007', () => {
  let db: ReturnType<typeof openDb>;
  let sessionRepo: SessionRepository;
  let repo: HumanInputPendingRepository;

  beforeEach(() => {
    db = openDb({ readonly: false, filePath: ':memory:' });
    runMigrations(db);
    sessionRepo = new SessionRepository(db);
    repo = new HumanInputPendingRepository(db);
  });
  afterEach(() => closeDb(db));

  it('migration 007 创建 human_input_pending 表 + 索引', () => {
    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='human_input_pending'",
      )
      .all();
    expect(tables.map((t) => t.name)).toContain('human_input_pending');
    const indexes = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='human_input_pending'",
      )
      .all();
    const names = indexes.map((i) => i.name);
    expect(names).toContain('idx_hip_session');
    expect(names).toContain('idx_hip_timeout');
  });

  it('create + getById 完整往返（包含 questions_json / message_log_json）', () => {
    const sid = asSessionId('s_test_0000000000000000000000000000');
    sessionRepo.create({
      id: sid,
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

    const rid = asHumanInputRequestId('h-test-1');
    const created = repo.create({
      requestId: rid,
      sessionId: sid,
      runId: asRunId('r-1'),
      toolCallId: 'tc-1' as never,
      llmToolCallId: 'call-llm-1',
      questions: [
        {
          question: 'pick',
          header: 'h',
          options: [{ label: 'a', description: '' }],
          multiSelect: false,
        },
      ],
      messageLog: [{ role: 'assistant', content: 'think...' }] as never,
      createdAt: '2026-01-01T00:00:00.000Z' as never,
      timeoutAt: '2026-01-01T00:05:00.000Z' as never,
    });
    expect(created.ok).toBe(true);

    const got = repo.getById(rid);
    expect(got).not.toBeNull();
    expect(got?.sessionId).toBe(sid);
    expect(got?.llmToolCallId).toBe('call-llm-1');
    expect(got?.questions).toHaveLength(1);
    expect(got?.messageLog).toEqual([{ role: 'assistant', content: 'think...' }]);
  });

  it('list 按 sessionId 维度筛选，互不串', () => {
    const sidA = asSessionId('s_a_0000000000000000000000000000000');
    const sidB = asSessionId('s_b_0000000000000000000000000000000');
    sessionRepo.create({
      id: sidA,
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
      id: sidB,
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

    repo.create({
      requestId: asHumanInputRequestId('h-A'),
      sessionId: sidA,
      runId: asRunId('rA1'),
      toolCallId: 'tc' as never,
      llmToolCallId: 'lA',
      questions: [],
      messageLog: [],
      createdAt: '2026-01-01T00:00:00.000Z' as never,
    });
    repo.create({
      requestId: asHumanInputRequestId('h-B'),
      sessionId: sidB,
      runId: asRunId('rB1'),
      toolCallId: 'tc' as never,
      llmToolCallId: 'lB',
      questions: [],
      messageLog: [],
      createdAt: '2026-01-01T00:00:01.000Z' as never,
    });

    const all = repo.list();
    expect(all).toHaveLength(2);
    const aOnly = repo.list({ sessionId: sidA });
    expect(aOnly).toHaveLength(1);
    expect(aOnly[0]?.sessionId).toBe(sidA);
  });

  it('delete 按 requestId 真删，changes = 1', () => {
    const sid = asSessionId('s_del_000000000000000000000000000000');
    sessionRepo.create({
      id: sid,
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
    const rid = asHumanInputRequestId('h-del');
    repo.create({
      requestId: rid,
      sessionId: sid,
      runId: asRunId('r-del'),
      toolCallId: 'tc' as never,
      llmToolCallId: 'l',
      questions: [],
      messageLog: [],
      createdAt: '2026-01-01T00:00:00.000Z' as never,
    });
    const r = repo.delete(rid);
    expect(r.ok).toBe(true);
    expect(repo.getById(rid)).toBeNull();
  });

  it('sweepExpired 删 timeout_at 已过期的 row，其它保留', () => {
    const sid = asSessionId('s_sweep_00000000000000000000000000000');
    sessionRepo.create({
      id: sid,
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
    repo.create({
      requestId: asHumanInputRequestId('h-expired'),
      sessionId: sid,
      runId: asRunId('r1'),
      toolCallId: 'tc' as never,
      llmToolCallId: 'l1',
      questions: [],
      messageLog: [],
      createdAt: '2026-01-01T00:00:00.000Z' as never,
      timeoutAt: '2025-01-01T00:00:00.000Z' as never, // 已过期
    });
    repo.create({
      requestId: asHumanInputRequestId('h-fresh'),
      sessionId: sid,
      runId: asRunId('r2'),
      toolCallId: 'tc' as never,
      llmToolCallId: 'l2',
      questions: [],
      messageLog: [],
      createdAt: '2026-01-01T00:00:00.000Z' as never,
      timeoutAt: '2099-01-01T00:00:00.000Z' as never, // 未过期
    });

    const r = repo.sweepExpired(Date.parse('2026-01-01T00:00:00.000Z'));
    expect(r.ok).toBe(true);
    expect(repo.getById(asHumanInputRequestId('h-expired'))).toBeNull();
    expect(repo.getById(asHumanInputRequestId('h-fresh'))).not.toBeNull();
  });

  it('FK cascade：删 session 自动清该 session 的所有 pending', () => {
    const sid = asSessionId('s_casc_000000000000000000000000000000');
    sessionRepo.create({
      id: sid,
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
    repo.create({
      requestId: asHumanInputRequestId('h-c'),
      sessionId: sid,
      runId: asRunId('r1'),
      toolCallId: 'tc' as never,
      llmToolCallId: 'l',
      questions: [],
      messageLog: [],
      createdAt: '2026-01-01T00:00:00.000Z' as never,
    });
    expect(repo.list({ sessionId: sid })).toHaveLength(1);
    // SQL ON DELETE CASCADE 真实生效
    db.prepare('DELETE FROM session WHERE id = ?').run(sid);
    expect(repo.list({ sessionId: sid })).toHaveLength(0);
  });

  it('updateMessageLog / updateLlmToolCallId 都能 UPDATE 入下次的 getById', () => {
    const sid = asSessionId('s_up_0000000000000000000000000000000');
    sessionRepo.create({
      id: sid,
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
    const rid = asHumanInputRequestId('h-up');
    repo.create({
      requestId: rid,
      sessionId: sid,
      runId: asRunId('r1'),
      toolCallId: 'tc' as never,
      llmToolCallId: 'old',
      questions: [],
      messageLog: [],
      createdAt: '2026-01-01T00:00:00.000Z' as never,
    });
    const r1 = repo.updateLlmToolCallId(rid, 'new-call-llm-id');
    expect(r1.ok).toBe(true);
    expect(repo.getById(rid)?.llmToolCallId).toBe('new-call-llm-id');

    const r2 = repo.updateMessageLog(rid, [{ role: 'user', content: 'msg' }] as never);
    expect(r2.ok).toBe(true);
    expect(repo.getById(rid)?.messageLog).toEqual([{ role: 'user', content: 'msg' }]);
  });
});
