// §human-input-bridge：内存版实现。进程内 Map 持有 pending request 的 resolver，
//   submit() / cancel() 时 match by requestId 把对应 Promise resolve 掉。
//
// 设计要点：
//   1. request() 同步返回 requestId + wait Promise。Orchestrator 的 ctx.requestPermission
//      await wait → runLoop 自然挂起；不会写 run.completed（见 orchestrator.ts suspend 分支）。
//   2. wait 永远 resolve，不会 reject —— 超时 / 取消用 ok:false 的 payload 表达（runLoop
//      据此决定走 timeout/cancel 分支；§human-input.ts HumanInputResult 三种形态对齐）。
//   3. submit() 幂等：重复提交同 requestId 只生效第一次（避免 UI 双击 / IPC 重发）。
//   4. listPending() 给 IPC 启动时推 UI 一份待答清单；新进 process 接管老进程遗留的挂起
//      请求由 SQLite-backed HumanInputBridgeResumeStore 负责（本期不实现）。
//
// 单元测试覆盖：submit 成功 / cancel / timeout / 幂等 / 列表 / 错配 session。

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

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 分钟；超过即让 LLM 走收尾分支

interface PendingRecord {
  requestId: HumanInputRequestId;
  sessionId: SessionId;
  runId: RunId;
  toolCallId: ToolCallId;
  questions: readonly HumanInputQuestion[];
  createdAt: IsoTimestamp;
  resolve: (r: HumanInputResult) => void;
  settled: boolean;
  timer: NodeJS.Timeout | null;
}

export class InMemoryHumanInputBridge implements HumanInputBridge {
  private readonly pending = new Map<HumanInputRequestId, PendingRecord>();

  request(input: {
    sessionId: SessionId;
    runId: RunId;
    toolCallId: ToolCallId;
    questions: readonly HumanInputQuestion[];
    timeoutMs?: number;
  }): { requestId: HumanInputRequestId; wait: Promise<HumanInputResult> } {
    const requestId = makeRequestId();
    const record: PendingRecord = {
      requestId,
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      questions: input.questions,
      createdAt: new Date().toISOString() as IsoTimestamp,
      resolve: () => undefined,
      settled: false,
      timer: null,
    };

    const wait = new Promise<HumanInputResult>((resolve) => {
      record.resolve = resolve;
    });

    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    record.timer = setTimeout(() => {
      if (record.settled) return;
      record.settled = true;
      this.pending.delete(requestId);
      record.resolve({
        ok: false,
        timeout: true,
        error: `ask_user 超时（${timeoutMs}ms 未收到回答）`,
      });
    }, timeoutMs);

    this.pending.set(requestId, record);

    return { requestId, wait };
  }

  submit(input: {
    requestId: HumanInputRequestId;
    answers: Record<string, string>;
    custom?: Record<string, string>;
  }): boolean {
    const rec = this.pending.get(input.requestId);
    if (!rec || rec.settled) return false;
    rec.settled = true;
    if (rec.timer) clearTimeout(rec.timer);
    this.pending.delete(input.requestId);
    rec.resolve({
      ok: true,
      answers: input.answers,
      ...(input.custom === undefined ? {} : { custom: input.custom }),
      submittedAt: new Date().toISOString() as IsoTimestamp,
    });
    return true;
  }

  cancel(input: { requestId: HumanInputRequestId; reason?: string }): boolean {
    const rec = this.pending.get(input.requestId);
    if (!rec || rec.settled) return false;
    rec.settled = true;
    if (rec.timer) clearTimeout(rec.timer);
    this.pending.delete(input.requestId);
    rec.resolve({
      ok: false,
      cancelled: true,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    return true;
  }

  listPending(sessionId?: SessionId): ReadonlyArray<HumanInputPending> {
    const out: HumanInputPending[] = [];
    for (const rec of this.pending.values()) {
      if (sessionId !== undefined && rec.sessionId !== sessionId) continue;
      out.push({
        requestId: rec.requestId,
        sessionId: rec.sessionId,
        runId: rec.runId,
        toolCallId: rec.toolCallId,
        questions: rec.questions,
        createdAt: rec.createdAt,
      });
    }
    return out;
  }

  /**
   * 进程退出 / dispose 时的清理入口：把所有挂起请求都 cancel 掉，避免 await wait 的代码
   *   永久挂着。单测用不到；runtime bootstrap 钩到 process.on('exit')。
   */
  cancelAll(reason = 'bridge disposed'): void {
    const ids = [...this.pending.keys()];
    for (const id of ids) this.cancel({ requestId: id, reason });
  }
}

function makeRequestId(): HumanInputRequestId {
  // 形如 `h-<base36 ts>-<rand>`；不参与持久化排序，仅做匹配 key
  return `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` as HumanInputRequestId;
}
