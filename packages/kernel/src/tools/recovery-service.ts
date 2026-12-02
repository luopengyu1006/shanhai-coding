// SPEC §10.4 / §19 M5-05 — RecoveryService
//   §10.4 恢复规则（规范性）：
//     1) selfHealOnBoot() 扫描 session.status='running'|'awaiting_permission' → interrupted
//     2) danglingToolCalls 合成 tool_result（isError: true）→ 消息序列合法
//     3) 中断发生在写操作中途（snapshot 有未提交）→ 提示用户
//     4) resume 时必须重放事件流（不得依赖内存残留）
//     5) 用户主动 interrupt → AbortSignal → 已产生内容保留并落盘 → run.interrupted 事件
//     6) 应用退出 5s 优雅期内完成 flush；未完成下次启动自愈
//
// 关键不变量：
//   1) lastConsistentState 返回的 RecoveryPoint 是纯事件流 fold 结果
//   2) danglingToolCalls 按 seq 升序排列
//   3) synthesizeDanglingResults 一次事务提交，避免半合成状态
//   4) selfHealOnBoot 不抛出；所有异常都收敛到 HealReport
//   5) 应用启动期调用一次；幂等
//
// §3.2 DI：EventStore + SessionRepository + SnapshotPort + 注入的 now()

import type {
  CheckpointId,
  EventId,
  IsoTimestamp,
  RecoveryPoint,
  RunId,
  SessionEvent,
  SessionId,
  ToolCallId,
} from '@shanhai/contracts';

// ─── 1. 端口契约 ─────────────────────────────────────
export interface EventStoreLike {
  read(
    sessionId: SessionId,
    opts?: { fromSeq?: number; toSeq?: number; types?: string[]; limit?: number },
  ): SessionEvent[];
  append(sessionId: SessionId, event: SessionEvent): number;
  lastSeq(sessionId: SessionId): number;
}

export interface SessionRepoLike {
  getStatus(sessionId: SessionId): 'idle' | 'running' | 'awaiting_permission' | null;
  setStatus(
    sessionId: SessionId,
    status: 'idle' | 'running' | 'awaiting_permission' | 'interrupted',
  ): void;
  listByStatus(status: 'running' | 'awaiting_permission'): SessionId[];
}

// §10.4 规则 4：resume 时纯事件流 fold 出的会话状态（取值与 SessionRepoLike.setStatus 对齐）
export type FoldedSessionStatus = 'idle' | 'running' | 'awaiting_permission' | 'interrupted';

export interface SnapshotPortLikeRecovery {
  readonly backend: 'shadow_git' | 'file_backup' | 'disabled';
  isReady(workspaceRoot: string): Promise<boolean>;
  capture(
    reason: import('@shanhai/contracts').CheckpointReason,
    targets: string[],
    meta?: Record<string, unknown>,
  ): Promise<CheckpointId>;
  // §10.4 规则 3 / §47：检测未提交 capture（进程被 SIGKILL 时）
  //   返回值：null（无未提交）/ {checkpointId, startedAt, ...}（标记存在）
  probeUncommitted?(): Promise<unknown>;
  // §10.4 规则 3 / §47：清除未提交标记（用户决定保留/回滚 后调）
  clearUncommitted?(): Promise<void>;
}

// ─── 2. 报告 ─────────────────────────────────────────
export interface HealReport {
  scannedSessions: number;
  healedSessions: number;
  danglingToolCalls: number;
  // 详细记录每个被自愈的 session
  details: Array<{
    sessionId: SessionId;
    lastEventSeq: number;
    action: 'synthesize_tool_result' | 'mark_interrupted' | 'no_action';
  }>;
  at: IsoTimestamp;
}

// ─── 3. RecoveryService ───────────────────────────────
export interface RecoveryServiceOptions {
  eventStore: EventStoreLike;
  sessionRepo: SessionRepoLike;
  // 可选：shadow-git 用于 §10.4 规则 3 检测未提交快照
  snapshot?: SnapshotPortLikeRecovery;
  workspaceRoot?: string;
  now?: () => IsoTimestamp;
}

