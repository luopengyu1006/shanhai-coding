/**
 * Headless permission control channel for `shanhai run --permission-control`.
 * Emits permission.requested and waits for permission.resolve JSON lines on stdin.
 * Timeout / close / malformed decision => deny.
 */
import { createInterface } from 'node:readline';
import type {
  PermissionDecision,
  PermissionDetail,
  ToolExecutionContext,
} from '@shanhai/contracts';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export type PermissionControlEmit = (kind: string, data: unknown) => void;

export interface StdioPermissionBroker {
  request(detail: PermissionDetail, ctx: ToolExecutionContext): Promise<PermissionDecision>;
  /**
   * Wait for the answers of an ``ask_user`` request on the same stdin channel.
   * Returns ``null`` on timeout / channel close so the caller keeps ``awaiting_user``.
   */
  waitForHumanAnswers(
    requestId: string,
    timeoutMs?: number,
  ): Promise<Record<string, string> | null>;
  close(reason?: string): void;
}

interface PendingRequest {
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout> | null;
  /** 本次请求所属的 runId —— 「本次任务允许」必须绑定到具体 run */
  runId: string | null;
}

interface PendingHumanRequest {
  resolve: (answers: Record<string, string> | null) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface StdioPermissionBrokerOptions {
  emit: PermissionControlEmit;
  input?: NodeJS.ReadableStream;
  timeoutMs?: number;
}

export function createStdioPermissionBroker(
  opts: StdioPermissionBrokerOptions,
): StdioPermissionBroker {
  const input = opts.input ?? process.stdin;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pending = new Map<string, PendingRequest>();
  const humanPending = new Map<string, PendingHumanRequest>();
  // Answers may arrive between ``question.asked`` and the caller starting to wait
  // (the run finishes with awaiting_user first) — keep them for the later wait.
  const earlyHumanAnswers = new Map<string, Record<string, string> | null>();
  const rl = createInterface({ input, crlfDelay: Infinity });
  let closed = false;
  let seq = 0;

  const deny = (reason: string): PermissionDecision => ({
    effect: 'deny',
    scope: 'once',
    remembered: false,
    reason,
  });

  const settle = (requestId: string, decision: PermissionDecision): boolean => {
    const entry = pending.get(requestId);
    if (entry === undefined) return false;
    pending.delete(requestId);
    if (entry.timer !== null) clearTimeout(entry.timer);
    try {
      opts.emit('permission.resolved', { requestId, decision });
    } catch {
      /* decision must survive emission failures */
    }
    entry.resolve(decision);
    return true;
  };
  const settleHuman = (requestId: string, answers: Record<string, string> | null): boolean => {
    const entry = humanPending.get(requestId);
    if (entry === undefined) {
      // No waiter yet: remember the outcome so ``waitForHumanAnswers`` resolves at once.
      if (answers !== null && earlyHumanAnswers.size < 32) {
        earlyHumanAnswers.set(requestId, answers);
      }
      return false;
    }
    humanPending.delete(requestId);
    if (entry.timer !== null) clearTimeout(entry.timer);
    try {
      opts.emit('human.resolved', { requestId, answers });
    } catch {
      /* answers must survive emission failures */
    }
    entry.resolve(answers);
    return true;
  };

  const close = (reason = 'permission control channel closed'): void => {
    if (closed) return;
    closed = true;
    for (const requestId of [...pending.keys()]) settle(requestId, deny(reason));
    for (const requestId of [...humanPending.keys()]) settleHuman(requestId, null);
    rl.close();
  };

  rl.on('line', (line: string) => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(raw)) return;
    if (raw['type'] === 'human.resolve') {
      const humanRequestId = raw['requestId'];
      if (typeof humanRequestId !== 'string' || humanRequestId.length === 0) return;
      settleHuman(humanRequestId, normalizeAnswers(raw['answers']));
      return;
    }
    if (raw['type'] === 'human.cancel') {
      // The control plane stopped waiting; keep ``awaiting_user`` and finish the run.
      const humanRequestId = raw['requestId'];
      if (typeof humanRequestId !== 'string' || humanRequestId.length === 0) return;
      settleHuman(humanRequestId, null);
      return;
    }
    if (raw['type'] !== 'permission.resolve') return;
    const requestId = raw['requestId'];
    if (typeof requestId !== 'string' || requestId.length === 0) return;
    settle(
      requestId,
      normalizeDecision(raw['decision'], raw['reason'], pending.get(requestId)?.runId ?? undefined),
    );
  });
  rl.on('close', () => {
    if (closed) return;
    closed = true;
    for (const requestId of [...pending.keys()]) {
      settle(requestId, deny('permission control channel closed'));
    }
    for (const requestId of [...humanPending.keys()]) settleHuman(requestId, null);
  });

  return {
    request(detail, ctx): Promise<PermissionDecision> {
      if (closed) return Promise.resolve(deny('permission control channel is closed'));
      seq += 1;
      const requestId = `perm-${Date.now().toString(36)}-${seq}`;
      return new Promise<PermissionDecision>((resolve) => {
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                settle(requestId, deny('permission request timed out — denied by default'));
              }, timeoutMs)
            : null;
        if (timer !== null && typeof timer.unref === 'function') timer.unref();
        pending.set(requestId, {
          resolve,
          timer,
          runId: typeof ctx?.runId === 'string' && ctx.runId.length > 0 ? ctx.runId : null,
        });
        try {
          opts.emit('permission.requested', {
            requestId,
            runId: ctx.runId,
            sessionId: ctx.sessionId,
            workspaceRoot: ctx.workspaceRoot ?? null,
            toolCallId: ctx.toolCallId,
            detail,
          });
        } catch {
          settle(requestId, deny('failed to emit permission request'));
        }
      });
    },
    waitForHumanAnswers(
      requestId: string,
      humanTimeoutMs?: number,
    ): Promise<Record<string, string> | null> {
      if (closed) return Promise.resolve(null);
      if (requestId.length === 0) return Promise.resolve(null);
      const early = earlyHumanAnswers.get(requestId);
      if (early !== undefined) {
        earlyHumanAnswers.delete(requestId);
        return Promise.resolve(early);
      }
      const waitMs = humanTimeoutMs ?? timeoutMs;
      return new Promise<Record<string, string> | null>((resolve) => {
        const timer =
          waitMs > 0
            ? setTimeout(() => {
                settleHuman(requestId, null);
              }, waitMs)
            : null;
        if (timer !== null && typeof timer.unref === 'function') timer.unref();
        humanPending.set(requestId, { resolve, timer });
      });
    },
    close,
  };
}

