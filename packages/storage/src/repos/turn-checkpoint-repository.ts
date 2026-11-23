// 一轮输入的回退点持久化（migration 008）
//
// 设计取舍：
//   * 行里保存 pre/post commit（影子 git 的 commit sha）+ 事件锚点 seq；
//     UI 只消费 contracts 的 TurnCheckpointView，不暴露 sha。
//   * 所有写操作同步（better-sqlite3）；上层 TurnCheckpointService 负责
//     「文件 → 事件」两阶段提交的编排与 journal。
//   * 删除会话时由 FK ON DELETE CASCADE 自动清理（migration 008）。

import type { IsoTimestamp, RunId, SessionId, TurnCheckpointStatus } from '@shanhai/contracts';
import { Repository } from './repository.ts';

export interface TurnCheckpointRow {
  id: string;
  session_id: string;
  run_id: string | null;
  project_key: string;
  workspace_root: string;
  pre_commit: string | null;
  pre_tree: string | null;
  post_commit: string | null;
  post_tree: string | null;
  prompt_anchor_seq: number;
  truncate_to_seq: number;
  prompt_message_id: string | null;
  input_preview: string;
  status: string;
  file_count: number;
  error: string | null;
  created_at: string;
  captured_at: string | null;
  finalized_at: string | null;
  /** 'turn' = 一次用户输入；'ask' = ask_user 提问点（方案 B） */
  kind: string;
  /** kind='ask' 时重建 resume payload 所需的 JSON 快照 */
  question_json: string | null;
}

/**
 * 对外实体：在 SQL 行形态之上把 session_id / run_id 收窄成品牌类型，
 * 避免调用方（kernel）在每次传参时再断言。
 */
export interface TurnCheckpoint extends Omit<TurnCheckpointRow, 'session_id' | 'run_id'> {
  session_id: SessionId;
  run_id: RunId | null;
  sessionId: SessionId;
  runId: RunId | null;
}

export interface CreateTurnCheckpointInput {
  id: string;
  sessionId: SessionId;
  runId: RunId | null;
  projectKey: string;
  workspaceRoot: string;
  promptAnchorSeq: number;
  truncateToSeq: number;
  promptMessageId: string | null;
  inputPreview: string;
  createdAt: IsoTimestamp;
}

/**
 * 方案 B：提问点锚点 —— 一次性插入完整行（status 直接 ready）。
 *   * 不做「先 create pending、再 updateCapture、再 updateFinalize」三步，
 *     避免进程中途崩溃留下一条既没有文件快照、又会被 pending 收敛逻辑
 *     误判成 ready 的残缺行；
 *   * post_commit/post_tree 与 pre 相同（提问点自身不产生改动）。
 */
export interface CreateAskAnchorInput {
  id: string;
  sessionId: SessionId;
  runId: RunId | null;
  projectKey: string;
  workspaceRoot: string;
  preCommit: string;
  preTree: string;
  fileCount: number;
  truncateToSeq: number;
  inputPreview: string;
  questionJson: string;
  createdAt: IsoTimestamp;
}

function rowToCheckpoint(row: TurnCheckpointRow): TurnCheckpoint {
  const sessionId = row.session_id as SessionId;
  const runId = row.run_id as RunId | null;
  return {
    ...row,
    session_id: sessionId,
    run_id: runId,
    sessionId,
    runId,
  };
}

