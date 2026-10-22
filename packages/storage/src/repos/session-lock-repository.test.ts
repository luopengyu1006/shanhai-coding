// SPEC §10.4 / §12.4 / §19 M5-07 — SessionLockRepository 单测
//   覆盖（用 in-memory SQLite + 真实 schema）：
//     1) acquire 空闲锁 → ok=true + holder 完整
//     2) acquire 已存在他人持有的锁 → ok=false + 返回当前 holder
//     3) acquire 重复 acquire 同一进程 → 幂等 ok=true（便于 caller 续约）
//     4) heartbeat 当前持有者 → ok=true + heartbeat_at 更新
//     5) heartbeat 非持有者 → ok=false + heartbeat_at 不变
//     6) heartbeat 锁不存在 → ok=false
//     7) release 当前持有者 → 删锁 + 返回 true
//     8) release 错误 ownerPid → noop + 返回 false（防误删）
//     9) release 锁不存在 → false
//     10) sweepExpired：heartbeat 早于 (now-ttl) → 删 + 返回 sessionId 列表
//     11) sweepExpired：heartbeat 晚于 cutoff → 不删
//     12) sweepExpired：cutoff 无效时间戳 → 不清（防御性）
//     13) sweepExpired：无锁 → 返回 []
//     14) getHolder / listAll：基本 CRUD

