// SPEC §10.4 / §12.4 / §19 M5-07 — SessionLockRepository
//   多进程并发写 SQLite 时的会话级互斥。
//   字段（migration 001 init schema）：
//     session_id    TEXT PRIMARY KEY
//     owner_pid     INTEGER NOT NULL
//     acquired_at   TEXT NOT NULL
//     heartbeat_at  TEXT NOT NULL
//   行为契约：
//     1) acquire(sessionId, ownerPid)：若锁空闲 → 写入并 ok=true；若被他人持有 → ok=false
//        且返回当前持有者信息。**不让步、不重试**（业务层决定策略）。
//     2) heartbeat(sessionId, ownerPid)：更新 heartbeat_at；若 ownerPid 不匹配 → noop
//        + 返回 ok=false（不抛错，让调用方决定是否重抢）。
//     3) release(sessionId, ownerPid)：删锁；ownerPid 不匹配 → noop（防误删他人锁）。
//     4) sweepExpired(now, ttlMs)：删 heartbeat 早于 (now - ttlMs) 的所有锁；
//        返回被清理的数量（§10.4「启动时清理过期锁，判定为上次崩溃遗留」）。
//     5) forceSweepExpiredSession(sessionId, now, ttlMs)：单条按 sessionId
//        + TTL 强清扫（不校验 owner_pid）。给 RuntimePool.acquire 在「他人持有」
//        时接管过期锁用（解决重启后 30s 内复入老会话卡 E_POOL_LOCK_HELD 的回归）。
//     6) getHolder(sessionId)：查询当前持有者（若无锁 → null）。
//
// §3.2 DI：所有方法直接走 this.db（db.prepare().run/all/get），与 SessionRepository 同型。
// §0.1 硬规则 10：失败不抛；ownerPid 不匹配 / 锁不存在 → 返回 ok=false / null，由 caller 决策。

import type { IsoTimestamp, SessionId } from '@shanhai/contracts';
import { Repository } from './repository.ts';

export interface LockHolder {
  sessionId: SessionId;
  ownerPid: number;
  acquiredAt: IsoTimestamp;
  heartbeatAt: IsoTimestamp;
}

export interface LockRow {
  session_id: string;
  owner_pid: number;
  acquired_at: string;
  heartbeat_at: string;
}

function rowToHolder(row: LockRow): LockHolder {
  return {
    sessionId: row.session_id as SessionId,
    ownerPid: row.owner_pid,
    acquiredAt: row.acquired_at as IsoTimestamp,
    heartbeatAt: row.heartbeat_at as IsoTimestamp,
  };
}

export class SessionLockRepository extends Repository {
  /**
   * 尝试获取 sessionId 的会话锁。
   *   - 若锁空闲（无记录）→ INSERT 并返回 ok=true + holder
   *   - 若锁被当前进程持有 → 仍 ok=true（幂等）+ 返回当前 holder（便于 caller 续约）
   *   - 若锁被他人持有 → ok=false + 返回当前 holder（便于 caller 决策）
   */
  acquire(
    sessionId: SessionId,
    ownerPid: number,
    now?: IsoTimestamp,
  ): { ok: boolean; holder: LockHolder } {
    const ts = (now ?? new Date().toISOString()) as IsoTimestamp;
    const existing = this.getHolder(sessionId);
    if (existing) {
      if (existing.ownerPid === ownerPid) {
        return { ok: true, holder: existing };
      }
      return { ok: false, holder: existing };
    }
    this.run(
      `INSERT INTO session_lock (session_id, owner_pid, acquired_at, heartbeat_at)
       VALUES ($session_id, $owner_pid, $acquired_at, $heartbeat_at)`,
      {
        $session_id: sessionId,
        $owner_pid: ownerPid,
        $acquired_at: ts,
        $heartbeat_at: ts,
      },
    );
    const created = this.getHolder(sessionId);
    if (!created) {
      // §0.1 硬规则 10：理论上 INSERT 后应可读到；如未读到视为异常状态
      throw new Error(
        `SessionLockRepository.acquire: lock not found after insert (session=${sessionId})`,
      );
    }
    return { ok: true, holder: created };
  }

  /**
   * 续约（更新 heartbeat_at）。
   *   - 若锁被当前进程持有 → UPDATE heartbeat_at 并返回 ok=true
   *   - 若锁不存在 / 被他人持有 → noop + ok=false（不抛错）
   */
  heartbeat(sessionId: SessionId, ownerPid: number, now?: IsoTimestamp): boolean {
    const ts = (now ?? new Date().toISOString()) as IsoTimestamp;
    const info = this.run(
      `UPDATE session_lock
       SET heartbeat_at = $heartbeat_at
       WHERE session_id = $session_id AND owner_pid = $owner_pid`,
      {
        $heartbeat_at: ts,
        $session_id: sessionId,
        $owner_pid: ownerPid,
      },
    );
    return info.changes > 0;
  }