export class TurnCheckpointRepository extends Repository {
  create(input: CreateTurnCheckpointInput): TurnCheckpoint {
    this.run(
      `INSERT INTO turn_checkpoint (
        id, session_id, run_id, project_key, workspace_root,
        pre_commit, pre_tree, post_commit, post_tree,
        prompt_anchor_seq, truncate_to_seq, prompt_message_id,
        input_preview, status, file_count, error,
        created_at, captured_at, finalized_at
      ) VALUES (
        $id, $session_id, $run_id, $project_key, $workspace_root,
        NULL, NULL, NULL, NULL,
        $prompt_anchor_seq, $truncate_to_seq, $prompt_message_id,
        $input_preview, 'pending', 0, NULL,
        $created_at, NULL, NULL
      )`,
      {
        $id: input.id,
        $session_id: input.sessionId,
        $run_id: input.runId,
        $project_key: input.projectKey,
        $workspace_root: input.workspaceRoot,
        $prompt_anchor_seq: input.promptAnchorSeq,
        $truncate_to_seq: input.truncateToSeq,
        $prompt_message_id: input.promptMessageId,
        $input_preview: input.inputPreview,
        $created_at: input.createdAt,
      },
    );
    const created = this.getById(input.id);
    if (!created) throw new Error(`turn_checkpoint not found after insert: ${input.id}`);
    return created;
  }

  /** 方案 B：插入提问点锚点（status 直接 ready，pre/post 同快照）。 */
  createAskAnchor(input: CreateAskAnchorInput): TurnCheckpoint {
    this.run(
      `INSERT INTO turn_checkpoint (
        id, session_id, run_id, project_key, workspace_root,
        pre_commit, pre_tree, post_commit, post_tree,
        prompt_anchor_seq, truncate_to_seq, prompt_message_id,
        input_preview, status, file_count, error,
        created_at, captured_at, finalized_at, kind, question_json
      ) VALUES (
        $id, $session_id, $run_id, $project_key, $workspace_root,
        $pre_commit, $pre_tree, $pre_commit, $pre_tree,
        -1, $truncate_to_seq, NULL,
        $input_preview, 'ready', $file_count, NULL,
        $created_at, $created_at, $created_at, 'ask', $question_json
      )`,
      {
        $id: input.id,
        $session_id: input.sessionId,
        $run_id: input.runId,
        $project_key: input.projectKey,
        $workspace_root: input.workspaceRoot,
        $pre_commit: input.preCommit,
        $pre_tree: input.preTree,
        $truncate_to_seq: input.truncateToSeq,
        $input_preview: input.inputPreview,
        $file_count: input.fileCount,
        $created_at: input.createdAt,
        $question_json: input.questionJson,
      },
    );
    const created = this.getById(input.id);
    if (!created) throw new Error(`turn_checkpoint not found after insert: ${input.id}`);
    return created;
  }

  getById(id: string): TurnCheckpoint | null {
    const row = this.get<TurnCheckpointRow>('SELECT * FROM turn_checkpoint WHERE id = $id', {
      $id: id,
    });
    return row ? rowToCheckpoint(row) : null;
  }

  /** 仍存在回退点行的项目 key（用于清理无主的影子仓库目录与 gc） */
  listProjectKeys(): string[] {
    return this.all<{ project_key: string }>(
      `SELECT DISTINCT project_key FROM turn_checkpoint`,
    ).map((row) => row.project_key);
  }

  listBySession(
    sessionId: SessionId,
    opts: { limit?: number; includeInactive?: boolean } = {},
  ): TurnCheckpoint[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
    const sql = opts.includeInactive
      ? `SELECT * FROM turn_checkpoint WHERE session_id = $sid
         ORDER BY created_at DESC LIMIT $limit`
      : `SELECT * FROM turn_checkpoint WHERE session_id = $sid
         AND status NOT IN ('superseded','rolled_back')
         ORDER BY created_at DESC LIMIT $limit`;
    return this.all<TurnCheckpointRow>(sql, { $sid: sessionId, $limit: limit }).map(
      rowToCheckpoint,
    );
  }

