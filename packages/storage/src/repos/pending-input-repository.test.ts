// P2 — PendingInputRepository 单测（in-memory SQLite + 真实 schema）
//   覆盖：插入 / 单条删除 / 会话清空 / 全量清空 / FIFO 顺序 / 按会话分组 / 幂等 upsert。

import type { IsoTimestamp, SessionId } from '@shanhai/contracts';
import { asProjectKeyId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from './../db/connection.ts';
import { runMigrations } from './../db/migration-runner.ts';
import { PendingInputRepository } from './pending-input-repository.ts';
import { SessionRepository } from './session-repository.ts';

const SID_A = 'sess_a_00000000000000000000000000000' as SessionId;
const SID_B = 'sess_b_00000000000000000000000000000' as SessionId;

const BUDGET = {
  maxTokensPerRun: null,
  maxCostUsdPerRun: null,
  maxTokensPerSession: null,
  maxCostUsdPerSession: null,
  maxToolCallsPerRun: null,
  maxWallClockMsPerRun: null,
  onExceed: 'warn' as const,
};

function setup() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  // pending_input.session_id 有 FK → 先建 session 行
  const sessions = new SessionRepository(db);
  for (const id of [SID_A, SID_B]) {
    sessions.create({
      id,
      workspaceRoot: '/tmp',
      projectKey: asProjectKeyId('proj'),
      profileId: 'dev',
      budget: BUDGET,
      title: 'dev-dev',
    });
  }
  return { db, repo: new PendingInputRepository(db) };
}

function item(id: string, sessionId: SessionId, text: string, at: string) {
  return { id, sessionId, text, createdAt: at as IsoTimestamp };
}

describe('PendingInputRepository — P2 排队消息持久化', () => {
  it('insert → listBySession 按 created_at + rowid 保序', () => {
    const { db, repo } = setup();
    try {
      repo.insert(item('p1', SID_A, '第一条', '2026-10-23T00:00:00.000Z'));
      repo.insert(item('p2', SID_A, '第二条', '2026-10-23T00:00:01.000Z'));
      expect(repo.listBySession(SID_A).map((x) => x.text)).toEqual(['第一条', '第二条']);
      expect(repo.count()).toBe(2);
      expect(repo.has(SID_A)).toBe(true);
      expect(repo.has(SID_B)).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it('同 id 重复 insert 幂等（覆盖 text，不产生重复行）', () => {
    const { db, repo } = setup();
    try {
      repo.insert(item('p1', SID_A, 'v1', '2026-10-23T00:00:00.000Z'));
      repo.insert(item('p1', SID_A, 'v2', '2026-10-23T00:00:00.000Z'));
      expect(repo.count()).toBe(1);
      expect(repo.listBySession(SID_A)[0]?.text).toBe('v2');
    } finally {
      closeDb(db);
    }
  });

  it('remove / removeBySession / removeAll 返回真实删除条数', () => {
    const { db, repo } = setup();
    try {
      repo.insert(item('p1', SID_A, 'a', '2026-10-23T00:00:00.000Z'));
      repo.insert(item('p2', SID_A, 'b', '2026-10-23T00:00:01.000Z'));
      repo.insert(item('p3', SID_B, 'c', '2026-10-23T00:00:02.000Z'));

      expect(repo.remove('p1')).toBe(true);
      expect(repo.remove('not-exist')).toBe(false);
      expect(repo.removeBySession(SID_A)).toBe(1);
      expect(repo.listBySession(SID_A)).toEqual([]);
      expect(repo.removeAll()).toBe(1);
      expect(repo.count()).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it('listAll 按会话分组（组内 FIFO），供启动恢复', () => {
    const { db, repo } = setup();
    try {
      repo.insert(item('p1', SID_B, 'b1', '2026-10-23T00:00:02.000Z'));
      repo.insert(item('p2', SID_A, 'a1', '2026-10-23T00:00:00.000Z'));
      repo.insert(item('p3', SID_A, 'a2', '2026-10-23T00:00:01.000Z'));

      const all = repo.listAll();
      expect(all.map((x) => x.sessionId)).toEqual([SID_A, SID_B]);
      const a = all.find((x) => x.sessionId === SID_A);
      expect(a?.items.map((x) => x.text)).toEqual(['a1', 'a2']);
    } finally {
      closeDb(db);
    }
  });

  it('删除会话时 CASCADE 清掉其排队消息', () => {
    const { db, repo } = setup();
    try {
      repo.insert(item('p1', SID_A, 'a', '2026-10-23T00:00:00.000Z'));
      repo.insert(item('p2', SID_B, 'b', '2026-10-23T00:00:01.000Z'));
      db.prepare('DELETE FROM session WHERE id = ?').run(SID_A);
      expect(repo.listBySession(SID_A)).toEqual([]);
      expect(repo.listBySession(SID_B)).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });
});
