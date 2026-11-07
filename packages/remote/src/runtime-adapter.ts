// §remote-v1 — RuntimePort 的真实实现（desktop main / CLI daemon 共用）。
//
//   复刻 desktop IPC `session.send` 的关键步骤，避免两套真相：
//     1) user 文本先落 EventStore（historyService.appendUserMessage）
//     2) 登记回退点（turnCheckpoints.beginTurn，可选）
//     3) pool.acquire → orchestrator.start → done 后 pool.release + 消费排队
//     4) 运行中再发：steer 或落 PendingInputRepository 队列（跨重启可恢复）
//
//   §3.2 DI：以 duck-type 描述 RuntimeHandle 的最小面，测试可注入假实现。

import {
  type AgentEvent,
  asSessionId,
  type Budget,
  newUuidV7,
  type PermissionDetail,
} from '@shanhai/contracts';
import { deriveProjectKeyId } from '@shanhai/kernel';
import type {
  RemoteAskPending,
  RemoteEventRecord,
  RemotePermissionDecision,
  RemotePermissionPending,
  RemotePermissionRuleView,
  RemoteRuntimePort,
  RemoteSendResult,
  RemoteSessionInfo,
} from './types.ts';

interface SessionRowLike {
  workspaceRoot: string;
  title: string;
  projectKey: string;
}

export interface RuntimeAdapterDeps {
  runtime: {
    sessionRepo: {
      create(input: {
        id: string;
        workspaceRoot: string;
        projectKey: string;
        profileId: string;
        budget: Budget;
        title?: string;
        activeModelId?: string | null;
      }): unknown;
      getById(id: string): SessionRowLike | null;
    };
    eventStore?: { lastSeq(sessionId: string): number };
    historyService: {
      appendUserMessage(
        sessionId: string,
        text: string,
        at: string,
        runId: string | null,
        parts?: unknown,
      ): number | undefined;
      loadBySession(
        sessionId: string,
        opts?: { fromSeq?: number; limit?: number },
      ): { events: RemoteEventRecord[]; lastSeq: number };
      list(opts?: { limit?: number }): Array<{
        id: string;
        title: string;
        status: string;
        workspaceRoot: string;
        updatedAt: string;
        lastEventSeq: number;
      }>;
    };
    orchestrator: {
      start(input: Record<string, unknown>): Promise<{
        runId: string;
        done: Promise<unknown>;
      }>;
      getActiveRunId(sessionId: string): string | null;
      steer(runId: string, text: string): boolean;
      abortRun(runId: string, reason: 'user_request' | 'switch_model' | 'shutdown'): boolean;
      resumeHuman(input: {
        sessionId: string;
        requestId: string;
        answers: Record<string, string>;
      }): Promise<unknown>;
      cancelHuman(input: { requestId: string; reason?: string }): Promise<{ ok: boolean }>;
    };
    pool: {
      acquire(sessionId: string): unknown;
      release(sessionId: string): boolean;
      subscribe(sessionId: string, fn: (event: never) => void): () => void;
    };
    humanInputRepo: {
      list(opts?: { sessionId?: string; limit?: number }): Array<{
        requestId: string;
        sessionId: string;
        runId: string;
        questions: RemoteAskPending['questions'];
        createdAt: string;
        timeoutAt: string | null;
      }>;
    };
    pendingInputRepo: {
      insert(item: { id: string; sessionId: string; text: string; createdAt: string }): void;
      remove(id: string): boolean;
      removeBySession(sessionId: string): number;
      listBySession(sessionId: string): Array<{
        id: string;
        sessionId: string;
        text: string;
        createdAt: string;
      }>;
    };
    turnCheckpoints?: {
      beginTurn(input: {
        sessionId: string;
        workspaceRoot: string;
        promptAnchorSeq: number;
        truncateToSeq: number;
        inputText: string;
      }): void;
    };
    userId?: string | undefined;
  };
  permission: {
    listPending(): Array<{
      requestId: string;
      sessionId: string | null;
      runId: string | null;
      detail: PermissionDetail;
      createdAt: string;
    }>;
    resolve(
      requestId: string,
      decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global',
      reason?: string,
    ): boolean;
  };
  /** 可选 guard：支持查看 / 新增 / 删除权限规则（桌面与 CLI 都有）。 */
  guard?: {
    listRules(scope?: string): Array<{
      id: string;
      scope: string;
      effect: string;
      match?: { toolName?: string | readonly string[] };
      note?: string | undefined;
    }>;
    addRule(input: Record<string, unknown>): Promise<unknown> | unknown;
    removeRule(id: string): Promise<void> | void;
  };
  /** 未指定模型时使用的 profileId（与 desktop session.create 保持一致）。 */
  defaultProfileId?: string;
  now?: () => string;
  newId?: () => string;
}

const OPEN_BUDGET: Budget = {
  maxTokensPerRun: null,
  maxCostUsdPerRun: null,
  maxTokensPerSession: null,
  maxCostUsdPerSession: null,
  maxToolCallsPerRun: null,
  maxWallClockMsPerRun: null,
  onExceed: 'abort',
};

