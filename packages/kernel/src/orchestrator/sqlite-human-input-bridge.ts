// §human-input §multi-session / §cross-restart-recovery：SQLite-backed HumanInputBridge
//   实现 —— 把 ask_user 真挂起持久化到 SQLite（human_input_pending 表，migration 007）。
//
//   替换之前的 InMemoryHumanInputBridge / InMemoryHumanInputResumeStore 双件套：
//     - 进程重启后挂起仍能恢复（desktop 重启后用户切回去立刻弹卡）
//     - SQLite FK cascade + 显式 DELETE 双层兜底（cancel / abort / submit 都删行）
//     - 多 session 并发互不覆盖（每个 row 是独立 row，session_id 是字段之一）
//
//   设计要点：
//     1. wait Promise resolve 条件：
//        - submit()  → ok: true answers
//        - cancel()  → ok: false cancelled
//        - timeoutAt 到期 → ok: false timeout（setTimeout 触发，DB 行先删）
//        - process.on('exit') → cancelAll(reason='process_exit') 把所有 wait resolve
//     2. submit/cancel 在两个层级冗余：
//        - 进程内：Map<requestId, PendingResolver> 同步 settle
//        - 持久化：DB 行 DELETE（确保若进程异常退出也清干净）
//     3. listPending() 跨进程/重启恢复：直接 SELECT … ORDER BY created_at ASC。
//     4. 反向 lookup (requestId → session/runId) 走 message_log_json 的
//        messageLog 顶层字段（pending record 内 messageLogRef 在 resumeHuman 阶段用）。
//
//   与 orchestrator 集成：
//     - forwardRequestPermission 调 request() 时把整段 messageLog 塞进
//       message_log_json —— resumeHuman 从 row 读出来。
//     - cancelHuman / abortRun 调 cancel() 同步 resolve wait + DB DELETE。
//     - resumeHuman 用 findByRequestId → messageLog，但只要 sessionId / runId
//       + messageLog/json 解析即可（不再需要独立 resume store）。

import type {
  HumanInputBridge,
  HumanInputPending,
  HumanInputQuestion,
  HumanInputRequestId,
  HumanInputResult,
  IsoTimestamp,
  RunId,
  SessionId,
  ToolCallId,
} from '@shanhai/contracts';
import { asHumanInputRequestId } from '@shanhai/contracts';
import type { HumanInputPendingRecord, HumanInputPendingRepository } from '@shanhai/storage';

// v1（远程控制）：默认从 5 分钟调整为 24 小时 —— 用户离开电脑后用手机/飞书
//   处理 ask_user 是核心场景，5 分钟会让几乎所有远程审核变成「超时失败」。
//   需要更严格语义的调用方仍可通过 runtime opts.humanInputTimeoutMs 覆盖。
const DEFAULT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** 进程内 resolver 与 SQLite row 双层追踪；resolver 给当前进程，row 给跨进程 + 重启恢复。 */
interface PendingResolver {
  requestId: HumanInputRequestId;
  sessionId: SessionId;
  runId: RunId;
  /** 进程内（可能比 SQLite row 多一项 timeoutAt 预算）；call cancel/sweepExpired 时清。 */
  resolve: (r: HumanInputResult) => void;
  timer: NodeJS.Timeout | null;
  settled: boolean;
}

export interface SQLiteHumanInputBridgeOptions {
  /** 由 runtime 注入（SqliteDatabase handle）；来自 bootstrap-runtime。 */
  repo: HumanInputPendingRepository;
  /** setTimeout factory —— test 用 fake timers 注入。 */
  setTimeout?: (cb: () => void, ms: number) => NodeJS.Timeout;
  /** 默认 5 分钟；test 可注入小一点。 */
  defaultTimeoutMs?: number;
  /**
   * §Bug5 §timeout-cleanup：5min 到期后由 bridge 主动 fire-and-forget 调用本钩子。
   *   * 真实责任：让 orchestrator 收尾 run —— emit run.completed status='timeout'，
   *     让 runHandle.done settle、UI 进度条消失、ask_user 卡片从 pendingQuestion
   *     缓存里清掉。
   *   * 不传 → bridge 仍然 resolve wait 为 timeout（兼容旧行为），但 orchestrator
   *     不会被通知，run 会一直挂在 awaiting_user。这是默认 fallback。
   *   * 传 → orchestrator 调 abortRun(runId, 'timeout') + emit run.completed，
   *     全链路自动收尾。
   */
  onTimeout?: (input: {
    requestId: HumanInputRequestId;
    runId: RunId;
    sessionId: SessionId;
  }) => void;
}

