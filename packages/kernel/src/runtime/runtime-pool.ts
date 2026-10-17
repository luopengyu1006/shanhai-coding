// SPEC §19 M5-08 / ADR-0042 + §34.4.2 Phase 4 P0 / ADR-0067 — RuntimePool
//
//   抽象层，将「多个 session × 1+ 个 Runtime 实例」的拓扑从 desktop / CLI 装配层
//   抽到 kernel。M5-08 Step 1 落地为 `SingleInstancePool`：所有 session 共享同一份
//   RuntimeHandle（含 orchestrator / SQLite / vector / cost），通过 session_lock
//   心跳 + 上限熔断保证并发安全；§34.4.2 Phase 4 P0 / L5.4a（v1.75）落地
//   `MultiInstancePool` 接口骨架 + `RuntimePool.subscribe` 真接 orchestrator——
//   给 L5.4b 真 utilityProcess 进程化铺路（Step 2 fork 走 subPool 接口）。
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
//     3) 切 tab 不重排：subscribe(sessionId, fn) 真接 opts.subscribe
//        回调（v1.75 真接 orchestrator.subscribe；caller 不再直连
//        orchestrator）；仅在订阅侧的 set 增删 fn；不发起任何 await，
//        不阻塞事件循环。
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
  /**
   * §B 续：session lock TTL（ms）。当 acquire 看到「他人持有」时，若对方
   *   heartbeat_at 早于 (now - lockTtlMs) 视为上次进程崩溃遗留，**接管**
   *   锁；否则照常抛 E_POOL_LOCK_HELD。
   *   缺省 30000（与 §12.4 / SESSION_LOCK_TTL_MS 一致）。
   *   修复：重启后 30s 内回到老会话不再卡 E_POOL_LOCK_HELD。
   */
  lockTtlMs?: number;
  /** 心跳定时器 hook（test 可注入以走 vi fake timers）。缺省 setInterval + clearInterval。 */
  setHeartbeatTimer?: (cb: () => void) => () => void;
  /** 时间源（test 可注入）。缺省 () => new Date().toISOString()。 */
  now?: () => string;
  /**
   * §34.4.2 Phase 4 P0 / ADR-0067 / L5.4a（v1.75）：session 事件订阅 hook。
   *   实际由 `bootstrap-runtime.ts` 注入为 `orchestrator.subscribe.bind(orchestrator)`；
   *   caller（CLI / desktop / IPC router）不再直连 `runtime.orchestrator.subscribe`，
   *   改走 `pool.subscribe(sessionId, fn)`，给 L5.4b utilityProcess 真进程化铺路
   *   （Step 2 时 MultiInstancePool 会按 subPool 选 subscribe 转发）。
   *
   *   §0.1 hard rule 10：不注入 → subscribe 返 noop，caller 不会抛。
   */
  // docs/PLAN-multi-session-parallel P8：回调可选收 seq 第二参数（EventStore.seq）。
  //   旧 `(e: AgentEvent) => void` 形式仍兼容（TS 可选参数）。
  subscribe?: (sessionId: SessionId, fn: (e: AgentEvent, seq?: number) => void) => () => void;
  /**
   * §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：session 释放 hook。
   *   实际由 `bootstrap-runtime.ts` 注入为
   *   `(sid) => { try { clearReadTracker(sid) } catch {} }` —— §34.4.2 L5.1
   *   writeFileReadTracker LRU 在 session 关闭时显式清，避免 1024+ session 后
   *   LRU 反复 evict 抖动（详见 ADR-0065 §6 限制）。
   *
   *   §0.1 hard rule 10：不注入 / 抛错 → 都不阻塞 release。
   *   §3.2 分层：duck-type 避免 kernel 强依赖 tools-builtin 包（kernel 是 headless
   *   runtime；tools-builtin 是 builtin 工具集）。
   */
  onSessionReleased?: (sessionId: SessionId) => void;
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
  /** §B 续：见 RuntimePoolOptions.lockTtlMs */
  protected readonly lockTtlMs: number;
  protected readonly setHeartbeatTimer: (cb: () => void) => () => void;
  protected readonly now: () => string;
  /** §34.4.2 Phase 4 P0 / L5.4a（v1.75）：caller 注入的 subscribe hook。 */
  protected readonly subscribeHook: (
    sessionId: SessionId,
    fn: (e: AgentEvent) => void,
  ) => () => void;
  /** §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：session 释放 hook。 */
  protected readonly onSessionReleasedHook: (sessionId: SessionId) => void;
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
    // §B 续：lockTtlMs 必须正整数（test 可注入 0=禁用过期接管；其它 0/负数 → 抛错）。
    this.lockTtlMs = (() => {
      const v = opts.lockTtlMs ?? 30_000;
      if (!Number.isFinite(v) || v < 0) {
        throw new Error(`RuntimePool: lockTtlMs must be a non-negative integer (got ${v})`);
      }
      return v;
    })();
    this.setHeartbeatTimer =
      opts.setHeartbeatTimer ??
      ((cb) => {
        const id = setInterval(cb, HEARTBEAT_INTERVAL_MS);
        return () => clearInterval(id);
      });
    this.now = opts.now ?? (() => new Date().toISOString());
    this.subscribeHook =
      opts.subscribe ??
      (() => {
        // §0.1 hard rule 10：不注入时返 noop，不阻塞 caller
        return () => undefined;
      });
    this.onSessionReleasedHook =
      opts.onSessionReleased ??
      (() => {
        // §0.1 hard rule 10：不注入时 noop，不阻塞 release
      });
  }

  /**
   * 申请 attach 一个 sessionId：
   *   1) 锁空闲 → INSERT + 启动心跳 + 返回 handle
   *   2) 同进程已持有 → 幂等返回当前 holder（便于 caller 续约）
   *   3) 他人持有 + heartbeat 已过期（> lockTtlMs）→ 视为上次进程崩溃遗留，
   *      forceSweepExpiredSession 强清后重试 acquire（接管锁）
   *   4) 他人持有 + heartbeat 还在 TTL 内 → 抛 RuntimePoolLockHeldError
   *   5) 池容量达上限 → 抛 RuntimePoolCapacityExceededError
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
    // §B 续：单条强清扫 + 重试 acquire 的循环（最多 1 次）— 解决重启后
    //   30s TTL 内复入老会话卡 E_POOL_LOCK_HELD 的回归。TTL=0 → 禁用接管
    //   （行为与 v1.83 完全一致，永远抛 E_POOL_LOCK_HELD）。
    let r = this.sessionLockRepo.acquire(sessionId, this.ownerPid, this.now());
    if (!r.ok && this.lockTtlMs > 0) {
      const swept = this.sessionLockRepo.forceSweepExpiredSession(
        sessionId,
        this.now(),
        this.lockTtlMs,
      );
      if (swept) {
        r = this.sessionLockRepo.acquire(sessionId, this.ownerPid, this.now());
      }
    }
    if (!r.ok) {
      // 他人持有 + heartbeat 还在 TTL 内（或 TTL=0 禁用接管）→ caller 决定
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
    // §34.4.2 Phase 4 P0 / L5.4 装配 / ADR-0069（v1.77）：调 onSessionReleased 钩子
    //   在 session_lock 释放前（先清 tracker → 再释放锁，避免新 session 接管时
    //   误用旧 tracker 条目）。失败不抛（§0.1 hard rule 10）。
    try {
      this.onSessionReleasedHook(sessionId);
    } catch {
      // ignore：tracker 清理失败不阻塞 release
    }
    try {
      return this.sessionLockRepo.release(sessionId, this.ownerPid);
    } catch {
      return false;
    }
  }

  /**
   * §34.4.2 Phase 4 P0 / L5.4a（v1.75）/ ADR-0067 — 订阅 session 事件。
   *
   *   v1.74 之前留空（M5-08 Step 1 占位），caller 走 `runtime.orchestrator.subscribe`。
   *   v1.75 真接 opts.subscribe hook（实际由 `bootstrap-runtime.ts` 注入为
   *   `orchestrator.subscribe.bind(orchestrator)`）；caller 改走 `pool.subscribe`。
   *
   *   L5.4b utilityProcess 真进程化（MultiInstancePool）时此处会被 override
   *   为「按 pickSubPoolForSession 选 subPool → subPool.subscribe」转发。
   *
   *   §4.3 / §19 M5-08：subscribe 仅在订阅侧的 set 增删 fn，不发起 await、不阻塞。
   *   切 tab = 切订阅目标，事件流不重排。
   */
  // docs/PLAN-multi-session-parallel P8：回调可选收 seq 第二参数（EventStore.seq）。
  subscribe(sessionId: SessionId, fn: (e: AgentEvent, seq?: number) => void): () => void {
    return this.subscribeHook(sessionId, fn);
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

// ─── §34.4.2 Phase 4 P0 / L5.4a（v1.75）/ ADR-0067 — MultiInstancePool 骨架 ───
//
//   M5-08 Step 2 utilityProcess 真进程化的「接口骨架」：extends RuntimePool，
//   持有 N 个 subPool（v1.75 仍单 subPool = 同一进程；v1.75b 走真 fork）。
//
//   关键抽象：
//     1) pickSubPoolForSession(sessionId)：sessionId 哈希到 subPool 索引
//        —— 同一 sessionId 永远走同一 subPool（hash consistency），切换
//        session 时不发生跨 subPool 事件乱序。
//     2) subscribe：override RuntimePool.subscribe，先 pick 再走对应
//        subPool.subscribe —— Step 2 真进程化时每个 subPool 接各自的
//        orchestrator（IPC 跨进程）。
//     3) acquire/release/status/shutdown：转发到对应 subPool（Step 1
//        仅一个 subPool 时行为与 SingleInstance 一致）。
//
//   §0.1 hard rule 9：v1.75 只立接口骨架 + 调度策略 + 单测；真 fork
//   留 L5.4b utilityProcess 卡。
//   §0.1 hard rule 10：不真 fork 时 MultiInstancePool 行为与 SingleInstance
//   等价（RoundRobinScheduler 单 subPool 永远返回 0），不引入新 bug 面。

/**
 * §34.4.2 Phase 4 P0 / L5.4a（v1.75）— subPool 调度策略。
 *   给定 sessionId 选 subPool 索引；同一 sessionId 永远返回同一索引（hash 稳定）。
 */
export interface PoolScheduler {
  /** sessionId → subPool 索引 [0, subPools.length) */
  pick(sessionId: SessionId, subPoolCount: number): number;
}

/**
 * 默认调度：轮询（单 subPool 时永远返回 0；多 subPool 时按 sessionId 哈希）。
 *   §0.1 hard rule 9：v1.75 不实现 LRU / 负载感知；留 v2 调度策略卡。
 */
export class RoundRobinScheduler implements PoolScheduler {
  /** sessionId 已经在某 subPool 上 → 返同一索引（避免抖动） */
  private readonly sticky = new Map<SessionId, number>();

  pick(sessionId: SessionId, subPoolCount: number): number {
    if (subPoolCount <= 0) {
      throw new Error('RoundRobinScheduler: subPoolCount must be >= 1');
    }
    const cur = this.sticky.get(sessionId);
    if (cur !== undefined && cur < subPoolCount) return cur;
    // §0.4 显式失败 vs §0.10 fallback：subPoolCount=1 时永远返 0；
    // 多 subPool 时按 sessionId 哈希取模（确定性 + 分散）。
    if (subPoolCount === 1) {
      this.sticky.set(sessionId, 0);
      return 0;
    }
    const idx = hashSessionIdToInt(sessionId) % subPoolCount;
    this.sticky.set(sessionId, idx);
    return idx;
  }
}

/** sessionId → 非负整数（用于取模到 subPool 索引）。 */
function hashSessionIdToInt(sessionId: SessionId): number {
  // 32-bit FNV-1a：稳定 + 够分散；不依赖任何外部包
  let h = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i += 1) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0; // 转 uint32
}

