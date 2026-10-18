// SPEC §human-input §multi-session / §cross-restart-recovery —
//   HumanInputPendingRepository（human_input_pending 表 CRUD）
//
//   字段（migration 007 init schema）：
//     request_id        TEXT PRIMARY KEY
//     session_id        TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE
//     run_id            TEXT NOT NULL
//     tool_call_id      TEXT NOT NULL
//     llm_tool_call_id  TEXT NOT NULL
//     questions_json    TEXT NOT NULL
//     message_log_json  TEXT NOT NULL
//     created_at        TEXT NOT NULL
//     timeout_at        TEXT
//
//   §3.2 DI：与 SessionRepository / HumanInputResumeStore 同型 —— 走 this.db
//   直接 prepare/run，§0.1 hard rule 10 吞错返 ok=false 给 caller 决策。

import type {
  HumanInputQuestion,
  HumanInputRequestId,
  IsoTimestamp,
  RunId,
  SessionId,
  ToolCallId,
} from '@shanhai/contracts';
import { asHumanInputRequestId, asRunId } from '@shanhai/contracts';
import { Repository } from './repository.ts';

// §3.2 分层：HumanInputBridge 层用自有类型 + 自己的 repo 域；这里 row 用
//   SQLite 列名，Record 用 brands。
export interface HumanInputPendingRow {
  request_id: string;
  session_id: string;
  run_id: string;
  tool_call_id: string;
  llm_tool_call_id: string;
  questions_json: string;
  message_log_json: string;
  created_at: string;
  timeout_at: string | null;
}

export interface HumanInputPendingRecord {
  requestId: HumanInputRequestId;
  sessionId: SessionId;
  runId: RunId;
  toolCallId: ToolCallId;
  llmToolCallId: string;
  questions: readonly HumanInputQuestion[];
  messageLog: readonly unknown[]; // LlmMessage[] —— 跨 package 序列化用 unknown 兜底
  createdAt: IsoTimestamp;
  timeoutAt: IsoTimestamp | null;
}

function rowToRecord(row: HumanInputPendingRow): HumanInputPendingRecord {
  return {
    requestId: asHumanInputRequestId(row.request_id),
    sessionId: row.session_id as SessionId,
    runId: asRunId(row.run_id),
    toolCallId: row.tool_call_id as ToolCallId,
    llmToolCallId: row.llm_tool_call_id,
    questions: JSON.parse(row.questions_json) as HumanInputQuestion[],
    messageLog: JSON.parse(row.message_log_json) as unknown[],
    createdAt: row.created_at as IsoTimestamp,
    timeoutAt: row.timeout_at === null ? null : (row.timeout_at as IsoTimestamp),
  };
}

/** bridge.request() 输入契约（跨进程 lookup key 由 caller 生成；这里再封一层）。 */
export interface CreateHumanInputPendingInput {
  requestId: HumanInputRequestId;
  sessionId: SessionId;
  runId: RunId;
  toolCallId: ToolCallId;
  llmToolCallId: string;
  questions: readonly HumanInputQuestion[];
  messageLog: readonly unknown[];
  createdAt: IsoTimestamp;
  /** 5min 后过期；不传 = 不超时。 */
  timeoutAt?: IsoTimestamp;
}

