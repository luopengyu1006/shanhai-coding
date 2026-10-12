// SPEC §19 M5-08 / ADR-0042 — RuntimePool
//
//   抽象层，将「多个 session × 1+ 个 Runtime 实例」的拓扑从 desktop / CLI 装配层
//   抽到 kernel。M5-08 Step 1 落地为 `SingleInstancePool`：所有 session 共享同一份
//   RuntimeHandle（含 orchestrator / SQLite / vector / cost），通过 session_lock
//   心跳 + 上限熔断保证并发安全；Step 2（v1.49+）将扩展为 `MultiInstancePool`
//   （fork / utilityProcess 真进程化，参考 ADR-0042 §决策 4）。
//
//   设计要点：
//     1) acquire/release 语义直接覆盖 SPEC §10.4：「会话级互斥」
//        - acquire(sessionId) → 申请 session_lock；已存在他人持有 → 抛
//          RuntimePoolLockHeldError，caller 决定排队 / 等待
//        - release(sessionId) → 释放 lock + 清心跳
//        - 同进程重复 acquire 同一 sessionId → 幂等（同一 holder）
//     2) 心跳：每个 attach 的 session 一个独立 setInterval（HEARTBEAT_MS =
//        心跳超时一半）。heartbeat 失败（owner 不匹配 / 锁已被 sweep）→
//        推进 `orphans` Set 让 caller 决策。
//     3) 切 tab 不重排：subscribe(sessionId, fn) 仅在 subscribe 那一侧的
//        set 增删 fn；不发起任何 await，不阻塞事件循环。
//     4) shutdown()：clearInterval 所有心跳 → release 所有仍持有的 session。
//        失败不抛（§0.1 hard rule 10）。
//     5) 池上限（opts.poolMax，缺省 1）：当前 active session 数 ≤ poolMax，
//        否则 acquire 抛 RuntimePoolCapacityExceededError；CLI 单 session 路径
//        永远不受限（opts.poolMax 传更大值或保持缺省）。
//
//   §3.2 分层：本模块只依赖 @shanhai/storage + @shanhai/contracts，不依赖
//   electron / desktop；desktop 装配层在 M5-08 Step 1 接入 utilityProcess 时
//   只复用同一接口，行为不变。

import type { AgentEvent, SessionId } from '@shanhai/contracts';
import type { SessionLockRepository } from '@shanhai/storage';

const HEARTBEAT_INTERVAL_MS = 15_000; // 30s 心跳超时的一半，避免边界抖动

export interface RuntimePoolOptions {
  sessionLockRepo: SessionLockRepository;
  /** 进程内 PID（默认 process.pid）。test 可注入。 */
  ownerPid?: number;
  /** 池容量上限（≥1）。缺省 1 = 单 session（与 v1.47 兼容）。 */
  poolMax?: number;
  /** 心跳定时器 hook（test 可注入以走 vi fake timers）。缺省 setInterval + clearInterval。 */
  setHeartbeatTimer?: (cb: () => void) => () => void;
  /** 时间源（test 可注入）。缺省 () => new Date().toISOString()。 */
  now?: () => string;
}

export interface PoolSessionHandle {
  sessionId: SessionId;
  /** 当前持有者元数据（acquiredAt / heartbeatAt / ownerPid）。 */
  acquiredAt: string;
  ownerPid: number;
}

export interface PoolStatus {
  poolMax: number;
  active: number;
  orphans: SessionId[];
  attached: SessionId[];
}

interface ActiveSession {
  handle: PoolSessionHandle;
  stopHeartbeat: () => void;
}

export class RuntimePoolLockHeldError extends Error {
  readonly code = 'E_POOL_LOCK_HELD';
  constructor(public readonly heldBy: { ownerPid: number; heartbeatAt: string }) {
    super(`runtime_pool: session lock held by pid=${heldBy.ownerPid}`);
    this.name = 'RuntimePoolLockHeldError';
  }
}

export class RuntimePoolCapacityExceededError extends Error {
  readonly code = 'E_POOL_CAPACITY';
  constructor(public readonly poolMax: number) {
    super(`runtime_pool: capacity exceeded (max=${poolMax})`);
    this.name = 'RuntimePoolCapacityExceededError';
  }
}

export class RuntimePool {
  protected readonly sessionLockRepo: SessionLockRepository;
  protected readonly ownerPid: number;
  protected readonly poolMax: number;
  protected readonly setHeartbeatTimer: (cb: () => void) => () => void;
  protected readonly now: () => string;
  /** sessionId → 当前 attach 状态 */
  protected readonly active = new Map<SessionId, ActiveSession>();
  /** 心跳失败但尚未 release 的 sessionId；caller 可据此重连或撤销 */
  protected readonly orphans = new Set<SessionId>();
  private shutdownPromise: Promise<void> | null = null;