  /**
   * 释放锁。ownerPid 不匹配 → noop（防误删）。
   *   返回是否真的删了记录。
   */
  release(sessionId: SessionId, ownerPid: number): boolean {
    const info = this.run(
      `DELETE FROM session_lock
       WHERE session_id = $session_id AND owner_pid = $owner_pid`,
      {
        $session_id: sessionId,
        $owner_pid: ownerPid,
      },
    );
    return info.changes > 0;
  }

  /**
   * 清理过期锁（heartbeat_at 早于 now - ttlMs）。
   *   §10.4 / §12.4 启动时调用；返回被清理的 session_id 列表（便于 caller 触发 selfHealOnBoot）。
   *   ownerPid 仍可作 debug 信息；不参与过滤（任何进程的过期锁都清）。
   */
  sweepExpired(now: IsoTimestamp, ttlMs: number): SessionId[] {
    const cutoffMs = Date.parse(now) - ttlMs;
    if (!Number.isFinite(cutoffMs)) {
      // 无效时间戳 → 不清（防御性）
      return [];
    }
    const cutoff = new Date(cutoffMs).toISOString();
    const rows = this.all<{ session_id: string }>(
      `SELECT session_id FROM session_lock WHERE heartbeat_at < $cutoff`,
      { $cutoff: cutoff },
    );
    if (rows.length === 0) return [];
    // 批量删除：better-sqlite3 的 prepare().run 支持位置参数（?/$1/$2...）
    const placeholders = rows.map(() => '?').join(', ');
    const values = rows.map((r) => r.session_id);
    this.db
      .prepare(`DELETE FROM session_lock WHERE session_id IN (${placeholders})`)
      .run(...values);
    return rows.map((r) => r.session_id as SessionId);
  }

  /**
   * §B 续：单条强清扫锁（按 sessionId 判定 heartbeat_at 是否过期）。
   *   - heartbeat_at 早于 (now - ttlMs) → DELETE 返 true（视为上次崩溃遗留）
   *   - heartbeat_at 还在 TTL 内 或 锁不存在 → DELETE WHERE 加 heartbeat 谓词
   *     保护，返 false（不清）
   *
   *   与 sweepExpired 区别：本方法按 sessionId 单条判定 + 单条删除，
   *   不需要先 SELECT 再批量删，atomic 且不与其它 caller 抢锁竞争。
   *   RuntimePool.acquire 在「他人持有」时优先用本方法接管过期锁（避免
   *   重启后 30s TTL 内复入老会话卡 E_POOL_LOCK_HELD 的回归）。
   */
  forceSweepExpiredSession(sessionId: SessionId, now: IsoTimestamp, ttlMs: number): boolean {
    const cutoffMs = Date.parse(now) - ttlMs;
    if (!Number.isFinite(cutoffMs)) {
      // 无效时间戳 → 不清（防御性）
      return false;
    }
    const cutoff = new Date(cutoffMs).toISOString();
    const info = this.run(
      `DELETE FROM session_lock
       WHERE session_id = $session_id AND heartbeat_at < $cutoff`,
      {
        $session_id: sessionId,
        $cutoff: cutoff,
      },
    );
    return info.changes > 0;
  }

  /**
   * 清理「持有进程已不存在」的锁。
   *   - 与 sweepExpired 互补：TTL 只按 heartbeat 时间判断，进程刚崩溃 / 快速重启时
   *     heartbeat 还在 30s 内，过期清扫打不到，于是新进程 acquire 会撞 E_POOL_LOCK_HELD。
   *   - isAlive 由 caller 注入（kernel 用 process.kill(pid, 0) 判断），便于单测。
   *   - 返回被清理的 session_id 列表；§0.1 hard rule 10：不做存活判定失败兜底删除，
   *     只要 isAlive 返回 false 才删。
   */
  sweepDeadOwners(isAlive: (pid: number) => boolean): SessionId[] {
    const rows = this.all<LockRow>('SELECT * FROM session_lock');
    const dead = rows.filter((row) => !isAlive(row.owner_pid));
    if (dead.length === 0) return [];
    const placeholders = dead.map(() => '?').join(', ');
    this.db
      .prepare(`DELETE FROM session_lock WHERE session_id IN (${placeholders})`)
      .run(...dead.map((r) => r.session_id));
    return dead.map((r) => r.session_id as SessionId);
  }

  /**
   * 查询当前持有者。无锁 → null。
   */
  getHolder(sessionId: SessionId): LockHolder | null {
    const row = this.get<LockRow>(`SELECT * FROM session_lock WHERE session_id = $session_id`, {
      $session_id: sessionId,
    });
    return row ? rowToHolder(row) : null;
  }

  /**
   * 列出所有锁持有者（debug / 监控用）。
   *   不参与过滤；caller 自己决定用法。
   */
  listAll(): LockHolder[] {
    const rows = this.all<LockRow>(`SELECT * FROM session_lock ORDER BY acquired_at ASC`);
    return rows.map(rowToHolder);
  }
}