export class SQLiteHumanInputBridge implements HumanInputBridge {
  private readonly repo: HumanInputPendingRepository;
  private readonly setTimer: (cb: () => void, ms: number) => NodeJS.Timeout;
  private readonly defaultTimeoutMs: number;
  // §Bug5 §timeout-cleanup：onTimeout 是 mutable（不 readonly）—— 装配模式：
  //   1) new bridge(repo)
  //   2) new orchestrator({ humanInput, ... })  （注：bridge 这时 onTimeout 还没接）
  //   3) bridge.setOnTimeout(({runId}) => orchestrator.handleAskUserTimeout({runId}))
  //   这样不必为 humanInput -> orchestrator 单向依赖而引入循环引用 / getter。
  private onTimeout: SQLiteHumanInputBridgeOptions['onTimeout'];
  /** 进程内 resolver 缓存：requestId → resolver。submit/cancel 时同步 resolve。 */
  private readonly inflight = new Map<HumanInputRequestId, PendingResolver>();

  constructor(opts: SQLiteHumanInputBridgeOptions) {
    if (!opts?.repo) {
      throw new Error('SQLiteHumanInputBridge: repo required');
    }
    this.repo = opts.repo;
    this.setTimer = opts.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onTimeout = opts.onTimeout;
  }

  /**
   * §Bug5 §timeout-cleanup：runtime 装配在构造完 orchestrator 后调用本方法
   *   把 onTimeout 钩子装上 —— 让 5min timeout 自动驱动 orchestrator 收尾。
   */
  setOnTimeout(fn: SQLiteHumanInputBridgeOptions['onTimeout']): void {
    this.onTimeout = fn;
  }