export class HumanInputPendingRepository extends Repository {
  /**
   * 插入一条 pending 请求。
   *   * 同 request_id 已存在 → 覆盖（idempotent；同 request 反复写仍 OK）。
   *   * §0.1 硬规则 10：失败不抛，返 ok=false。
   */
  create(input: CreateHumanInputPendingInput): { ok: boolean } {
    try {
      this.run(
        `INSERT OR REPLACE INTO human_input_pending
         (request_id, session_id, run_id, tool_call_id, llm_tool_call_id,
          questions_json, message_log_json, created_at, timeout_at)
         VALUES ($rid, $sid, $rid_run, $tcid, $llm_tcid,
                 $q, $ml, $created, $timeout)`,
        {
          $rid: input.requestId,
          $sid: input.sessionId,
          $rid_run: input.runId,
          $tcid: input.toolCallId,
          $llm_tcid: input.llmToolCallId,
          $q: JSON.stringify(input.questions),
          $ml: JSON.stringify(input.messageLog),
          $created: input.createdAt,
          $timeout: input.timeoutAt ?? null,
        },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /** 按 requestId 查（bridge.submit/cancel 的 lookup 主路径）。 */
  getById(requestId: HumanInputRequestId): HumanInputPendingRecord | null {
    const row = this.get<HumanInputPendingRow>(
      'SELECT * FROM human_input_pending WHERE request_id = $rid',
      { $rid: requestId },
    );
    return row ? rowToRecord(row) : null;
  }

  /**
   * 列出仍挂起的请求（session 维度可选）。
   *   * sessionId 不传：跨 session 全列出（process bootstrap + renderer 启动恢复用）
   *   * sessionId 传：仅该 session（runtime 内部 / debug / console）
   */
  list(opts?: { sessionId?: SessionId; limit?: number }): HumanInputPendingRecord[] {
    const limit = opts?.limit ?? 100;
    const params: Record<string, unknown> = { $limit: limit };
    const where: string[] = [];
    if (opts?.sessionId !== undefined) {
      where.push('session_id = $sid');
      params['$sid'] = opts.sessionId;
    }
    const sql = `SELECT * FROM human_input_pending${
      where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
    } ORDER BY created_at ASC LIMIT $limit`;
    const rows = this.all<HumanInputPendingRow>(sql, params);
    return rows.map(rowToRecord);
  }

  /** 按 request_id 物理删除（submit / cancel 共用）。 */
  delete(requestId: HumanInputRequestId): { ok: boolean } {
    try {
      const changes = this.run('DELETE FROM human_input_pending WHERE request_id = $rid', {
        $rid: requestId,
      }).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 更新 message_log_json —— bridge.updateMessageLogForRequest 用。
   *   * §0.4 fail-loud 假设：被调方一定已存在 row（forwardRequestPermission
   *     在 request() 之后立刻 fire-and-forget）；changes === 0 视为漏写记 warn。
   *   * §0.1 hard rule 10：失败不抛，返 ok=false。
   */
  updateMessageLog(requestId: HumanInputRequestId, messageLog: readonly unknown[]): { ok: boolean } {
    try {
      const changes = this.run(
        'UPDATE human_input_pending SET message_log_json = $ml WHERE request_id = $rid',
        { $rid: requestId, $ml: JSON.stringify(messageLog) },
      ).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 更新 llm_tool_call_id —— bridge 时机 2：在 orchestrator 拿到 LLM 的 c.id 后
   *   立刻把 row 内的 llm_tool_call_id 改成 LLM 真值，让 resumeHuman 直接命中。
   */
  updateLlmToolCallId(
    requestId: HumanInputRequestId,
    llmToolCallId: string,
  ): { ok: boolean } {
    try {
      const changes = this.run(
        'UPDATE human_input_pending SET llm_tool_call_id = $llm WHERE request_id = $rid',
        { $rid: requestId, $llm: llmToolCallId },
      ).changes;
      return { ok: changes > 0 };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 防御性扫：删所有 timeout_at < nowMs 的行。
   *   * process bootstrap / catch-up 路径调一次（防止上次进程 timeout 之前已
   *     过期的 row 残留）。
   *   * 不主动 commit（依赖 caller 事务边界）。
   *   * 返 ok 即可，rows 数不返（caller 通常不需要）。
   */
  sweepExpired(nowMs: number): { ok: boolean } {
    try {
      const nowIso = new Date(nowMs).toISOString();
      this.run(
        `DELETE FROM human_input_pending WHERE timeout_at IS NOT NULL AND timeout_at < $now`,
        { $now: nowIso },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }
}