  /**
   * 同一项目里、轮次时间窗与 [from, to] 重叠的「其它会话」的轮次。
   *
   * 用途（多会话并发下的归属判定）：
   *   一个会话的轮次窗口内，若另一个会话也在同一项目上开工 → 工作区是「共享」的，
   *   此时 shell 产生的改动无法区分归属（既可能是本会话的构建产物，
   *   也可能是对方的编辑）→ 回退时必须更保守。
   *
   * 时间窗语义：
   *   本会话轮次 [created_at, finalized_at?] 与对方轮次 [created_at', finalized_at'?] 重叠
   *   ⇔ created_at' <= 本轮结束 且 (finalized_at' 为空 或 finalized_at' >= 本轮开始)
   */
  listOverlappingOtherTurns(
    projectKey: string,
    sessionId: SessionId,
    fromIso: string,
    toIso: string,
  ): TurnCheckpoint[] {
    return this.all<TurnCheckpointRow>(
      `SELECT * FROM turn_checkpoint
       WHERE project_key = $pk AND session_id <> $sid
         AND created_at <= $to
         AND (finalized_at IS NULL OR finalized_at >= $from)`,
      { $pk: projectKey, $sid: sessionId, $from: fromIso, $to: toIso },
    ).map(rowToCheckpoint);
  }

