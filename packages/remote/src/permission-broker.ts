// §remote-v1 — daemon（headless）侧的权限审批 broker。
//
//   desktop 复用 IPC 的 PermissionBroker；CLI daemon 没有 renderer，用一个同语义的
//   轻量实现：request() 挂起 → 飞书卡片决策 → resolve()。超时按拒绝处理（安全不变量）。

import type {
  PermissionDecision,
  PermissionDetail,
  ToolExecutionContext,
} from '@shanhai/contracts';
import type { RemotePermissionPending } from './types.ts';

interface Entry {
  view: RemotePermissionPending;
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class RemotePermissionBroker {
  private readonly pending = new Map<string, Entry>();
  private readonly listeners = new Set<(view: RemotePermissionPending) => void>();
  private readonly timeoutMs: number;
  private seq = 0;

  constructor(opts: { timeoutMs?: number } = {}) {
    this.timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  }

  /** 订阅「新审批请求」—— CLI daemon 用它把卡片推给飞书。 */
  onRequest(cb: (view: RemotePermissionPending) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  request(detail: PermissionDetail, ctx?: ToolExecutionContext): Promise<PermissionDecision> {
    this.seq += 1;
    const requestId = `perm-${Date.now().toString(36)}-${this.seq}`;
    const view: RemotePermissionPending = {
      requestId,
      sessionId: ctx?.sessionId ?? null,
      runId: ctx?.runId ?? null,
      summary: summarize(detail),
      detail,
      createdAt: new Date().toISOString(),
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
      if (timer !== null && typeof timer.unref === 'function') timer.unref();
      this.pending.set(requestId, { view, resolve, timer });
      for (const cb of this.listeners) {
        try {
          cb(view);
        } catch {
          // 单个订阅者异常不影响审批主链路
        }
      }
    });
  }

  listPending(): RemotePermissionPending[] {
    return [...this.pending.values()].map((e) => e.view);
  }

  resolve(
    requestId: string,
    decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global',
    reason?: string,
  ): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    const forcedOnce = entry.view.detail.requiresReview === true;
    const requestedScope =
      decision === 'allow_run'
        ? 'run'
        : decision === 'allow_session'
          ? 'session'
          : decision === 'allow_project'
            ? 'project'
            : decision === 'allow_global'
              ? 'global'
              : 'once';
    const scope = forcedOnce ? 'once' : requestedScope;
    return this.settle(requestId, {
      effect: decision === 'deny' ? 'deny' : 'allow',
      scope,
      remembered: scope !== 'once',
      ...(scope === 'run' && entry.view.runId !== null
        ? { runId: entry.view.runId as NonNullable<PermissionDecision['runId']> }
        : {}),
      ...(decision === 'deny'
        ? { reason: reason !== undefined && reason.length > 0 ? reason : 'remote deny' }
        : {}),
    });
  }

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

function summarize(detail: PermissionDetail): string {
  const args = detail.argsSummary ?? detail.command ?? '';
  const tier = detail.tier ? `[${detail.tier}] ` : '';
  const name = detail.toolName || detail.tool || 'tool';
  return args.length > 0 ? `${tier}${name}: ${args}` : `${tier}${name}`;
}