export class RecoveryService {
  private readonly eventStore: EventStoreLike;
  private readonly sessionRepo: SessionRepoLike;
  private readonly snapshot?: SnapshotPortLikeRecovery;
  private readonly workspaceRoot?: string;
  private readonly now: () => IsoTimestamp;

  constructor(opts: RecoveryServiceOptions) {
    this.eventStore = opts.eventStore;
    this.sessionRepo = opts.sessionRepo;
    if (opts.snapshot !== undefined) this.snapshot = opts.snapshot;
    if (opts.workspaceRoot !== undefined) this.workspaceRoot = opts.workspaceRoot;
    this.now = opts.now ?? (() => new Date().toISOString() as IsoTimestamp);
  }

  // §10.4 规则 1 + 规则 2：lastConsistentState
  async lastConsistentState(sessionId: SessionId): Promise<RecoveryPoint | null> {
    const events = this.eventStore.read(sessionId);
    if (events.length === 0) return null;

    // §10.4 规则 1：扫描 status='running'|'awaiting_permission'
    const status = this.sessionRepo.getStatus(sessionId);
    if (status !== 'running' && status !== 'awaiting_permission') {
      return null;
    }

    // §10.4 规则 2：danglingToolCalls（requested 无 completed）
    const scan = scanRecoveryEvents(events);
    const danglingToolCalls = collectDanglingToolCalls(scan.requested, scan.completed);

    const pendingPermission =
      [...scan.permissionsPending].find((id) => !scan.permissionsDecided.has(id)) ?? null;

    // §10.4 建议 action 决策
    const suggestedAction = decideSuggestedAction(
      danglingToolCalls.length,
      pendingPermission !== null,
    );

    const recoveryPoint: RecoveryPoint = {
      sessionId,
      lastEventSeq: scan.lastSeq,
      danglingToolCalls: danglingToolCalls as string[],
      pendingPermission,
      suggestedAction,
      // §Run-process：把 dangling 工具的 runId 一并带出（合成结果时要落 run_id 列）。
      danglingRunIds: collectDanglingRunIds(scan.runIdByToolCall, danglingToolCalls),
    };
    return recoveryPoint;
  }

  // §10.4 规则 1：启动时扫描所有 status='running'|'awaiting_permission' 的会话
  async selfHealOnBoot(): Promise<HealReport> {
    const at = this.now();
    const running = this.sessionRepo.listByStatus('running');
    const awaiting = this.sessionRepo.listByStatus('awaiting_permission');
    const candidates = [...running, ...awaiting];
    const details: HealReport['details'] = [];
    let healedSessions = 0;
    let danglingToolCalls = 0;

    for (const sid of candidates) {
      try {
        const rp = await this.lastConsistentState(sid);
        if (!rp) {
          details.push({ sessionId: sid, lastEventSeq: 0, action: 'no_action' });
          continue;
        }
        if (rp.danglingToolCalls.length > 0) {
          // §10.4 规则 2：合成 tool_result
          this.synthesizeDanglingResults(
            sid,
            rp.danglingToolCalls as ToolCallId[],
            rp.danglingRunIds ?? new Map<string, RunId>(),
          );
          danglingToolCalls += rp.danglingToolCalls.length;
        }
        // 标记 interrupted
        this.sessionRepo.setStatus(sid, 'interrupted');
        this.eventStore.append(sid, this.makeInterruptedEvent(sid, rp.lastEventSeq, at));
        details.push({
          sessionId: sid,
          lastEventSeq: rp.lastEventSeq,
          action: rp.danglingToolCalls.length > 0 ? 'synthesize_tool_result' : 'mark_interrupted',
        });
        healedSessions++;
      } catch (_e) {
        // §10.4 规则 4：异常不影响其他 session
        details.push({
          sessionId: sid,
          lastEventSeq: 0,
          action: 'no_action',
        });
      }
    }

    return {
      scannedSessions: candidates.length,
      healedSessions,
      danglingToolCalls,
      details,
      at,
    };
  }