  /** 该会话最近一条成功建立文件锚点的回退点（用于 base 树定位） */
  latestWithFiles(sessionId: SessionId): TurnCheckpoint | null {
    const row = this.get<TurnCheckpointRow>(
      `SELECT * FROM turn_checkpoint
       WHERE session_id = $sid AND post_commit IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      { $sid: sessionId },
    );
    return row ? rowToCheckpoint(row) : null;
  }

  /** 目标点之后（含目标）所有具备 pre/post 锚点的轮次，用于计算归属文件集合 */
  listTurnsAtOrAfter(sessionId: SessionId, createdAt: string): TurnCheckpoint[] {
    return this.all<TurnCheckpointRow>(
      `SELECT * FROM turn_checkpoint
       WHERE session_id = $sid AND created_at >= $at
       ORDER BY created_at ASC`,
      { $sid: sessionId, $at: createdAt },
    ).map(rowToCheckpoint);
  }

  updateCapture(
    id: string,
    input: {
      preCommit: string;
      preTree: string;
      fileCount: number;
      capturedAt: IsoTimestamp;
      runId?: RunId | null;
    },
  ): void {
    // 注意：捕获完成不等于本轮结束 —— status 保持 pending，
    // 由 finalizeTurn 落到 ready / partial。这样崩溃重启时才能识别
    // 「有 pre 无 post」的不完整快照（否则会被误标为 ready）。
    this.run(
      `UPDATE turn_checkpoint
       SET pre_commit = $pre_commit, pre_tree = $pre_tree,
           run_id = COALESCE($run_id, run_id),
           file_count = $file_count, captured_at = $captured_at,
           error = NULL
       WHERE id = $id`,
      {
        $id: id,
        $pre_commit: input.preCommit,
        $pre_tree: input.preTree,
        $run_id: input.runId ?? null,
        $file_count: input.fileCount,
        $captured_at: input.capturedAt,
      },
    );
  }

  updateFinalize(
    id: string,
    input: {
      postCommit: string | null;
      postTree: string | null;
      status: TurnCheckpointStatus;
      finalizedAt: IsoTimestamp;
      error?: string | null;
    },
  ): void {
    this.run(
      `UPDATE turn_checkpoint
       SET post_commit = $post_commit, post_tree = $post_tree,
           status = $status, finalized_at = $finalized_at, error = $error
       WHERE id = $id`,
      {
        $id: id,
        $post_commit: input.postCommit,
        $post_tree: input.postTree,
        $status: input.status,
        $finalized_at: input.finalizedAt,
        $error: input.error ?? null,
      },
    );
  }

  /** 本轮实际改动文件数（用于 UI 时间线展示） */
  setFileCount(id: string, fileCount: number): void {
    this.run('UPDATE turn_checkpoint SET file_count = $n WHERE id = $id', {
      $id: id,
      $n: Math.max(0, fileCount),
    });
  }

  setStatus(id: string, status: TurnCheckpointStatus, error?: string | null): void {
    this.run('UPDATE turn_checkpoint SET status = $status, error = $error WHERE id = $id', {
      $id: id,
      $status: status,
      $error: error ?? null,
    });
  }

  /** 回退完成后：目标点标 rolled_back，之后的所有点标 superseded（行保留） */
  markRolledBack(sessionId: SessionId, checkpointId: string, createdAt: string): void {
    this.db.transaction(() => {
      this.run('UPDATE turn_checkpoint SET status = $status WHERE id = $id', {
        $id: checkpointId,
        $status: 'rolled_back',
      });
      this.run(
        `UPDATE turn_checkpoint
         SET status = 'superseded'
         WHERE session_id = $sid AND created_at > $at
           AND status NOT IN ('superseded','rolled_back')`,
        { $sid: sessionId, $at: createdAt },
      );
    })();
  }

  /**
   * 方案 B：回退到提问点后，只把目标之后的回退点标 superseded，
   *   **目标行保持 ready** —— 用户可能在重新作答后又想回到同一个提问点。
   */
  supersedeAfter(sessionId: SessionId, createdAt: string, exceptId: string): number {
    return this.run(
      `UPDATE turn_checkpoint
       SET status = 'superseded'
       WHERE session_id = $sid AND created_at > $at AND id <> $except
         AND status NOT IN ('superseded','rolled_back')`,
      { $sid: sessionId, $at: createdAt, $except: exceptId },
    ).changes;
  }

  /**
   * 进程重启时收敛残留的 pending 行（启动时调用）。
   *   - 有 pre 无 post → partial（文件快照不完整，提示词仍可回退）
   *   - 无 pre → ready（本轮没有写过文件，仅提示词回退）
   * 新进程启动后不可能还有真正运行中的轮次，因此该操作是安全的。
   */
  markStalePendingAsInterrupted(at: IsoTimestamp): number {
    return this.run(
      `UPDATE turn_checkpoint
       SET status = CASE WHEN pre_commit IS NULL THEN 'ready' ELSE 'partial' END,
           error = 'app_interrupted_before_finalize',
           finalized_at = $at
       WHERE status = 'pending' AND kind = 'turn'`,
      { $at: at },
    ).changes;
  }

  /**
   * §checkpoint-settle：取该会话最新的 pending 行。
   *   finalizeTurn 在内存 active 丢失（跨实例 / 并发 / 进程重启）时用它兜底，
   *   避免回退点永久停在「准备中」。
   */
  findLatestPending(sessionId: SessionId): TurnCheckpoint | null {
    const row = this.get<TurnCheckpointRow>(
      `SELECT * FROM turn_checkpoint
       WHERE session_id = $sid AND status = 'pending' AND kind = 'turn'
       ORDER BY created_at DESC LIMIT 1`,
      { $sid: sessionId },
    );
    return row ? rowToCheckpoint(row) : null;
  }

  /**
   * §checkpoint-settle：收敛该会话所有残留 pending（排除仍活跃的那条）。
   *   与 markStalePendingAsInterrupted 同一收敛规则，但只作用于单个会话，
   *   可在每次 run 结束后调用（幂等、开销极小）。
   */
  settlePendingBySession(sessionId: SessionId, excludeId: string, at: IsoTimestamp): number {
    return this.run(
      `UPDATE turn_checkpoint
       SET status = CASE WHEN pre_commit IS NULL THEN 'ready' ELSE 'partial' END,
           error = 'app_interrupted_before_finalize',
           finalized_at = $at
       WHERE session_id = $sid AND status = 'pending' AND kind = 'turn' AND id <> $exclude`,
      { $sid: sessionId, $exclude: excludeId, $at: at },
    ).changes;
  }

  /** 删除会话时的显式清理（FK CASCADE 之外的兜底；幂等） */
  deleteBySession(sessionId: SessionId): number {
    return this.run('DELETE FROM turn_checkpoint WHERE session_id = $sid', {
      $sid: sessionId,
    }).changes;
  }

  /** 磁盘占用审计：返回本会话所有行数（软删除的行也算，对象仍被 ref 引用） */
  countBySession(sessionId: SessionId): number {
    const row = this.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM turn_checkpoint WHERE session_id = $sid',
      { $sid: sessionId },
    );
    return row?.n ?? 0;
  }
}