import type { SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { closeDb, openDb } from './../db/connection.ts';
import { runMigrations } from './../db/migration-runner.ts';
import { SessionLockRepository } from './session-lock-repository.ts';

function setup() {
  const db = openDb({ readonly: false, filePath: ':memory:' });
  runMigrations(db);
  const repo = new SessionLockRepository(db);
  return { db, repo };
}

const SID_A = 'sess_a_00000000000000000000000000000' as SessionId;
const SID_B = 'sess_b_00000000000000000000000000000' as SessionId;

describe('SessionLockRepository — §19 M5-07 session_lock', () => {
  it('acquire 空闲锁 → ok=true + holder 含完整字段', () => {
    const { db, repo } = setup();
    try {
      const r = repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      expect(r.ok).toBe(true);
      expect(r.holder.sessionId).toBe(SID_A);
      expect(r.holder.ownerPid).toBe(1234);
      expect(r.holder.acquiredAt).toBe('2026-01-01T00:00:00.000Z');
      expect(r.holder.heartbeatAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      closeDb(db);
    }
  });

  it('acquire 已存在他人持有的锁 → ok=false + 返回当前 holder', () => {
    const { db, repo } = setup();
    try {
      const r1 = repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      expect(r1.ok).toBe(true);
      const r2 = repo.acquire(SID_A, 5678, '2026-01-01T00:00:01.000Z');
      expect(r2.ok).toBe(false);
      expect(r2.holder.ownerPid).toBe(1234);
      expect(r2.holder.acquiredAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      closeDb(db);
    }
  });

  it('acquire 同进程重复 → 幂等 ok=true（不重复 INSERT）', () => {
    const { db, repo } = setup();
    try {
      const r1 = repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      expect(r1.ok).toBe(true);
      const r2 = repo.acquire(SID_A, 1234, '2026-01-01T00:00:01.000Z');
      expect(r2.ok).toBe(true);
      // 记录仍是同一条（acquired_at 不被覆盖）
      const all = repo.listAll();
      expect(all.length).toBe(1);
      expect(all[0]?.acquiredAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      closeDb(db);
    }
  });

  it('heartbeat 当前持有者 → ok=true + heartbeat_at 更新', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      const ok = repo.heartbeat(SID_A, 1234, '2026-01-01T00:00:30.000Z');
      expect(ok).toBe(true);
      const h = repo.getHolder(SID_A);
      expect(h?.heartbeatAt).toBe('2026-01-01T00:00:30.000Z');
      // acquired_at 不变
      expect(h?.acquiredAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      closeDb(db);
    }
  });

  it('heartbeat 非持有者 → ok=false + heartbeat_at 不变', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      const ok = repo.heartbeat(SID_A, 5678, '2026-01-01T00:00:30.000Z');
      expect(ok).toBe(false);
      const h = repo.getHolder(SID_A);
      expect(h?.heartbeatAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      closeDb(db);
    }
  });

  it('heartbeat 锁不存在 → ok=false（不抛错）', () => {
    const { db, repo } = setup();
    try {
      const ok = repo.heartbeat(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      expect(ok).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it('release 当前持有者 → 删锁 + 返回 true', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      expect(repo.getHolder(SID_A)).not.toBeNull();
      const ok = repo.release(SID_A, 1234);
      expect(ok).toBe(true);
      expect(repo.getHolder(SID_A)).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it('release 错误 ownerPid → noop + 返回 false（防误删他人锁）', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      const ok = repo.release(SID_A, 5678);
      expect(ok).toBe(false);
      // 锁仍在
      const h = repo.getHolder(SID_A);
      expect(h?.ownerPid).toBe(1234);
    } finally {
      closeDb(db);
    }
  });

  it('release 锁不存在 → false', () => {
    const { db, repo } = setup();
    try {
      const ok = repo.release(SID_A, 1234);
      expect(ok).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it('sweepExpired：heartbeat 早于 cutoff → 删 + 返回 sessionId', () => {
    const { db, repo } = setup();
    try {
      // owner 1234 持有 SID_A，heartbeat 在 T=0
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      // owner 5678 持有 SID_B，heartbeat 在 T=10s
      repo.acquire(SID_B, 5678, '2026-01-01T00:00:10.000Z');
      // now=T=30s, ttl=15s → cutoff=T=15s
      // SID_A (heartbeat=0) < 15 → 删
      // SID_B (heartbeat=10) < 15 → 删
      const cleared = repo.sweepExpired('2026-01-01T00:00:30.000Z', 15000);
      expect(cleared.sort()).toEqual([SID_A, SID_B].sort());
      expect(repo.listAll()).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('sweepExpired：heartbeat 晚于 cutoff → 不删', () => {
    const { db, repo } = setup();
    try {
      // heartbeat=T=20s
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:20.000Z');
      // now=T=30s, ttl=15s → cutoff=T=15s
      // heartbeat 20 > 15 → 不删
      const cleared = repo.sweepExpired('2026-01-01T00:00:30.000Z', 15000);
      expect(cleared).toEqual([]);
      expect(repo.listAll().length).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it('sweepExpired：cutoff 无效时间戳 → 不清（防御性）', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:00.000Z');
      const cleared = repo.sweepExpired('not-a-date', 15000);
      expect(cleared).toEqual([]);
      expect(repo.listAll().length).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it('sweepExpired：无锁 → 返回 []', () => {
    const { db, repo } = setup();
    try {
      const cleared = repo.sweepExpired('2026-01-01T00:00:30.000Z', 15000);
      expect(cleared).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('sweepExpired 边界值：heartbeat === cutoff → 删（< 严格小于）', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:15.000Z');
      // heartbeat === cutoff → < 不成立 → 不删
      const cleared = repo.sweepExpired('2026-01-01T00:00:30.000Z', 15000);
      expect(cleared).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('getHolder 锁不存在 → null', () => {
    const { db, repo } = setup();
    try {
      expect(repo.getHolder(SID_A)).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  // P2 修复：快速重启后旧进程残留锁（heartbeat 仍在 TTL 内）→ 按「进程是否存活」清理
  it('sweepDeadOwners：只清已退出进程持有的锁，保留存活进程的锁', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1111, '2026-01-01T00:00:00.000Z');
      repo.acquire(SID_B, 2222, '2026-01-01T00:00:00.000Z');
      const cleared = repo.sweepDeadOwners((pid) => pid === 1111);
      expect(cleared).toEqual([SID_B]);
      expect(repo.getHolder(SID_A)?.ownerPid).toBe(1111);
      expect(repo.getHolder(SID_B)).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it('sweepDeadOwners：全部存活 → 返回 []，不动锁', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_A, 1111, '2026-01-01T00:00:00.000Z');
      expect(repo.sweepDeadOwners(() => true)).toEqual([]);
      expect(repo.listAll()).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  it('sweepDeadOwners：无锁 → 返回 []', () => {
    const { db, repo } = setup();
    try {
      expect(repo.sweepDeadOwners(() => false)).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it('listAll 多锁 → 按 acquired_at ASC 排序', () => {
    const { db, repo } = setup();
    try {
      repo.acquire(SID_B, 5678, '2026-01-01T00:00:20.000Z');
      repo.acquire(SID_A, 1234, '2026-01-01T00:00:10.000Z');
      const all = repo.listAll();
      expect(all.length).toBe(2);
      expect(all[0]?.sessionId).toBe(SID_A); // 早
      expect(all[1]?.sessionId).toBe(SID_B);
    } finally {
      closeDb(db);
    }
  });

  it('acquire 未传 now → 内部用 Date.now()（不抛错 + holder.heartbeatAt 非空）', () => {
    const { db, repo } = setup();
    try {
      const r = repo.acquire(SID_A, 1234);
      expect(r.ok).toBe(true);
      expect(typeof r.holder.heartbeatAt).toBe('string');
      expect(r.holder.heartbeatAt.length).toBeGreaterThan(0);
    } finally {
      closeDb(db);
    }
  });
});