export class RuntimeRemoteAdapter implements RemoteRuntimePort {
  private readonly deps: RuntimeAdapterDeps;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly draining = new Set<string>();

  constructor(deps: RuntimeAdapterDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.newId = deps.newId ?? (() => `remote-${newUuidV7()}`);
  }

  createSession(input: { workspaceRoot: string; title: string }): { sessionId: string } {
    const sessionId = this.newId();
    this.deps.runtime.sessionRepo.create({
      id: sessionId,
      workspaceRoot: input.workspaceRoot,
      projectKey: deriveProjectKeyId(input.workspaceRoot),
      profileId: this.deps.defaultProfileId ?? 'default',
      budget: OPEN_BUDGET,
      title: input.title.slice(0, 80),
    });
    return { sessionId };
  }

  sessionExists(sessionId: string): boolean {
    return this.deps.runtime.sessionRepo.getById(sessionId) !== null;
  }

  sessionTitle(sessionId: string): string {
    return this.deps.runtime.sessionRepo.getById(sessionId)?.title ?? '(已删除的会话)';
  }

  workspaceOf(sessionId: string): string | null {
    return this.deps.runtime.sessionRepo.getById(sessionId)?.workspaceRoot ?? null;
  }

  activeRunId(sessionId: string): string | null {
    return this.deps.runtime.orchestrator.getActiveRunId(asSessionId(sessionId));
  }

  async send(sessionId: string, text: string, mode: 'auto' | 'steer'): Promise<RemoteSendResult> {
    const value = text.trim();
    if (value.length === 0) throw new Error('E_EMPTY_MESSAGE: 内容为空');
    const active = this.activeRunId(sessionId);
    if (active !== null) {
      if (mode === 'steer' && this.deps.runtime.orchestrator.steer(active, value)) {
        return { runId: active, queued: false, steered: true };
      }
      this.enqueue(sessionId, value);
      return { runId: active, queued: true, steered: false };
    }
    const runId = await this.startRun(sessionId, value);
    return { runId, queued: false, steered: false };
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const active = this.activeRunId(sessionId);
    if (active !== null) {
      return this.deps.runtime.orchestrator.abortRun(active, 'user_request');
    }
    // 挂起等 ask_user 的 run：先取消挂起，再按 runId 收尾
    const pending = this.deps.runtime.humanInputRepo.list({
      sessionId,
      limit: 1,
    });
    const row = pending[0];
    if (!row) return false;
    try {
      await this.deps.runtime.orchestrator.cancelHuman({
        requestId: row.requestId,
        reason: 'remote stop',
      });
    } catch {
      // §0.1 hard rule 10
    }
    return this.deps.runtime.orchestrator.abortRun(row.runId, 'user_request');
  }

  subscribeSession(sessionId: string, listener: (event: AgentEvent) => void): () => void {
    return this.deps.runtime.pool.subscribe(sessionId, listener as (event: never) => void);
  }