function normalizeAnswers(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const answers: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') {
      answers[key] = raw;
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      answers[key] = String(raw);
    }
  }
  return answers;
}

function normalizeDecision(value: unknown, reason: unknown, runId?: string): PermissionDecision {
  const fallbackReason = typeof reason === 'string' && reason.length > 0 ? reason : undefined;
  if (value === 'allow' || value === 'deny') {
    return {
      effect: value,
      scope: 'once',
      remembered: false,
      ...(fallbackReason !== undefined ? { reason: fallbackReason } : {}),
    };
  }
  if (!isRecord(value)) return denyWithReason('invalid permission decision', fallbackReason);
  const effect = value['effect'];
  if (effect !== 'allow' && effect !== 'deny') {
    return denyWithReason('invalid permission effect', fallbackReason);
  }
  const scope = value['scope'];
  const normalizedScope =
    scope === 'session' || scope === 'project' || scope === 'global' || scope === 'run'
      ? scope
      : 'once';
  const remembered = value['remembered'] === true && normalizedScope !== 'once';
  const decisionReason = value['reason'];
  const finalReason =
    typeof decisionReason === 'string' && decisionReason.length > 0
      ? decisionReason
      : fallbackReason;
  // run 级授权只在绑定了 runId 时生效；缺省降级为 once（不放权给未知 run）
  const runScope = normalizedScope === 'run' && typeof runId === 'string' && runId.length > 0;
  return {
    effect,
    scope: runScope ? 'run' : normalizedScope === 'run' ? 'once' : normalizedScope,
    remembered,
    ...(runScope ? { runId: runId as NonNullable<PermissionDecision['runId']> } : {}),
    ...(finalReason !== undefined ? { reason: finalReason } : {}),
  };
}

function denyWithReason(defaultReason: string, override: string | undefined): PermissionDecision {
  return {
    effect: 'deny',
    scope: 'once',
    remembered: false,
    reason: override ?? defaultReason,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