export interface MultiInstancePoolOptions extends RuntimePoolOptions {
  /** subPool 列表（≥1）；v1.75 默认 1 = SingleInstance 行为。 */
  subPools: RuntimePool[];
  /** 调度策略；缺省 RoundRobinScheduler。 */
  scheduler?: PoolScheduler;
}

export class MultiInstancePool extends RuntimePool {
  private readonly subPools: RuntimePool[];
  private readonly scheduler: PoolScheduler;

  constructor(opts: MultiInstancePoolOptions) {
    super(opts);
    if (!opts.subPools || opts.subPools.length === 0) {
      throw new Error('MultiInstancePool: subPools required (>= 1)');
    }
    this.subPools = opts.subPools;
    this.scheduler = opts.scheduler ?? new RoundRobinScheduler();
  }

  /** 暴露 subPool 列表（test 用）。 */
  getSubPools(): readonly RuntimePool[] {
    return this.subPools;
  }

  /**
   * 选 subPool：v1.75 单 subPool 时永远返 0；L5.4b utilityProcess 时
   *   按 scheduler.pick(sessionId, subPoolCount) 真选。
   */
  pickSubPoolForSession(sessionId: SessionId): RuntimePool {
    const idx = this.scheduler.pick(sessionId, this.subPools.length);
    const sub = this.subPools[idx];
    if (!sub) {
      // §0.4 显式失败：scheduler 索引越界 = 实现 bug
      throw new Error(`MultiInstancePool: subPool index out of range (idx=${idx})`);
    }
    return sub;
  }

  /**
   * override RuntimePool.subscribe：按 sessionId 选 subPool，再走该
   *   subPool.subscribe —— L5.4b utilityProcess 时每个 subPool 接
   *   不同 orchestrator（IPC 跨进程）。
   */
  override subscribe(sessionId: SessionId, fn: (e: AgentEvent) => void): () => void {
    return this.pickSubPoolForSession(sessionId).subscribe(sessionId, fn);
  }
}