  listSessions(limit: number): RemoteSessionInfo[] {
    return this.deps.runtime.historyService.list({ limit }).map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      workspaceRoot: s.workspaceRoot,
      updatedAt: s.updatedAt,
      activeRunId: this.activeRunId(s.id),
    }));
  }

  loadEvents(sessionId: string, limit: number): RemoteEventRecord[] {
    const { events } = this.deps.runtime.historyService.loadBySession(sessionId, { limit });
    return events.map((e) => ({ seq: e.seq, type: e.type, at: e.at, payload: e.payload }));
  }

  listAskPending(sessionId?: string): RemoteAskPending[] {
    return this.deps.runtime.humanInputRepo
      .list({
        ...(sessionId !== undefined ? { sessionId } : {}),
        limit: 100,
      })
      .map((row) => ({
        requestId: row.requestId,
        sessionId: row.sessionId,
        runId: row.runId,
        questions: row.questions,
        createdAt: row.createdAt,
        timeoutAt: row.timeoutAt,
      }));
  }

  async answerAsk(input: {
    sessionId: string;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<boolean> {
    try {
      const handle = await this.deps.runtime.orchestrator.resumeHuman({
        sessionId: input.sessionId,
        requestId: input.requestId,
        answers: input.answers,
      });
      return handle !== null && handle !== undefined;
    } catch {
      return false;
    }
  }

  async cancelAsk(input: { requestId: string; reason?: string }): Promise<boolean> {
    try {
      const r = await this.deps.runtime.orchestrator.cancelHuman({
        requestId: input.requestId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      return r.ok;
    } catch {
      return false;
    }
  }

  listPermissionPending(): RemotePermissionPending[] {
    return this.deps.permission.listPending().map((p) => ({
      requestId: p.requestId,
      sessionId: p.sessionId,
      runId: p.runId,
      summary: summarizePermission(p.detail),
      detail: p.detail,
      createdAt: p.createdAt,
    }));
  }

  decidePermission(input: {
    requestId: string;
    decision: RemotePermissionDecision;
    reason?: string;
  }): boolean {
    return this.deps.permission.resolve(input.requestId, input.decision, input.reason);
  }

  listPermissionRules(): RemotePermissionRuleView[] {
    const guard = this.deps.guard;
    if (!guard) return [];
    return guard.listRules().map((rule) => ({
      id: rule.id,
      scope: rule.scope,
      effect: rule.effect,
      toolName: toolNameOf(rule.match?.toolName),
      note: typeof rule.note === 'string' && rule.note.length > 0 ? rule.note : null,
    }));
  }

  async addPermissionRule(input: {
    scope: 'session' | 'project' | 'global';
    effect: 'allow' | 'deny';
    toolName: string;
    sessionId: string | null;
    workspaceRoot: string | null;
  }): Promise<boolean> {
    const guard = this.deps.guard;
    if (!guard) return false;
    if (input.scope === 'session' && input.sessionId === null) return false;
    const projectKey =
      input.scope === 'global' || input.workspaceRoot === null
        ? null
        : deriveProjectKeyId(input.workspaceRoot);
    try {
      await guard.addRule({
        scope: input.scope,
        projectKey,
        sessionId: input.scope === 'session' ? input.sessionId : null,
        match: { toolName: input.toolName },
        effect: input.effect,
        fingerprint: `remote:${input.toolName}`,
        note: '飞书远程创建',
        source: 'remote',
      });
      return true;
    } catch {
      return false;
    }
  }

  async removePermissionRule(id: string): Promise<boolean> {
    const guard = this.deps.guard;
    if (!guard) return false;
    try {
      await guard.removeRule(id);
      return true;
    } catch {
      return false;
    }
  }

  // ── internals ──────────────────────────────────────────────────────

  private async startRun(sessionId: string, text: string): Promise<string> {
    const row = this.deps.runtime.sessionRepo.getById(sessionId);
    if (!row) throw new Error(`E_SESSION_NOT_FOUND: ${sessionId}`);
    const alreadyActive = this.activeRunId(sessionId);
    if (alreadyActive !== null) throw new Error('E_SESSION_BUSY: 该会话已有运行中的任务');

    let acquired = false;
    try {
      this.deps.runtime.pool.acquire(asSessionId(sessionId));
      acquired = true;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'E_POOL_LOCK_HELD' || code === 'E_POOL_CAPACITY') {
        throw new Error(`E_SESSION_LOCKED: 会话被占用（${code}）—— 可能另一端正在运行，请稍后重试`);
      }
      // 其它错误不阻塞（与 desktop send 的容忍策略一致）
    }

    try {
      this.deps.runtime.historyService.appendUserMessage(sessionId, text, this.now(), null);
    } catch {
      // §0.1 hard rule 10：历史落库失败不阻塞 run
    }
    try {
      const seqBefore = this.deps.runtime.eventStore?.lastSeq(sessionId) ?? -1;
      this.deps.runtime.turnCheckpoints?.beginTurn({
        sessionId,
        workspaceRoot: row.workspaceRoot,
        promptAnchorSeq: seqBefore >= 0 ? seqBefore + 1 : -1,
        truncateToSeq: seqBefore,
        inputText: text,
      });
    } catch {
      // §0.1 hard rule 10：回退点失败不阻塞 run
    }

    const handle = await this.deps.runtime.orchestrator.start({
      sessionId,
      trigger: 'user',
      workspaceRoot: row.workspaceRoot,
      history: [{ role: 'user', content: text }],
      purpose: 'execute',
      reflectProjectKey: row.projectKey,
      ...(this.deps.runtime.userId !== undefined
        ? { reflectUserId: this.deps.runtime.userId }
        : {}),
    });
    void handle.done
      .catch(() => undefined)
      .finally(() => {
        if (acquired) {
          try {
            this.deps.runtime.pool.release(asSessionId(sessionId));
          } catch {
            // §0.1 hard rule 10
          }
        }
        void this.drain(sessionId);
      });
    return handle.runId;
  }

  private enqueue(sessionId: string, text: string): void {
    try {
      this.deps.runtime.pendingInputRepo.insert({
        id: `pending-${newUuidV7()}`,
        sessionId,
        text,
        createdAt: this.now(),
      });
    } catch {
      // §0.1 hard rule 10
    }
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) return;
    this.draining.add(sessionId);
    try {
      for (;;) {
        if (this.activeRunId(sessionId) !== null) return;
        const next = this.deps.runtime.pendingInputRepo.listBySession(sessionId)[0];
        if (!next) return;
        this.deps.runtime.pendingInputRepo.remove(next.id);
        try {
          await this.startRun(sessionId, next.text);
        } catch {
          // 派发失败：放回队列，避免用户消息丢失
          this.enqueue(sessionId, next.text);
          return;
        }
      }
    } finally {
      this.draining.delete(sessionId);
    }
  }
}

function toolNameOf(value: string | readonly string[] | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '(any)';
}

function summarizePermission(detail: PermissionDetail): string {
  const args = detail.argsSummary ?? detail.command ?? '';
  const tier = detail.tier ? `[${detail.tier}] ` : '';
  const name = detail.toolName || detail.tool || 'tool';
  return args.length > 0 ? `${tier}${name}: ${args}` : `${tier}${name}`;
}