  request(input: {
    sessionId: SessionId;
    runId: RunId;
    toolCallId: ToolCallId;
    questions: readonly HumanInputQuestion[];
    timeoutMs?: number;
  }): { requestId: HumanInputRequestId; wait: Promise<HumanInputResult> } {
    const requestId = asHumanInputRequestId(
      // §human-input：与上一版 InMemory bridge 同样的 id 格式（h-...）；
      //  process 内全局唯一，进程重启后从 DB 读出也仍是唯一。
      `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );

    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    const nowIso = new Date().toISOString() as IsoTimestamp;
    const timeoutAt = new Date(Date.now() + timeoutMs).toISOString() as IsoTimestamp;

    // 1) 进程内 resolver —— 让 await wait 的代码拿到 resolve。
    let resolver: PendingResolver['resolve'] = () => undefined;
    const wait = new Promise<HumanInputResult>((resolve) => {
      resolver = resolve;
    });
    const rec: PendingResolver = {
      requestId,
      sessionId: input.sessionId,
      runId: input.runId,
      resolve: resolver,
      timer: null,
      settled: false,
    };

    // 2) timeout：到点 resolve wait 为 timeout + DELETE row + 通知 orchestrator 收尾
    this.armTimeout(rec, timeoutMs);

    this.inflight.set(requestId, rec);

    // 3) 持久化 —— 即使进程崩溃，挂起状态也保留在 DB（重启后 listPending 可恢复）。
    const messageLogJson = JSON.stringify([]); // request() 不知道 messageLog；由 forwardRequestPermission 后续 fire-and-forget update
    const r = this.repo.create({
      requestId,
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      llmToolCallId: input.toolCallId, // fallback；forwardRequestPermission 会立刻 UPDATE
      questions: input.questions,
      messageLog: JSON.parse(messageLogJson) as never,
      createdAt: nowIso,
      timeoutAt,
    });
    if (!r.ok) {
      // DB 写入失败 —— cancel in-flight resolver；caller 会拿到 cancelled。
      rec.settled = true;
      if (rec.timer) clearTimeout(rec.timer);
      this.inflight.delete(requestId);
      rec.resolve({
        ok: false,
        cancelled: true,
        reason: 'human_input_pending row insert failed (DB unwritable)',
      });
    }

    return { requestId, wait };
  }

  /**
   * §remote-v1 §cross-restart-recovery：进程重启后把未过期的 human_input_pending
   *   row 重新装进 inflight 表（resolver 是空实现 —— 旧 run 已随进程消失，没有
   *   awaiter）。这样 `submit()` 不再返回 false，`Orchestrator.resumeHuman` 能用
   *   row 里的 messageLog 起新一轮 run，用户 24h 内在手机上回答仍然有效。
   *
   *   * 必须在 sweepExpired() 之后调用（过期 row 先删掉）
   *   * timeoutAt 非空 → 按剩余时间重挂定时器；null → 不超时
   *   * 重复调用幂等（inflight 已有同 requestId 时跳过）
   */
  hydratePending(): { hydrated: number } {
    let hydrated = 0;
    const now = Date.now();
    for (const row of this.repo.list()) {
      if (this.inflight.has(row.requestId)) continue;
      const remaining = row.timeoutAt === null ? null : Date.parse(row.timeoutAt) - now;
      if (remaining !== null && (!Number.isFinite(remaining) || remaining <= 0)) continue;
      let resolver: PendingResolver['resolve'] = () => undefined;
      // wait 没有任何 awaiter；只为让接口形态保持一致（submit 仍会走 resolve）。
      const wait = new Promise<HumanInputResult>((resolve) => {
        resolver = resolve;
      });
      void wait;
      const rec: PendingResolver = {
        requestId: row.requestId,
        sessionId: row.sessionId,
        runId: row.runId,
        resolve: resolver,
        timer: null,
        settled: false,
      };
      if (remaining !== null) this.armTimeout(rec, remaining);
      this.inflight.set(row.requestId, rec);
      hydrated += 1;
    }
    return { hydrated };
  }

  /** 统一 timeout 装配：request() 与 hydratePending() 共用，避免两份超时语义漂移。 */
  private armTimeout(rec: PendingResolver, timeoutMs: number): void {
    rec.timer = this.setTimer(() => {
      if (rec.settled) return;
      rec.settled = true;
      this.inflight.delete(rec.requestId);
      // repo.delete() 同步返 {ok}; SQLite fail-loud 通过底层 throw,
      //   这里 wrap try/catch 不破坏 §0.1 hard rule 10.
      try {
        this.repo.delete(rec.requestId);
      } catch {
        /* §0.1 hard rule 10 */
      }
      // §Bug5 §timeout-cleanup：先 resolve wait（已有 await 的人拿到结果），
      //   然后 fire-and-forget 调 onTimeout 让 orchestrator 收尾 run。
      rec.resolve({
        ok: false,
        timeout: true,
        error: `ask_user 超时（${timeoutMs}ms 未收到回答）`,
      });
      if (this.onTimeout) {
        try {
          this.onTimeout({
            requestId: rec.requestId,
            runId: rec.runId,
            sessionId: rec.sessionId,
          });
        } catch {
          // §0.1 hard rule 10：orchestrator 收尾失败也不重 throw 出去
        }
      }
    }, timeoutMs);
  }

  /**
   * 提交答案 → resolve wait + DELETE row。
   *   * 进程内 resolver 同步 resolve（bridge.wait Promise 的 awaiter 立刻拿到结果）。
   *   * DB 行删（防御性 —— 即使进程崩溃，下次启动也不会再恢复这条）。
   */
  submit(input: {
    requestId: HumanInputRequestId;
    answers: Record<string, string>;
    custom?: Record<string, string>;
  }): boolean {
    const rec = this.inflight.get(input.requestId);
    if (!rec || rec.settled) return false;
    rec.settled = true;
    if (rec.timer) clearTimeout(rec.timer);
    this.inflight.delete(input.requestId);
    // DB DELETE fire-and-forget（不阻塞 caller；§0.1 吞错）
    try {
      this.repo.delete(input.requestId);
    } catch {
      /* §0.1 hard rule 10 */
    }
    rec.resolve({
      ok: true,
      answers: input.answers,
      ...(input.custom === undefined ? {} : { custom: input.custom }),
      submittedAt: new Date().toISOString() as IsoTimestamp,
    });
    return true;
  }

  cancel(input: { requestId: HumanInputRequestId; reason?: string }): boolean {
    const rec = this.inflight.get(input.requestId);
    if (!rec || rec.settled) return false;
    rec.settled = true;
    if (rec.timer) clearTimeout(rec.timer);
    this.inflight.delete(input.requestId);
    try {
      this.repo.delete(input.requestId);
    } catch {
      /* §0.1 hard rule 10 */
    }
    rec.resolve({
      ok: false,
      cancelled: true,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    return true;
  }

  listPending(sessionId?: SessionId): ReadonlyArray<HumanInputPending> {
    const rows = this.repo.list({ ...(sessionId !== undefined ? { sessionId } : {}) });
    return rows.map((r) => ({
      requestId: r.requestId,
      sessionId: r.sessionId,
      runId: r.runId,
      toolCallId: r.toolCallId,
      questions: r.questions,
      createdAt: r.createdAt,
    }));
  }

  /**
   * 跨重启 sweep：把 timeout_at < now 的 row 当成已超时空表清理。
   *   * bridge 装配后调一次（清理上次进程 timeout 之前没 resolve 的僵尸 row）。
   *   * row 已不存在 → 无副作用。
   */
  sweepExpired(): { ok: boolean } {
    return this.repo.sweepExpired(Date.now());
  }

  /**
   * 进程级清理：process.on('exit') 时把所有 in-flight resolve + DB rows 清掉。
   *   * 避免 wait Promise 永远挂着（caller 永远等不到结果）。
   *   * DB rows 删是 graceful —— 进程可能被 SIGKILL，但每次启动还会 sweepExpired 兜底。
   */
  cancelAll(reason = 'bridge disposed'): void {
    const ids = [...this.inflight.keys()];
    for (const id of ids) this.cancel({ requestId: id, reason });
  }

  /**
   * §Bug1 follow-up：跨 runId 标记的 message_log 给 resumeHuman 用。
   *   * forwardRequestPermission 在 request() 拿到 sentinel 之后会立刻 fire-and-forget
   *     调 updateMessageLogForRequest 把上一轮 run 的 messageLog 写到 row —— 让
   *     resumeHuman 拼回新一轮 run 时不丢任何上下文。
   *   * 这条 API 不在 HumanInputBridge 接口上（仅 kernel 自己用）。
   */
  updateMessageLogForRequest(
    requestId: HumanInputRequestId,
    messageLog: readonly unknown[],
  ): { ok: boolean } {
    return this.repo.updateMessageLog(requestId, messageLog);
  }

  /**
   * §multi-session：在 orchestrator 拿到 LLM 真实 tool_call.id 之后立刻
   *   把 row 里的 llm_tool_call_id 改成 LLM 真值 —— 让 resumeHuman push
   *   role:'tool' 时 toolCallId 能匹配 assistant.tool_calls[i].id。
   */
  updateLlmToolCallIdForRequest(
    requestId: HumanInputRequestId,
    llmToolCallId: string,
  ): { ok: boolean } {
    return this.repo.updateLlmToolCallId(requestId, llmToolCallId);
  }

  /**
   * §cross-restart-recovery：resumeHuman 直接拿消息日志（替 P0 的 InMemoryHumanInputResumeStore）。
   *   * submit() 之后 row 还在（DB 行不主动删 —— allow resumeHuman 拿 messageLog）；
   *     cleanupByRequestId() 才真删。
   *   * 这条 API 不在 HumanInputBridge 接口上 —— 仅 kernel 自己用。
   */
  getPendingPayload(requestId: HumanInputRequestId): HumanInputPendingRecord | null {
    return this.repo.getById(requestId);
  }

  /**
   * §atomic-cleanup：resumeHuman 提交成功后调 —— 删 row，原子清理（不让
   *   SQLite row + per-runId Map 项时序不一致）。
   */
  cleanupByRequestId(requestId: HumanInputRequestId): { ok: boolean } {
    return this.repo.delete(requestId);
  }
}
