import { asProjectKeyId, type Budget, type SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { openDb } from '../db/connection.ts';
import { runMigrations } from '../db/migration-runner.ts';
import { RemoteRepository } from './remote-repository.ts';
import { SessionRepository } from './session-repository.ts';

const BUDGET: Budget = {
  maxTokensPerRun: null,
  maxCostUsdPerRun: null,
  maxTokensPerSession: null,
  maxCostUsdPerSession: null,
  maxToolCallsPerRun: null,
  maxWallClockMsPerRun: null,
  onExceed: 'abort',
};

function setup() {
  const db = openDb({ filePath: ':memory:', readonly: false });
  runMigrations(db);
  const sessions = new SessionRepository(db);
  sessions.create({
    id: 's-1' as SessionId,
    workspaceRoot: 'D:/codeL',
    projectKey: asProjectKeyId('p-1'),
    profileId: 'default',
    budget: BUDGET,
  });
  return { db, repo: new RemoteRepository(db) };
}

describe('RemoteRepository', () => {
  it('migration 018 + 会话绑定 / 话题指针', () => {
    const { repo } = setup();
    repo.upsertSession({
      sessionId: 's-1',
      platform: 'feishu',
      chatId: 'c-1',
      threadKey: 't-1',
      workspaceRoot: 'D:/codeL',
      title: '飞书 · 修登录页',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(repo.getSession('s-1')?.title).toContain('飞书');
    expect(repo.listSessions('feishu', 'c-1')).toHaveLength(1);

    repo.setThread({
      platform: 'feishu',
      chatId: 'c-1',
      threadKey: 't-1',
      sessionId: 's-1',
      workspaceRoot: 'D:/codeL',
      updatedAt: '2026-01-01T00:00:01.000Z',
    });
    expect(repo.getThread('feishu', 'c-1', 't-1')?.sessionId).toBe('s-1');
    expect(repo.listThreads('feishu')).toHaveLength(1);
  });

  it('待办映射状态流转 + 事件幂等', () => {
    const { repo } = setup();
    repo.upsertPending({
      requestId: 'h-1',
      kind: 'ask_user',
      platform: 'feishu',
      chatId: 'c-1',
      threadKey: 't-1',
      messageId: 'om_1',
      state: 'open',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(repo.listPending({ platform: 'feishu', state: 'open' })).toHaveLength(1);
    expect(
      repo.markPending({
        requestId: 'h-1',
        state: 'resolved',
        resolution: 'answered',
        updatedAt: '2026-01-01T00:00:02.000Z',
      }),
    ).toBe(true);
    expect(repo.getPending('h-1')?.resolution).toBe('answered');

    expect(repo.markSeen('evt-1', 'feishu', '2026-01-01T00:00:00.000Z')).toBe(true);
    expect(repo.markSeen('evt-1', 'feishu', '2026-01-01T00:00:00.000Z')).toBe(false);
  });
});
