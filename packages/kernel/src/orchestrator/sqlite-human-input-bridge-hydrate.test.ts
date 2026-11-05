import { asProjectKeyId, type Budget, type SessionId } from '@shanhai/contracts';
import {
  HumanInputPendingRepository,
  openDb,
  runMigrations,
  SessionRepository,
} from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { SQLiteHumanInputBridge } from './sqlite-human-input-bridge.ts';

const BUDGET: Budget = {
  maxTokensPerRun: null,
  maxCostUsdPerRun: null,
  maxTokensPerSession: null,
  maxCostUsdPerSession: null,
  maxToolCallsPerRun: null,
  maxWallClockMsPerRun: null,
  onExceed: 'abort',
};

describe('SQLiteHumanInputBridge.hydratePending', () => {
  it('进程重启后 submit 仍能命中（跨重启回答 ask_user）', () => {
    const db = openDb({ filePath: ':memory:', readonly: false });
    runMigrations(db);
    const sessionRepo = new SessionRepository(db);
    sessionRepo.create({
      id: 's-1' as SessionId,
      workspaceRoot: 'D:/tmp',
      projectKey: asProjectKeyId('p-1'),
      profileId: 'default',
      budget: BUDGET,
    });
    const repo = new HumanInputPendingRepository(db);
    const first = new SQLiteHumanInputBridge({ repo, defaultTimeoutMs: 60_000 });
    const { requestId } = first.request({
      sessionId: 's-1' as SessionId,
      runId: 'r-1' as never,
      toolCallId: 't-1' as never,
      questions: [
        {
          header: '包管理器',
          question: '选哪个？',
          multiSelect: false,
          options: [{ label: 'pnpm', description: '快' }],
        },
      ],
    });
    first.updateMessageLogForRequest(requestId, []);

    // 模拟进程重启：新 bridge 的 inflight 为空
    const second = new SQLiteHumanInputBridge({ repo, defaultTimeoutMs: 60_000 });
    expect(second.submit({ requestId, answers: { '0': 'pnpm' } })).toBe(false);
    const hydrated = second.hydratePending();
    expect(hydrated.hydrated).toBe(1);
    expect(second.submit({ requestId, answers: { '0': 'pnpm' } })).toBe(true);
  });
});
