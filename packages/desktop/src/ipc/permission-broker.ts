/**
 * 人工审核闸门（main 进程侧）。
 *
 * 链路：
 *   ToolPipeline.authorize → ask
 *     → requestPermissionDecision(detail, ctx)
 *     → broker.request()          挂起 Promise
 *     → broker.onRequest 推 'permission.requested' 事件到 renderer
 *     → 用户点「允许一次 / 拒绝」
 *     → renderer invoke 'shanhai.permission.decide'
 *     → IpcRouter → broker.resolve()  释放 Promise
 *
 * 安全不变量：
 *   1) 超时未答 = 拒绝（不默认放行）
 *   2) detail.requiresReview（critical 敏感项）只能「仅本次允许」，
 *      即使 UI 传了 allow_session / allow_project 也强制降级为 once，
 *      避免一次审核永久扩大权限边界。
 */
import type {
  AllowScope,
  PermissionDecision,
  PermissionDetail,
  SessionId,
  ToolExecutionContext,
} from '@shanhai/contracts';

export interface PermissionRequestView {
  requestId: string;
  sessionId: SessionId | null;
  runId: string | null;
  workspaceRoot: string | null;
  detail: PermissionDetail;
  createdAt: string;
}

interface PendingEntry {
  view: PermissionRequestView;
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface PermissionBrokerOptions {
  /** 用户超时未答 → 拒绝（默认 2 分钟；超时会回报 E_PERMISSION_TIMEOUT） */
  timeoutMs?: number;
  now?: () => Date;
}

// 2 分钟：5 分钟会把一次「没看到弹窗」放大成整轮任务卡死（实测 300s 后 deny）。
//   超时仍按拒绝处理（安全不变量），但 ToolPipeline 会回报 E_PERMISSION_TIMEOUT。
const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;

/** renderer 决策 → PermissionDecision（scope 由 UI 选） */
export function toPermissionDecision(input: {
  decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global';
  detail?: PermissionDetail;
  reason?: string;
  runId?: string;
}): PermissionDecision {
  if (input.decision === 'deny') {
    return {
      effect: 'deny',
      scope: 'once',
      remembered: false,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    };
  }
  const scope: AllowScope =
    input.decision === 'allow_run'
      ? 'run'
      : input.decision === 'allow_session'
        ? 'session'
        : input.decision === 'allow_project'
          ? 'project'
          : input.decision === 'allow_global'
            ? 'global'
            : 'once';
  // critical 敏感项不可记住 —— 本次放行，但下一次仍需人工确认
  const forcedOnce = input.detail?.requiresReview === true && scope !== 'once';
  return {
    effect: 'allow',
    scope: forcedOnce ? 'once' : scope,
    remembered: !forcedOnce && scope !== 'once',
    // run 级授权只在绑定了 runId 时生效（缺省会被 pipeline 忽略，退化为 once）
    ...(forcedOnce || scope !== 'run' || typeof input.runId !== 'string'
      ? {}
      : { runId: input.runId as NonNullable<PermissionDecision['runId']> }),
  };
}

export class PermissionBroker {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<(view: PermissionRequestView) => void>();
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private seq = 0;

  constructor(opts: PermissionBrokerOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = opts.now ?? (() => new Date());
  }

  /** ToolPipeline 的 requestPermissionDecision 实现 */
  request(detail: PermissionDetail, ctx?: ToolExecutionContext): Promise<PermissionDecision> {
    this.seq += 1;
    const requestId = `perm-${Date.now().toString(36)}-${this.seq}`;
    const view: PermissionRequestView = {
      requestId,
      sessionId: ctx?.sessionId ?? null,
      runId: ctx?.runId ?? null,
      workspaceRoot: ctx?.workspaceRoot ?? null,
      detail,
      createdAt: this.now().toISOString(),
    };
    return new Promise<PermissionDecision>((resolve) => {
      const timer =
        this.timeoutMs > 0
          ? setTimeout(() => {
              this.settle(requestId, {
                effect: 'deny',
                scope: 'once',
                remembered: false,
                reason: 'permission request timed out — denied by default',
              });
            }, this.timeoutMs)
          : null;
      // 超时计时器不应阻止进程退出
      if (timer && typeof timer.unref === 'function') timer.unref();
      this.pending.set(requestId, { view, resolve, timer });
      for (const cb of this.listeners) {
        try {
          cb(view);
        } catch {
          /* 单个订阅者异常不影响其它订阅者 */
        }
      }
    });
  }

  /** UI 决策入口。找不到 requestId（已超时 / 已撤销）→ false */
  resolve(
    requestId: string,
    decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global',
    reason?: string,
  ): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    return this.settle(
      requestId,
      toPermissionDecision({
        decision,
        detail: entry.view.detail,
        ...(entry.view.runId !== null ? { runId: entry.view.runId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      }),
    );
  }

  /** 订阅「有待审请求」——main.ts 用它推 renderer 事件 */
  onRequest(cb: (view: PermissionRequestView) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  listPending(sessionId?: SessionId): PermissionRequestView[] {
    const all = [...this.pending.values()].map((e) => e.view);
    return sessionId ? all.filter((v) => v.sessionId === sessionId) : all;
  }

  /** run 被中断 / 窗口关闭时统一拒绝，避免 Promise 永远悬空 */
  cancelAll(reason = 'cancelled'): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { effect: 'deny', scope: 'once', remembered: false, reason });
    }
  }

  private settle(requestId: string, decision: PermissionDecision): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.resolve(decision);
    return true;
  }
}