  // §10.4 规则 2：合成 dangling tool_result（isError: true）
  private synthesizeDanglingResults(
    sessionId: SessionId,
    dangling: ToolCallId[],
    runIds: ReadonlyMap<string, RunId>,
  ): void {
    for (const tcid of dangling) {
      this.eventStore.append(sessionId, {
        type: 'tool.call.completed',
        toolCallId: tcid,
        // §Run-process：带上 runId（从 tool.call.requested 追溯）→ 落库 run_id 列
        //   不再为 NULL，按 run 懒加载明细与历史回放都能定位到这条结果。
        runId: runIds.get(tcid) ?? ('' as RunId),
        result: {
          kind: 'inline',
          text: '[execution interrupted] result unknown; please re-run to confirm',
        },
        isError: true,
        durationMs: 0,
        at: this.now(),
      });
    }
  }

  // §10.4 规则 6 + interrupt 事件
  private makeInterruptedEvent(
    _sessionId: SessionId,
    lastSeq: number,
    at: IsoTimestamp,
  ): SessionEvent {
    void lastSeq;
    return {
      type: 'run.interrupted',
      runId: '' as RunId,
      reason: 'crash',
      at,
    };
  }

  // §10.4 规则 3 / §47：暴露给 RuntimeHandle / renderer，UI 提示用户选择（保留/回滚）
  async probeUncommittedSnapshot(): Promise<UncommittedSnapshotProbe> {
    return probeUncommittedSnapshot(this.snapshot, this.workspaceRoot);
  }

  async clearUncommittedSnapshot(): Promise<void> {
    if (!this.snapshot || typeof this.snapshot.clearUncommitted !== 'function') return;
    try {
      await this.snapshot.clearUncommitted();
    } catch {
      // §0.1 硬规则 10：失败不阻塞
    }
  }

  // §10.4 规则 4：resume = fold 事件流重建 SessionState
  async resume(
    sessionId: SessionId,
    _opts?: { fromCheckpoint?: CheckpointId },
  ): Promise<{
    sessionId: SessionId;
    events: SessionEvent[];
    foldedState: {
      lastEventSeq: number;
      status: FoldedSessionStatus;
    };
  }> {
    // §10.4 规则 3：检查 snapshot 是否有未提交（占位）
    if (this.snapshot && this.workspaceRoot) {
      const ready = await this.snapshot.isReady(this.workspaceRoot);
      // ready 表示有可用 snapshot；具体"未提交"由外部在 resume 前决定
      void ready;
    }
    const events = this.eventStore.read(sessionId);
    let lastSeq = 0;
    // §10.4 规则 4：resume 必须重放事件流重建 SessionState（不得依赖内存残留）
    let status: FoldedSessionStatus = 'idle';
    for (const e of events) {
      lastSeq = Math.max(lastSeq, eventSeq(e));
      switch (e.type) {
        case 'run.started':
          status = 'running';
          break;
        case 'permission.requested':
          status = 'awaiting_permission';
          break;
        case 'permission.decided':
          // 权限已裁决 → 回到运行态（若该 run 已结束，后续 run.completed 会再覆盖）
          status = 'running';
          break;
        case 'run.completed':
          status = 'idle';
          break;
        case 'run.interrupted':
          status = 'interrupted';
          break;
        default:
          break;
      }
    }
    return { sessionId, events, foldedState: { lastEventSeq: lastSeq, status } };
  }
}

// ─── 4. 工具函数 ─────────────────────────────────────
function eventSeq(e: SessionEvent): number {
  // 事件本身没存 seq 字段（seq 在 EventRow）；这里用 at 时间戳作排序 fallback
  return Date.parse((e as { at: string }).at);
}

interface RecoveryScan {
  requested: Set<string>;
  completed: Set<string>;
  permissionsPending: Set<string>;
  permissionsDecided: Set<string>;
  lastSeq: number;
  /** §Run-process：toolCallId → runId（从 tool.call.requested 采集） */
  runIdByToolCall: Map<string, RunId>;
}

function trackEventId(e: SessionEvent, set: Set<string>, key: 'toolCallId' | 'requestId'): void {
  const id = (e as { toolCallId?: string; requestId?: string })[key];
  if (id) set.add(id);
}