  constructor(opts: RuntimePoolOptions) {
    if (!opts?.sessionLockRepo) {
      // §0.4 显式失败：缺锁仓促发报价不构造
      throw new Error('RuntimePool: sessionLockRepo required');
    }
    if (opts.poolMax !== undefined && (!Number.isFinite(opts.poolMax) || opts.poolMax < 1)) {
      throw new Error(`RuntimePool: poolMax must be a positive integer (got ${opts.poolMax})`);
    }
    this.sessionLockRepo = opts.sessionLockRepo;
    this.ownerPid = opts.ownerPid ?? process.pid;
    this.poolMax = opts.poolMax ?? 1;
    this.setHeartbeatTimer =
      opts.setHeartbeatTimer ??
      ((cb) => {
        const id = setInterval(cb, HEARTBEAT_INTERVAL_MS);
        return () => clearInterval(id);
      });
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  /**
   * 申请 attach 一个 sessionId：
   *   1) 锁空闲 → INSERT + 启动心跳 + 返回 handle
   *   2) 同进程已持有 → 幂等返回当前 holder（便于 caller 续约）
   *   3) 他人持有 → 抛 RuntimePoolLockHeldError
   *   4) 池容量达上限 → 抛 RuntimePoolCapacityExceededError
   */
  acquire(sessionId: SessionId): PoolSessionHandle {
    if (this.shutdownPromise) {
      throw new Error('RuntimePool: cannot acquire after shutdown');
    }
    const existing = this.active.get(sessionId);
    if (existing) return existing.handle;
    if (this.active.size >= this.poolMax) {
      throw new RuntimePoolCapacityExceededError(this.poolMax);
    }
    const r = this.sessionLockRepo.acquire(sessionId, this.ownerPid, this.now());
    if (!r.ok) {
      // 他人持有；caller 决定排队 / 提示用户
      throw new RuntimePoolLockHeldError({
        ownerPid: r.holder.ownerPid,
        heartbeatAt: r.holder.heartbeatAt,
      });
    }
    const stopHeartbeat = this.setHeartbeatTimer(() => {
      this.tickHeartbeat(sessionId);
    });
    const handle: PoolSessionHandle = {
      sessionId,
      acquiredAt: r.holder.acquiredAt,
      ownerPid: r.holder.ownerPid,
    };
    this.active.set(sessionId, { handle, stopHeartbeat });
    this.orphans.delete(sessionId);
    return handle;
  }

  /**
   * 释放 attach：
   *   - 调 sessionLockRepo.release（owner 不匹配 → noop）
   *   - 清该 session 的心跳定时器
   *   - 从 active Map 删除
   *   - 失败不抛（§0.1 hard rule 10）：吞错并视作完成释放
   */
  release(sessionId: SessionId): boolean {
    const cur = this.active.get(sessionId);
    if (!cur) return false;
    this.active.delete(sessionId);
    try {
      cur.stopHeartbeat();
    } catch {
      // ignore：定时器清理失败不阻塞 release
    }
    try {
      return this.sessionLockRepo.release(sessionId, this.ownerPid);
    } catch {
      return false;
    }
  }

  /**
   * 订阅 session 事件。返回 unsubscribe 函数。
   *
   *   §4.3 / §19 M5-08：subscribe 仅在订阅侧的 set 增删 fn，不发起 await、不阻塞。
   *   切 tab = 切订阅目标，事件流不重排。
   *
   *   注：M5-08 Step 1 的 `subscribe(sessionId, fn)` 由 `Orchestrator.subscribe`
   *   提供，本类只暴露薄壳，便于 Step 2 真进程化时不破坏调用点。Step 1 默认
   *   走单一 in-memory orchestrator（§M5-08 §决策 1）。
   */
  subscribe(
    sessionId: SessionId,
    // M5-08 Step 2：用 multi-instance pool 时此处接到具体子 runtime 的
    //   orchestrator.subscribe；Step 1 留空，调用方直接调 runtime.orchestrator.subscribe
    _fn: (e: AgentEvent) => void,
  ): () => void {
    void _fn;
    void sessionId;
    return () => undefined;
  }

  /**
   * 心跳 tick：每秒（test 注入）/15s（生产）触发。
   *   - heartbeat_ok → nothing
   *   - heartbeat 失败（owner 不匹配 / 锁已被 sweep）→ 推进 orphans，
   *     不主动 release；caller 看到 orphans 后可决定撤销 / 重连。
   */
  protected tickHeartbeat(sessionId: SessionId): void {
    const cur = this.active.get(sessionId);
    if (!cur) return; // 已 release，无需 heartbeat
    let ok = false;
    try {
      ok = this.sessionLockRepo.heartbeat(sessionId, this.ownerPid, this.now());
    } catch {
      ok = false;
    }
    if (!ok) {
      this.orphans.add(sessionId);
    } else {
      this.orphans.delete(sessionId);
    }
  }

  /**
   * 当前池快照（用于 IPC `shanhai.pool.status` 与测试断言）。
   */
  status(): PoolStatus {
    return {
      poolMax: this.poolMax,
      active: this.active.size,
      attached: [...this.active.keys()],
      orphans: [...this.orphans],
    };
  }

  /**
   * 关闭池：清所有心跳 + release 仍持有的 session + 清 Map。
   *   幂等；失败不抛。
   */
  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.doShutdown();
    return this.shutdownPromise;
  }

  private async doShutdown(): Promise<void> {
    const sids = [...this.active.keys()];
    for (const sid of sids) {
      this.release(sid);
    }
    this.orphans.clear();
  }
}