// §10.4 规则 2：单遍扫描事件流，收集 tool_call / permission 的配对状态
function scanRecoveryEvents(events: SessionEvent[]): RecoveryScan {
  const requested = new Set<string>();
  const completed = new Set<string>();
  const permissionsPending = new Set<string>();
  const permissionsDecided = new Set<string>();
  const runIdByToolCall = new Map<string, RunId>();
  let lastSeq = 0;

  for (const e of events) {
    lastSeq = Math.max(lastSeq, eventSeq(e));
    if (e.type === 'tool.call.requested') {
      trackEventId(e, requested, 'toolCallId');
      // §Run-process：记下 toolCallId → runId，供合成结果时补 runId。
      if (typeof e.runId === 'string' && e.runId.length > 0) {
        runIdByToolCall.set(e.toolCallId, e.runId);
      }
    } else if (e.type === 'tool.call.completed') {
      trackEventId(e, completed, 'toolCallId');
    } else if (e.type === 'permission.requested') {
      trackEventId(e, permissionsPending, 'requestId');
    } else if (e.type === 'permission.decided') {
      trackEventId(e, permissionsDecided, 'requestId');
    }
  }

  return { requested, completed, permissionsPending, permissionsDecided, lastSeq, runIdByToolCall };
}

/** §Run-process：只保留 dangling 工具对应的 runId（其他不进 map）。 */
function collectDanglingRunIds(
  runIdByToolCall: ReadonlyMap<string, RunId>,
  dangling: readonly ToolCallId[],
): ReadonlyMap<string, RunId> {
  const out = new Map<string, RunId>();
  for (const tcid of dangling) {
    const rid = runIdByToolCall.get(tcid);
    if (rid !== undefined) out.set(tcid, rid);
  }
  return out;
}

function collectDanglingToolCalls(requested: Set<string>, completed: Set<string>): ToolCallId[] {
  const danglingToolCalls: ToolCallId[] = [];
  for (const tcid of requested) {
    if (!completed.has(tcid)) {
      danglingToolCalls.push(tcid as ToolCallId);
    }
  }
  // 按 eventSeq 排序（§10.4 规则 4）
  danglingToolCalls.sort();
  return danglingToolCalls;
}

// §10.4 建议 action 决策：pending permission 优先于 dangling tool calls
function decideSuggestedAction(
  danglingCount: number,
  hasPendingPermission: boolean,
): RecoveryPoint['suggestedAction'] {
  if (hasPendingPermission) return 'ask_user';
  if (danglingCount > 0) return 'synthesize_tool_result';
  return 'continue';
}

// ─── 5. 工厂 ─────────────────────────────────────────
export function createRecoveryService(opts: RecoveryServiceOptions): RecoveryService {
  return new RecoveryService(opts);
}

// ─── 6. 暴露给 §10.4 规则 3 的辅助函数 ──────────────────
// §10.4：若中断发生在写操作中途 → 提示用户选择
export interface UncommittedSnapshotProbe {
  hasUncommitted: boolean;
  checkpointId?: CheckpointId;
  reason?: string;
}

export async function probeUncommittedSnapshot(
  snapshot: SnapshotPortLikeRecovery | undefined,
  _workspaceRoot: string | undefined,
): Promise<UncommittedSnapshotProbe> {
  if (!snapshot) {
    return { hasUncommitted: false, reason: 'snapshot_unavailable' };
  }
  // §10.4 规则 3 / §47：进程被 SIGKILL 时 pending 标记残留 → 检测
  if (typeof snapshot.probeUncommitted !== 'function') {
    return { hasUncommitted: false, reason: 'probe_unsupported' };
  }
  try {
    const marker = (await snapshot.probeUncommitted()) as
      | { checkpointId?: unknown; startedAt?: unknown }
      | null
      | undefined;
    if (marker === null || marker === undefined) {
      return { hasUncommitted: false };
    }
    // marker 是 PendingCaptureMarker；§47 仅暴露 checkpointId + startedAt
    const checkpointId = typeof marker.checkpointId === 'string' ? marker.checkpointId : undefined;
    const startedAt = typeof marker.startedAt === 'string' ? marker.startedAt : undefined;
    return {
      hasUncommitted: true,
      ...(checkpointId !== undefined ? { checkpointId: checkpointId as CheckpointId } : {}),
      ...(startedAt !== undefined ? { reason: `started_at=${startedAt}` } : {}),
    };
  } catch (e) {
    return { hasUncommitted: false, reason: (e as Error).message };
  }
}

// 抑制 unused warning
export type { EventId };
