// TurnCheckpointService — 「一键回退到某次输入之前」
//
// 设计（与 SPEC §11.5 的通用 checkpoint 并行、互不替代）：
//   * 一轮用户输入 = 一个回退点；
//   * 文件快照懒捕获：发送消息时不扫描磁盘，只在「本轮第一次写操作之前」捕获，
//     只读轮次零文件快照成本（性能优先）；
//   * 捕获 / post 捕获使用「会话级 index」，多会话并行时归属不互相污染；
//   * 回退 = 精确归属 + 三方合并：只撤销本会话在目标点之后的改动，
//     其他会话之后的改动会被保留；同区域冲突则拒绝执行（绝不静默覆盖）；
//   * 提示词回退 = 截断 session_event 到该条用户输入之前；
//   * 崩溃恢复 = journal（applying / files_done 两阶段）+ 启动时自动回到安全快照。
//
// 失败语义（§0.4）：所有错误都带稳定 code，IPC 层映射成用户可读文案。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  CheckpointAskQuestionView,
  CheckpointFileAction,
  CheckpointPlanFile,
  CheckpointPlanView,
  CheckpointRollbackView,
  HumanInputQuestion,
  IsoTimestamp,
  LlmMessage,
  PermissionTier,
  RunId,
  SessionId,
  ToolCallId,
  TurnCheckpointKind,
  TurnCheckpointStatus,
  TurnCheckpointView,
} from '@shanhai/contracts';
import { deriveProjectKeyId, normalizeWorkspaceRoot } from '@shanhai/contracts/utils/project-key';
import { TurnSnapshotStore } from '@shanhai/guard';
import type {
  EventStore,
  SessionRepository,
  TurnCheckpoint,
  TurnCheckpointRepository,
} from '@shanhai/storage';

export class CheckpointError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CheckpointError';
    this.code = code;
    this.details = details;
  }
}

export interface TurnCheckpointServiceOptions {
  dataDir: string;
  repo: TurnCheckpointRepository;
  events: EventStore;
  sessions: SessionRepository;
  // 方案 A：回退会截断事件流，旧 prompt transcript 必须同步清掉；
  //   未注入时跳过（旧测试 / 最小启动向后兼容）。
  transcript?: { clear(sessionId: SessionId): { ok: boolean } };
  git?: TurnSnapshotStore;
  now?: () => number;
  idFactory?: () => string;
  logger?: (line: string) => void;
}

export interface BeginTurnInput {
  sessionId: SessionId;
  workspaceRoot: string;
  /** 本轮 user message 落库后的 seq；未知 = -1 */
  promptAnchorSeq: number;
  /** 回退时截断到的 seq；未知 = -1（仅文件回退） */
  truncateToSeq: number;
  inputText: string;
  runId?: RunId | null;
}

export interface BeforeWriteInput {
  sessionId: SessionId;
  runId: RunId;
  workspaceRoot: string;
  toolName: string;
  permission: PermissionTier;
  args: unknown;
}

export interface FinalizeTurnInput {
  sessionId: SessionId;
  runId: RunId;
  workspaceRoot: string;
}

/**
 * 方案 B：ask_user 挂起时落一条 kind='ask' 的回退点。
 *   pre 快照 = **提问时刻**的工作区（已包含提问之前本轮的写入）。
 */
export interface RecordAskAnchorInput {
  sessionId: SessionId;
  runId: RunId;
  workspaceRoot: string;
  requestId: string;
  /** kernel 内部追踪 id（tool.call.* 事件用的） */
  toolCallId: ToolCallId;
  /** LLM 给的 tool_call.id（resume 时 role:'tool' 必须用它） */
  llmToolCallId: string;
  questions: readonly HumanInputQuestion[];
  /** 挂起时刻的 messageLog（末尾含 ask_user 占位 tool 结果） */
  messageLog: readonly LlmMessage[];
  /** 挂起时刻 events.lastSeq —— question.asked 不落库，只能此刻取 */
  seqAtSuspend: number;
}

/** question_json 的形态：重建 resume payload 所需的一切 */
export interface AskAnchorSnapshot {
  requestId: string;
  runId: RunId;
  pendingToolCallId: string;
  llmToolCallId: string;
  questions: HumanInputQuestion[];
  messageLog: LlmMessage[];
}

export interface TurnSnapshotBarrier {
  beforeWrite(input: BeforeWriteInput): Promise<{ ok: true } | { ok: false; message: string }>;
}

interface ActiveTurn {
  id: string;
  sessionId: SessionId;
  runId: RunId | null;
  workspaceRoot: string;
  promptAnchorSeq: number;
  truncateToSeq: number;
  preview: string;
  captured: boolean;
  capturePromise: Promise<void> | null;
  preCommit: string | null;
  preTree: string | null;
  fileCount: number;
  writtenPaths: Set<string>;
  opaqueWrite: boolean;
  failed: boolean;
  error: string | null;
}

interface JournalRecord {
  checkpointId: string;
  sessionId: SessionId;
  workspaceRoot: string;
  projectKey: string;
  phase: 'applying' | 'files_done';
  safetyCommit: string | null;
  truncateToSeq: number;
  startedAt: string;
}

const PREVIEW_LEN = 160;
const WRITE_PERMISSIONS: ReadonlySet<PermissionTier> = new Set(['write', 'destructive', 'execute']);

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export class TurnCheckpointService {
  private readonly repo: TurnCheckpointRepository;
  private readonly events: EventStore;
  private readonly sessions: SessionRepository;
  private readonly transcript: { clear(sessionId: SessionId): { ok: boolean } } | undefined;
  private readonly git: TurnSnapshotStore;
  private readonly storageDir: string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly logger: (line: string) => void;
  private readonly active = new Map<SessionId, ActiveTurn>();
  private readonly workspaceLocks = new Map<string, Mutex>();

  readonly barrier: TurnSnapshotBarrier = {
    beforeWrite: (input) => this.beforeWrite(input),
  };

  constructor(opts: TurnCheckpointServiceOptions) {
    this.repo = opts.repo;
    this.events = opts.events;
    this.sessions = opts.sessions;
    this.transcript = opts.transcript;
    this.now = opts.now ?? (() => Date.now());
    this.idFactory = opts.idFactory ?? (() => globalThis.crypto.randomUUID());
    this.logger = opts.logger ?? (() => undefined);
    this.storageDir = path.join(opts.dataDir, 'checkpoints');
    this.git =
      opts.git ??
      new TurnSnapshotStore({
        storageDir: this.storageDir,
        logger: this.logger,
      });
  }

  // ─── 1. 生命周期：一轮开始 / 结束 ─────────────────────────

  /**
   * 在 user message 落库后调用。
   *   truncateToSeq = 该 user message 落库之前的 lastSeq。
   */
  beginTurn(input: BeginTurnInput): string {
    const previous = this.active.get(input.sessionId);
    if (previous) {
      // 正常情况下不会发生（同一会话串行）；保守地收敛上一条：
      //   * 已捕获 pre → partial（post 缺失时回退分析会退化为全量差异，不会漏文件）
      //   * 未捕获 → ready（没有写操作，仅提示词回退）
      this.repo.updateFinalize(previous.id, {
        postCommit: null,
        postTree: null,
        status: previous.captured ? 'partial' : 'ready',
        finalizedAt: this.isoNow(),
        error: 'superseded_by_new_turn',
      });
      this.active.delete(input.sessionId);
    }
    const id = this.idFactory();
    try {
      this.repo.create({
        id,
        sessionId: input.sessionId,
        runId: input.runId ?? null,
        projectKey: deriveProjectKeyId(input.workspaceRoot),
        workspaceRoot: input.workspaceRoot,
        promptAnchorSeq: input.promptAnchorSeq,
        truncateToSeq: input.truncateToSeq,
        promptMessageId: null,
        inputPreview: makePreview(input.inputText),
        createdAt: this.isoNow(),
      });
    } catch (e) {
      // 登记失败不阻塞发送（提示词回退不可用），但必须留痕
      this.logger(`[turn-checkpoint] beginTurn failed: ${(e as Error).message}`);
      throw e;
    }
    this.active.set(input.sessionId, {
      id,
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      workspaceRoot: input.workspaceRoot,
      promptAnchorSeq: input.promptAnchorSeq,
      truncateToSeq: input.truncateToSeq,
      preview: makePreview(input.inputText),
      captured: false,
      capturePromise: null,
      preCommit: null,
      preTree: null,
      fileCount: 0,
      writtenPaths: new Set(),
      opaqueWrite: false,
      failed: false,
      error: null,
    });
    return id;
  }

  /** run 未能启动 / 被拒绝时调用，避免留下永远 pending 的行 */
  abortTurn(sessionId: SessionId, reason: string): void {
    const active = this.active.get(sessionId);
    if (!active) {
      // §checkpoint-settle：同 finalizeTurn 的兜底 —— 内存里没有也要把行收掉。
      const pending = this.repo.findLatestPending(sessionId);
      if (!pending) return;
      this.repo.updateFinalize(pending.id, {
        postCommit: pending.pre_commit,
        postTree: pending.pre_tree,
        status: 'ready',
        finalizedAt: this.isoNow(),
        error: reason,
      });
      return;
    }
    // start 失败发生在任何工具执行之前：文件状态未变，post = pre。
    // 无论是否捕获过 pre，都可以安全地做提示词回退。
    this.repo.updateFinalize(active.id, {
      postCommit: active.preCommit,
      postTree: active.preTree,
      status: 'ready',
      finalizedAt: this.isoNow(),
      error: reason,
    });
    this.active.delete(sessionId);
  }

  /**
   * §checkpoint-settle：收敛该会话所有残留 pending（排除仍在内存里活跃的那条）。
   *   每次 run 结束后调用一次，作为「某条链路忘了收尾」的兜底。
   *   幂等：没有残留行时返回 0。
   */
  settlePending(sessionId: SessionId): number {
    const activeId = this.active.get(sessionId)?.id ?? '';
    const settled = this.repo.settlePendingBySession(sessionId, activeId, this.isoNow());
    if (settled > 0) {
      this.logger(
        `[turn-checkpoint] settled ${settled} orphan pending checkpoint(s) for ${sessionId}`,
      );
    }
    return settled;
  }

  /**
   * 启动期后台维护（调用方 fire-and-forget，不阻塞启动）：
   *   * 删除 turn_checkpoint 里已无任何回退点的影子仓库（孤儿目录）；
   *   * 对仍在用的影子仓库做显式 gc（`gc.auto=0` 关闭了自动回收，
   *     删会话只删 ref，松散对象会一直占盘）。
   */
  async maintainStorage(): Promise<void> {
    try {
      const keys = this.repo.listProjectKeys();
      const removed = await this.git.pruneOrphanRepos(keys);
      if (removed.length > 0) {
        this.logger(`[turn-checkpoint] pruned ${removed.length} orphan snapshot repo(s)`);
      }
      for (const key of keys) {
        await this.git.gcProject(key);
      }
    } catch (e) {
      this.logger(`[turn-checkpoint] storage maintenance failed: ${(e as Error).message}`);
    }
  }

  // ─── 1.5 方案 B：提问点锚点 ───────────────────────────────

  /**
   * ask_user 挂起时调用：把「提问那一刻」整体落成一个可回退点。
   *   * 快照包含提问之前本轮已经写入的文件 → 回退到该点不会撤销它们；
   *   * truncate_to_seq 取挂起时的 lastSeq（question.asked 不落 session_event）；
   *   * question_json 存 messageLog 等，用于回退后重建 resume payload 重新发问。
   *   * 失败只记日志并返回 null —— 不能因为「备份失败」阻塞用户看到问题卡片。
   */
  async recordAskAnchor(input: RecordAskAnchorInput): Promise<string | null> {
    if (!input.workspaceRoot) {
      this.logger('[turn-checkpoint] ask anchor skipped: empty workspaceRoot');
      return null;
    }
    const id = this.idFactory();
    try {
      if (!(await this.git.isAvailable())) {
        this.logger('[turn-checkpoint] ask anchor skipped: git unavailable');
        return null;
      }
      const snap = await this.git.capture(input.workspaceRoot, {
        message: `ask anchor ${id}`,
        sessionId: input.sessionId,
        checkpointId: id,
        // 共享 pre 索引：复用 stat 缓存（提问点只做全量快照，不写会话增量索引）
        indexKey: 'pre',
      });
      const snapshot: AskAnchorSnapshot = {
        requestId: input.requestId,
        runId: input.runId,
        pendingToolCallId: input.toolCallId,
        llmToolCallId: input.llmToolCallId,
        questions: [...input.questions],
        messageLog: [...input.messageLog],
      };
      this.repo.createAskAnchor({
        id,
        sessionId: input.sessionId,
        runId: input.runId,
        projectKey: deriveProjectKeyId(input.workspaceRoot),
        workspaceRoot: input.workspaceRoot,
        preCommit: snap.commit,
        preTree: snap.tree,
        // file_count 语义是「本轮回退会影响多少文件」；提问点自身不改文件，
        //   不能把工作区文件总数（snap.fileCount）当受影响数展示给用户。
        fileCount: 0,
        truncateToSeq: Math.max(0, input.seqAtSuspend),
        inputPreview: makePreview(
          `提问：${input.questions[0]?.question ?? input.questions[0]?.header ?? ''}`,
        ),
        questionJson: JSON.stringify(snapshot),
        createdAt: this.isoNow(),
      });
      this.logger(`[turn-checkpoint] ask anchor ${id} captured (${snap.fileCount} files)`);
      return id;
    } catch (e) {
      this.logger(`[turn-checkpoint] ask anchor failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** 回退到提问点后，取回重建 resume payload 所需的快照（损坏 / 缺失 → null） */
  loadAskAnchorPayload(sessionId: SessionId, checkpointId: string): AskAnchorSnapshot | null {
    const cp = this.repo.getById(checkpointId);
    if (!cp || cp.session_id !== sessionId || cp.kind !== 'ask') return null;
    if (!cp.question_json) return null;
    try {
      return JSON.parse(cp.question_json) as AskAnchorSnapshot;
    } catch {
      this.logger(`[turn-checkpoint] corrupt question_json on ${checkpointId}`);
      return null;
    }
  }

  /**
   * run 结束（成功 / 失败 / 中断都会调用）：
   *   - 未发生写操作 → prompt-only 回退点；
   *   - 发生了写操作 → 增量 post 树（精确归属本轮改动）。
   */
  async finalizeTurn(input: FinalizeTurnInput): Promise<void> {
    const active = this.active.get(input.sessionId);
    if (!active) {
      // §checkpoint-settle：内存 active 丢失（跨实例 / 并发 / 进程重启）时，
      //   按 session 收敛最新 pending 行 —— 否则该行永远停在「准备中」。
      const pending = this.repo.findLatestPending(input.sessionId);
      if (!pending) return;
      this.repo.updateFinalize(pending.id, {
        postCommit: pending.post_commit,
        postTree: pending.post_tree,
        status: pending.captured_at === null ? 'ready' : 'partial',
        finalizedAt: this.isoNow(),
        error: 'settled_without_active_state',
      });
      this.logger(`[turn-checkpoint] finalized orphan pending ${pending.id}`);
      return;
    }
    this.active.delete(input.sessionId);
    if (active.capturePromise) {
      try {
        await active.capturePromise;
      } catch {
        /* 错误已记录在 active / 行内 */
      }
    }
    if (active.failed || !active.captured) {
      this.repo.updateFinalize(active.id, {
        postCommit: null,
        postTree: null,
        status: active.failed ? 'failed' : 'ready',
        finalizedAt: this.isoNow(),
        error: active.error,
      });
      return;
    }
    try {
      // 不透明写入（execute / 无法解析路径）：用 diff 求出真实改动路径，
      //   避免每轮都全量 `git add -A` 扫穿工作区。
      let paths: string[] | undefined;
      if (active.opaqueWrite) {
        if (active.preCommit) {
          const changed = await this.git.changedPaths(
            active.workspaceRoot,
            active.preCommit,
            active.sessionId,
          );
          // 空集合退回全量：增量 add 空路径不会更新 index，写出的树会缺文件
          paths = changed.length > 0 ? changed : undefined;
        }
      } else if (active.writtenPaths.size > 0) {
        paths = [...active.writtenPaths];
      }
      const post = await this.git.capture(active.workspaceRoot, {
        message: `turn post ${active.id}`,
        ...(paths ? { paths } : {}),
        parent: active.preCommit,
        sessionId: active.sessionId,
        checkpointId: `${active.id}-post`,
        indexKey: active.sessionId,
      });
      let changed = active.fileCount;
      if (active.preTree) {
        const diff = await this.git.diffTrees(active.preTree, post.tree, active.workspaceRoot);
        changed = diff.length;
      }
      this.repo.updateFinalize(active.id, {
        postCommit: post.commit,
        postTree: post.tree,
        status: 'ready',
        finalizedAt: this.isoNow(),
        error: null,
      });
      this.repo.setFileCount(active.id, changed);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      this.logger(`[turn-checkpoint] finalize failed (${active.id}): ${msg}`);
      this.repo.updateFinalize(active.id, {
        postCommit: null,
        postTree: null,
        status: 'partial',
        finalizedAt: this.isoNow(),
        error: `post 快照失败：${msg}`,
      });
    }
    void input.runId;
  }

  // ─── 2. 写前栅栏（ToolPipeline 调用） ─────────────────────

  /**
   * 文件级快照是否可用（依赖系统 git）。
   *   false → 本轮只能做「提示词回退」，调用方（bootstrap）据此把删除收紧为需审批。
   */
  async isFileSnapshotAvailable(): Promise<boolean> {
    try {
      return await this.git.isAvailable();
    } catch {
      return false;
    }
  }

  private async beforeWrite(
    input: BeforeWriteInput,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (!WRITE_PERMISSIONS.has(input.permission)) return { ok: true };
    // git 缺失不再 fail-closed：降级为「仅提示词回退」，写操作照常放行。
    //   桌面端在用户发消息时已由 IPC 调 beginTurn 建好回退点行，
    //   plan() 在 pre_commit 为空时只提供提示词回退（见 plan()）。
    //   只有「git 可用但快照真的失败」才继续阻断，避免静默丢回退能力。
    if (!(await this.isFileSnapshotAvailable())) {
      this.logger('[turn-checkpoint] git 不可用：本轮跳过文件快照，仅保留提示词回退');
      return { ok: true };
    }
    let active = this.active.get(input.sessionId);
    if (!active) {
      // CLI / 非 IPC 路径兜底：没有 beginTurn 时仍可做文件回退（提示词回退不可用）
      try {
        const seq = this.events.lastSeq(input.sessionId);
        const id = this.beginTurn({
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
          promptAnchorSeq: seq,
          truncateToSeq: -1,
          inputText: '',
          runId: input.runId,
        });
        active = this.active.get(input.sessionId);
        if (!active) throw new Error(`turn checkpoint not registered: ${id}`);
      } catch (e) {
        return {
          ok: false,
          message: `无法创建回退点：${(e as Error).message}（为安全起见已阻止本次写入）`,
        };
      }
    }
    if (active.failed) {
      return {
        ok: false,
        message: `回退点创建失败：${active.error ?? '未知错误'}（为安全起见已阻止本次写入）`,
      };
    }
    this.recordWrite(active, input);
    if (!active.capturePromise) {
      active.capturePromise = this.capturePre(active).catch((e: unknown) => {
        // capturePre 内部已写 row；这里仅防止 unhandled rejection
        this.logger(`[turn-checkpoint] capturePre rejected: ${(e as Error).message}`);
      });
    }
    await active.capturePromise;
    if (active.failed) {
      return {
        ok: false,
        message: `回退点创建失败：${active.error ?? '未知错误'}（为安全起见已阻止本次写入）`,
      };
    }
    return { ok: true };
  }

  private recordWrite(active: ActiveTurn, input: BeforeWriteInput): void {
    const paths = extractWritePaths(input.args);
    let recognized = 0;
    for (const raw of paths) {
      const rel = toRelPath(active.workspaceRoot, raw);
      if (rel) {
        active.writtenPaths.add(rel);
        recognized += 1;
      }
    }
    // execute / destructive 或无法解析路径（如 apply_patch 的 patch 文本）→ 本轮视为
    // 「不透明写入」，post 树改用全量扫描，保证归属不漏文件。
    if (input.permission !== 'write' || recognized === 0) {
      active.opaqueWrite = true;
    }
  }

  private async capturePre(active: ActiveTurn): Promise<void> {
    const started = this.now();
    try {
      if (!(await this.git.isAvailable())) {
        throw new Error('git 不可用（未安装或不在 PATH 中）');
      }
      const res = await this.git.capture(active.workspaceRoot, {
        message: `turn pre ${active.id}`,
        sessionId: active.sessionId,
        checkpointId: active.id,
        // 共享 pre 索引：跨会话复用 stat 缓存（新会话不再把整仓重新 hash 一遍）；
        //   捕获后复制给会话自己的索引，供本轮 post 增量捕获使用。
        indexKey: 'pre',
        copyIndexTo: active.sessionId,
      });
      active.preCommit = res.commit;
      active.preTree = res.tree;
      active.fileCount = res.fileCount;
      active.captured = true;
      this.repo.updateCapture(active.id, {
        preCommit: res.commit,
        preTree: res.tree,
        // file_count 只在 finalize 时写入「本轮实际改动数」；这里先保持 0，
        // 避免把「整个工作区文件总数」误当成受影响文件数展示给用户。
        fileCount: 0,
        capturedAt: this.isoNow(),
        runId: active.runId,
      });
      this.logger(
        `[turn-checkpoint] captured ${active.id} files=${res.fileCount} in ${this.now() - started}ms`,
      );
    } catch (e) {
      active.failed = true;
      active.error = (e as Error).message ?? String(e);
      this.repo.setStatus(active.id, 'failed', active.error);
      this.logger(`[turn-checkpoint] capture failed (${active.id}): ${active.error}`);
    }
  }

  // ─── 3. 查询 / 预检 / 回退 ───────────────────────────────

  list(sessionId: SessionId): TurnCheckpointView[] {
    const rows = this.repo.listBySession(sessionId);
    return rows.map((cp) => this.toView(cp));
  }

  async plan(sessionId: SessionId, checkpointId: string): Promise<CheckpointPlanView> {
    const cp = this.requireCheckpoint(sessionId, checkpointId);
    const promptText = this.readPromptText(cp);
    const discardedMessages = this.countUserMessages(cp);
    const hasPrompt = cp.truncate_to_seq >= 0;
    if (!existsSync(cp.workspace_root)) {
      return {
        checkpointId,
        sessionId,
        files: [],
        conflicts: [],
        discardedMessages,
        promptText,
        canRollback: false,
        blockedReason: `工作目录不存在：${cp.workspace_root}（可能已被移动或删除）`,
        degraded: false,
      };
    }
    const busy = this.isWorkspaceBusy(cp.workspace_root);
    if (busy) {
      return {
        checkpointId,
        sessionId,
        files: [],
        conflicts: [],
        discardedMessages,
        promptText,
        canRollback: false,
        blockedReason: '当前工作区还有会话在运行，请先停止后再回退',
        degraded: false,
      };
    }
    if (!cp.pre_commit || !cp.pre_tree) {
      return {
        checkpointId,
        sessionId,
        files: [],
        conflicts: [],
        discardedMessages,
        promptText,
        canRollback: hasPrompt,
        blockedReason: hasPrompt ? null : '该回退点没有可用的文件快照',
        degraded: false,
      };
    }
    let analysis: { files: CheckpointPlanFile[]; conflicts: string[]; degraded: boolean };
    try {
      analysis = cp.kind === 'ask' ? await this.analyzeAskAnchor(cp) : await this.analyzeFiles(cp);
    } catch (e) {
      return {
        checkpointId,
        sessionId,
        files: [],
        conflicts: [],
        discardedMessages,
        promptText,
        canRollback: false,
        blockedReason: `预检失败，已禁止回退：${(e as Error).message ?? String(e)}`,
        degraded: false,
      };
    }
    return {
      checkpointId,
      sessionId,
      files: analysis.files,
      conflicts: analysis.conflicts,
      discardedMessages,
      promptText,
      // 冲突不等于「不可回退」：用户在确认弹窗勾选风险后可以强制回退
      // （冲突文件保持当前内容，不会被覆盖）。canRollback 只表达
      // 「环境是否允许执行回退」（busy / 目录缺失 / 预检失败）。
      canRollback: true,
      blockedReason:
        analysis.conflicts.length > 0
          ? `有 ${analysis.conflicts.length} 个文件存在合并冲突，需勾选确认后强制回退（冲突文件保持当前内容）`
          : null,
      degraded: analysis.degraded,
    };
  }

  async rollback(input: {
    sessionId: SessionId;
    checkpointId: string;
    confirm: boolean;
    force?: boolean;
  }): Promise<CheckpointRollbackView> {
    if (input.confirm !== true) {
      throw new CheckpointError('E_CHECKPOINT_CONFIRM_REQUIRED', '回退需要显式确认');
    }
    const cp = this.requireCheckpoint(input.sessionId, input.checkpointId);
    const workspaceRoot = cp.workspace_root;
    return this.withWorkspaceLock(workspaceRoot, async () => {
      if (!existsSync(workspaceRoot)) {
        throw new CheckpointError(
          'E_CHECKPOINT_WORKSPACE_MISSING',
          `工作目录不存在：${workspaceRoot}（可能已被移动或删除），已取消回退`,
        );
      }
      if (this.isWorkspaceBusy(workspaceRoot)) {
        throw new CheckpointError(
          'E_CHECKPOINT_BUSY',
          '当前工作区还有会话在运行，请先停止后再回退',
        );
      }
      const promptText = this.readPromptText(cp);
      const isAsk = cp.kind === 'ask';
      let analysis: { files: CheckpointPlanFile[]; conflicts: string[]; degraded: boolean };
      try {
        analysis = !cp.pre_commit
          ? { files: [], conflicts: [], degraded: false }
          : isAsk
            ? await this.analyzeAskAnchor(cp)
            : await this.analyzeFiles(cp);
      } catch (e) {
        throw new CheckpointError(
          'E_CHECKPOINT_PLAN_FAILED',
          `回退预检失败，未修改任何文件：${(e as Error).message ?? String(e)}`,
        );
      }
      if (analysis.conflicts.length > 0 && input.force !== true) {
        throw new CheckpointError(
          'E_CHECKPOINT_CONFLICT',
          `有 ${analysis.conflicts.length} 个文件存在冲突，已停止回退（未修改任何文件）`,
          { conflicts: analysis.conflicts },
        );
      }
      if (!cp.pre_commit && cp.truncate_to_seq < 0) {
        throw new CheckpointError('E_CHECKPOINT_EMPTY', '该回退点没有可回退的内容');
      }

      // 1) 安全快照（回退失败时自动恢复）
      let safetyCommit: string | null = null;
      if (cp.pre_commit && analysis.files.length > 0) {
        try {
          const safety = await this.git.capture(workspaceRoot, {
            message: `pre-rollback safety for ${cp.id}`,
            indexKey: `safety-${cp.session_id}`,
          });
          safetyCommit = safety.commit;
        } catch (e) {
          throw new CheckpointError(
            'E_CHECKPOINT_SAFETY_FAILED',
            `回退前无法创建安全快照，已取消回退：${(e as Error).message}`,
          );
        }
      }

      const journal: JournalRecord = {
        checkpointId: cp.id,
        sessionId: cp.session_id,
        workspaceRoot,
        projectKey: cp.project_key,
        phase: 'applying',
        safetyCommit,
        truncateToSeq: cp.truncate_to_seq,
        startedAt: this.isoNow(),
      };
      this.writeJournal(journal);

      // 2) 应用文件变更 + 逐文件校验
      const applied = {
        restored: 0,
        deleted: 0,
        merged: 0,
        conflicts: [] as string[],
      };
      if (cp.pre_commit) {
        try {
          await this.applyFiles(cp, analysis.files, applied);
        } catch (e) {
          const restoredToSafety = await this.tryRestoreSafety(
            workspaceRoot,
            cp.session_id,
            safetyCommit,
          );
          this.writeJournal({ ...journal, phase: 'applying' });
          throw new CheckpointError(
            'E_CHECKPOINT_APPLY_FAILED',
            `应用回退失败：${(e as Error).message}${
              restoredToSafety ? '；已恢复到回退前状态' : '；安全恢复也失败，请检查工作区'
            }`,
            { restoredToSafety },
          );
        }
        const verify = await this.verifyApplied(cp, analysis.files);
        if (verify.mismatched.length > 0) {
          const restoredToSafety = await this.tryRestoreSafety(
            workspaceRoot,
            cp.session_id,
            safetyCommit,
          );
          throw new CheckpointError(
            'E_CHECKPOINT_VERIFY_FAILED',
            `回退校验失败：${verify.mismatched.length} 个文件内容与目标不一致${
              restoredToSafety ? '；已恢复到回退前状态' : '；安全恢复也失败，请检查工作区'
            }`,
            { mismatched: verify.mismatched, restoredToSafety },
          );
        }
      }

      // 3) 提示词回退（文件已校验通过后才动事件流）
      this.writeJournal({ ...journal, phase: 'files_done' });
      let lastSeq = this.events.lastSeq(cp.session_id);
      if (cp.truncate_to_seq >= 0) {
        lastSeq = this.truncateHistory(cp);
      }

      // 4) 标记回退点状态
      //   * 普通轮次：目标点标 rolled_back（已用掉），之后的全部 superseded；
      //   * 提问点：目标行保持 ready —— 回退后要重新发问，用户可能再次回到同一点。
      let question: CheckpointAskQuestionView | undefined;
      if (isAsk) {
        this.repo.supersedeAfter(cp.session_id, cp.created_at, cp.id);
        const snapshot = this.loadAskAnchorPayload(cp.session_id, cp.id);
        if (snapshot) {
          question = {
            // requestId 在 reopenQuestion 时重新生成；这里只是占位空串
            requestId: '',
            runId: snapshot.runId,
            questions: snapshot.questions.map((q) => ({
              question: q.question,
              header: q.header,
              options: q.options.map((o) => ({ label: o.label, description: o.description })),
              multiSelect: q.multiSelect,
            })),
          };
        }
      } else {
        this.repo.markRolledBack(cp.session_id, cp.id, cp.created_at);
      }
      this.removeJournal(cp.project_key);

      return {
        checkpointId: cp.id,
        restored: applied.restored,
        deleted: applied.deleted,
        merged: applied.merged,
        conflicts: applied.conflicts,
        historyLastSeq: lastSeq,
        promptText,
        kind: cp.kind === 'ask' ? 'ask' : 'turn',
        ...(question ? { question } : {}),
      };
    });
  }

  /** 会话删除时清理回退点（行 + 影子仓库 ref） */
  async purgeSession(sessionId: SessionId): Promise<void> {
    const rows = this.repo.listBySession(sessionId, { includeInactive: true, limit: 1000 });
    const roots = new Set(rows.map((r) => r.workspace_root));
    for (const root of roots) {
      try {
        await this.git.dropSessionRefs(root, sessionId);
      } catch (e) {
        this.logger(`[turn-checkpoint] drop refs failed for ${sessionId}: ${(e as Error).message}`);
      }
    }
    this.active.delete(sessionId);
    this.repo.deleteBySession(sessionId);
  }

  // ─── 4. 文件分析（归属 + 三方合并） ───────────────────────

  /**
   * 方案 B：提问点回退的差异分析。
   *   pre_tree 是「提问那一刻」的完整工作区快照 —— 提问之前本轮的写入已经包含
   *   在里面，所以 pre_tree → 当前工作区 的全量差异**恰好**就是提问之后发生的
   *   改动（包括重新作答那一轮的写入）。这些改动都应当撤销，按 diff 给出的
   *   revert 动作直接还原即可，不需要三方合并（不会有「谁的改动」歧义）。
   */
  private async analyzeAskAnchor(cp: TurnCheckpoint): Promise<{
    files: CheckpointPlanFile[];
    conflicts: string[];
    degraded: boolean;
  }> {
    if (!cp.pre_tree) return { files: [], conflicts: [], degraded: false };
    const ws = cp.workspace_root;
    const current = await this.git.writeWorkingTree(ws, 'verify');
    const diffs = await this.git.diffTrees(cp.pre_tree, current.tree, ws);
    const files: CheckpointPlanFile[] = diffs.map((d) => ({
      path: d.path,
      // diffTrees 只会产出 added→'delete' / deleted|modified→'restore'，都是 revert 语义
      action: d.action as CheckpointFileAction,
    }));
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { files, conflicts: [], degraded: false };
  }

  /**
   * 三方合并基线：目标点及之后「最近一次完整轮」的 post 快照。
   *   * 不能用 latestWithFiles(session) 兜底到目标点之前：目标轮快照不完整
   *     （有 pre 无 post）时，上一轮的 post 往往正好等于目标轮的 pre，
   *     合并会判定「无需变更」→ 回退静默不还原任何文件。
   *   * 目标点之后没有任何完整轮 → 返回 null，调用方退化为直接还原。
   */
  private baseCommitOf(cp: TurnCheckpoint): string | null {
    let base: string | null = null;
    for (const turn of this.repo.listTurnsAtOrAfter(cp.session_id, cp.created_at)) {
      if (turn.post_commit !== null && turn.post_tree !== null) base = turn.post_commit;
    }
    return base;
  }

  private async analyzeFiles(cp: TurnCheckpoint): Promise<{
    files: CheckpointPlanFile[];
    conflicts: string[];
    degraded: boolean;
  }> {
    const ws = cp.workspace_root;
    const current = await this.git.writeWorkingTree(ws, 'verify');
    const turns = this.repo.listTurnsAtOrAfter(cp.session_id, cp.created_at);
    let degraded = false;
    const attributed = new Set<string>();
    for (const turn of turns) {
      if (!turn.pre_tree || !turn.post_tree) {
        // 有 pre 无 post = 该轮确实写过文件，但结束时没能留下 post 树 →
        // 无法精确归属，退化到全量差异并显式提示用户。
        // 目标轮自身也适用：否则「本轮改了哪些文件」无从得知，会漏还原。
        if (turn.pre_tree && !turn.post_tree) degraded = true;
        continue;
      }
      if (turn.pre_tree === turn.post_tree) continue;
      const diff = await this.git.diffTrees(turn.pre_tree, turn.post_tree, ws);
      for (const d of diff) attributed.add(d.path);
    }
    // 只有「归属信息不完整」时才退化为全量差异；否则「本轮没有改动」就是空集合。
    if (degraded) {
      const fallback = await this.git.diffTrees(cp.pre_tree as string, current.tree, ws);
      for (const d of fallback) attributed.add(d.path);
    }
    const baseCommit = this.baseCommitOf(cp);
    const files: CheckpointPlanFile[] = [];
    const conflicts: string[] = [];
    for (const relPath of attributed) {
      const theirs = await this.git.readBlob(ws, cp.pre_commit as string, relPath);
      const ours = this.git.readWorkFile(ws, relPath);
      const base = baseCommit ? await this.git.readBlob(ws, baseCommit, relPath) : null;
      if (!baseCommit) {
        // 没有 post 树可作 base：只能「当前 == 目标 → unchanged，否则 restore」
        const action: CheckpointFileAction = bufEqual(ours, theirs) ? 'unchanged' : 'restore';
        files.push({ path: relPath, action });
        continue;
      }
      const outcome = await this.git.mergeThreeWay(ws, base, ours, theirs);
      switch (outcome.kind) {
        case 'unchanged':
          files.push({ path: relPath, action: 'unchanged' });
          break;
        case 'delete':
          files.push({ path: relPath, action: 'delete' });
          break;
        case 'merged': {
          const merged = outcome.content ?? Buffer.alloc(0);
          if (bufEqual(merged, ours)) {
            files.push({ path: relPath, action: 'unchanged' });
          } else if (bufEqual(merged, theirs)) {
            files.push({ path: relPath, action: 'restore' });
          } else {
            files.push({ path: relPath, action: 'merge' });
          }
          break;
        }
        case 'conflict':
          files.push({ path: relPath, action: 'conflict' });
          conflicts.push(relPath);
          break;
      }
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { files, conflicts, degraded };
  }

  private async applyFiles(
    cp: TurnCheckpoint,
    files: readonly CheckpointPlanFile[],
    counters: { restored: number; deleted: number; merged: number; conflicts: string[] },
  ): Promise<void> {
    const ws = cp.workspace_root;
    const baseCommit = this.baseCommitOf(cp);
    const restorePaths: string[] = [];
    for (const f of files) {
      if (f.action === 'restore') restorePaths.push(f.path);
    }
    if (restorePaths.length > 0) {
      const res = await this.git.restorePaths(
        ws,
        cp.pre_commit as string,
        restorePaths,
        cp.session_id,
      );
      counters.restored += res.restored.length;
      counters.deleted += res.deleted.length;
      if (res.failed.length > 0) {
        throw new Error(`以下文件还原失败：${res.failed.join(', ')}`);
      }
    }
    // merge / delete 需要基于当前内容再算一次，保证与预检一致
    for (const f of files) {
      if (f.action === 'delete') {
        const ok = this.git.deleteWorkFile(ws, f.path);
        if (!ok) throw new Error(`删除失败：${f.path}`);
        counters.deleted += 1;
      } else if (f.action === 'merge') {
        if (!baseCommit) throw new Error(`缺少合并基线：${f.path}`);
        const theirs = await this.git.readBlob(ws, cp.pre_commit as string, f.path);
        const base = await this.git.readBlob(ws, baseCommit, f.path);
        const ours = this.git.readWorkFile(ws, f.path);
        const outcome = await this.git.mergeThreeWay(ws, base, ours, theirs);
        if (outcome.kind !== 'merged' || !outcome.content) {
          throw new Error(`三方合并未能完成：${f.path}（${outcome.reason ?? outcome.kind}）`);
        }
        if (!this.git.writeWorkFile(ws, f.path, outcome.content)) {
          throw new Error(`写入合并结果失败：${f.path}`);
        }
        counters.merged += 1;
      } else if (f.action === 'conflict') {
        counters.conflicts.push(f.path);
      }
    }
  }

  private async verifyApplied(
    cp: TurnCheckpoint,
    files: readonly CheckpointPlanFile[],
  ): Promise<{ mismatched: string[] }> {
    const ws = cp.workspace_root;
    const mismatched: string[] = [];
    for (const f of files) {
      if (f.action === 'unchanged' || f.action === 'conflict') continue;
      const actual = this.git.readWorkFile(ws, f.path);
      if (f.action === 'delete') {
        if (actual !== null) mismatched.push(f.path);
        continue;
      }
      const expected = await this.git.readBlob(ws, cp.pre_commit as string, f.path);
      if (f.action === 'restore') {
        if (!bufEqual(actual, expected)) mismatched.push(f.path);
        continue;
      }
      if (f.action === 'merge') {
        // merged 结果已在上一步写入；再算一次成本高，这里只校验文件存在且非空
        if (actual === null) mismatched.push(f.path);
      }
    }
    return { mismatched };
  }

  // ─── 5. 提示词回退 ───────────────────────────────────────

  private truncateHistory(cp: TurnCheckpoint): number {
    const sid = cp.session_id;
    this.events.truncateAfter(sid, cp.truncate_to_seq);
    // 方案 A：事件流已回退，旧 transcript 比事件新，必须清掉；
    //   下一次 run 会退回 text-only history 重新积累。
    try {
      this.transcript?.clear(sid);
    } catch {
      // §0.1 hard rule 10：清理失败不阻塞回退
    }
    const seq = this.events.append(sid, {
      type: 'rollback.performed',
      toCheckpointId: cp.id as never,
      at: this.isoNow(),
    } as never);
    this.sessions.updateLastEventSeq(sid, seq);
    return seq;
  }

  private countUserMessages(cp: TurnCheckpoint): number {
    if (cp.truncate_to_seq < 0) return 0;
    const last = this.events.lastSeq(cp.session_id);
    if (last <= cp.truncate_to_seq) return 0;
    const rows = this.events.read(cp.session_id, {
      fromSeq: cp.truncate_to_seq + 1,
      toSeq: last,
    });
    let n = 0;
    for (const ev of rows) {
      const e = ev as { type?: string; message?: { role?: string } };
      if (e.type === 'message.appended' && e.message?.role === 'user') n += 1;
    }
    return n;
  }

  private readPromptText(cp: TurnCheckpoint): string | null {
    if (cp.truncate_to_seq < 0 || cp.prompt_anchor_seq < 0) return null;
    try {
      const rows = this.events.read(cp.session_id, {
        fromSeq: cp.prompt_anchor_seq,
        toSeq: cp.prompt_anchor_seq,
      });
      const ev = rows[0] as
        | { type?: string; message?: { parts?: Array<{ type?: string; text?: string }> } }
        | undefined;
      if (ev?.type !== 'message.appended') return null;
      const text = (ev.message?.parts ?? [])
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      return text.length > 0 ? text : null;
    } catch {
      return null;
    }
  }

  // ─── 6. 预检辅助 ─────────────────────────────────────────

  private requireCheckpoint(sessionId: SessionId, checkpointId: string): TurnCheckpoint {
    const cp = this.repo.getById(checkpointId);
    if (!cp) {
      throw new CheckpointError('E_CHECKPOINT_NOT_FOUND', `回退点不存在：${checkpointId}`);
    }
    if (cp.session_id !== sessionId) {
      throw new CheckpointError(
        'E_CHECKPOINT_SESSION_MISMATCH',
        '回退点不属于当前会话，已拒绝（多会话隔离）',
      );
    }
    if (cp.status === 'superseded' || cp.status === 'rolled_back') {
      throw new CheckpointError('E_CHECKPOINT_INACTIVE', '该回退点已被更晚的回退点覆盖');
    }
    return cp;
  }

  private isWorkspaceBusy(workspaceRoot: string): boolean {
    const key = normalizeWorkspaceRoot(workspaceRoot);
    for (const turn of this.active.values()) {
      if (normalizeWorkspaceRoot(turn.workspaceRoot) === key) return true;
    }
    return false;
  }

  private withWorkspaceLock<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = normalizeWorkspaceRoot(workspaceRoot);
    let lock = this.workspaceLocks.get(key);
    if (!lock) {
      lock = new Mutex();
      this.workspaceLocks.set(key, lock);
    }
    return lock.run(fn);
  }

  private toView(cp: TurnCheckpoint): TurnCheckpointView {
    const status = cp.status as TurnCheckpointStatus;
    const kind: TurnCheckpointKind = cp.kind === 'ask' ? 'ask' : 'turn';
    return {
      id: cp.id,
      sessionId: cp.session_id,
      runId: cp.run_id as RunId | null,
      createdAt: cp.created_at as IsoTimestamp,
      capturedAt: (cp.captured_at ?? null) as IsoTimestamp | null,
      preview: cp.input_preview,
      status,
      kind,
      fileCount: cp.file_count,
      hasFileSnapshot: cp.pre_commit !== null,
      hasPromptRollback: cp.truncate_to_seq >= 0,
    };
  }

  // ─── 7. Journal（崩溃恢复） ───────────────────────────────

  private journalPath(projectKey: string): string {
    return path.join(this.storageDir, sanitizeKey(projectKey), 'journal.json');
  }

  private writeJournal(j: JournalRecord): void {
    try {
      const p = this.journalPath(j.projectKey);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, JSON.stringify(j, null, 2), 'utf8');
    } catch (e) {
      this.logger(`[turn-checkpoint] write journal failed: ${(e as Error).message}`);
    }
  }

  private removeJournal(projectKey: string): void {
    try {
      rmSync(this.journalPath(projectKey), { force: true });
    } catch {
      /* ignore */
    }
  }

  /**
   * 启动时调用：处理上次崩溃残留的回退。
   *   - applying（未完成 / 文件写到一半）→ 恢复到安全快照
   *   - files_done（文件已完成、事件未截断）→ 补做事件截断
   */
  async recoverIfNeeded(): Promise<void> {
    // 0) 先把上次进程遗留的 pending 行收敛（否则 UI 永远显示「准备中」且不可回退）
    try {
      const settled = this.repo.markStalePendingAsInterrupted(this.isoNow());
      if (settled > 0) {
        this.logger(`[turn-checkpoint] settled ${settled} stale pending checkpoint(s)`);
      }
    } catch (e) {
      this.logger(`[turn-checkpoint] settle stale pending failed: ${(e as Error).message}`);
    }
    let dirs: string[] = [];
    try {
      dirs = readdirSync(this.storageDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return;
    }
    for (const dir of dirs) {
      const p = path.join(this.storageDir, dir, 'journal.json');
      if (!existsSync(p)) continue;
      let raw: string;
      try {
        raw = readFileSync(p, 'utf8');
      } catch {
        continue;
      }
      let j: JournalRecord;
      try {
        j = JSON.parse(raw) as JournalRecord;
      } catch {
        this.logger(`[turn-checkpoint] broken journal: ${p}`);
        continue;
      }
      try {
        if (j.phase === 'applying') {
          if (j.safetyCommit) {
            const restored = await this.git.restoreFull(
              j.workspaceRoot,
              j.safetyCommit,
              `recovery-${j.sessionId}`,
            );
            this.logger(
              `[turn-checkpoint] crash recovery: restored safety snapshot ok=${restored.ok}`,
            );
          }
          this.removeJournal(j.projectKey);
          continue;
        }
        if (j.phase === 'files_done') {
          const cp = this.repo.getById(j.checkpointId);
          if (cp && cp.truncate_to_seq >= 0) {
            this.truncateHistory(cp);
            // 提问点回退同样保持 ready（与 rollback 的成功路径一致）
            if (cp.kind === 'ask') {
              this.repo.supersedeAfter(cp.session_id, cp.created_at, cp.id);
            } else {
              this.repo.markRolledBack(cp.session_id, cp.id, cp.created_at);
            }
          }
          this.removeJournal(j.projectKey);
        }
      } catch (e) {
        this.logger(`[turn-checkpoint] crash recovery failed: ${(e as Error).message}`);
      }
    }
  }

  private async tryRestoreSafety(
    workspaceRoot: string,
    sessionId: SessionId,
    safetyCommit: string | null,
  ): Promise<boolean> {
    if (!safetyCommit) return false;
    try {
      const r = await this.git.restoreFull(workspaceRoot, safetyCommit, `safety-${sessionId}`);
      return r.ok;
    } catch {
      return false;
    }
  }

  private isoNow(): IsoTimestamp {
    return new Date(this.now()).toISOString() as IsoTimestamp;
  }
}

// ─── helpers ─────────────────────────────────────────

function makePreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_LEN ? `${flat.slice(0, PREVIEW_LEN)}…` : flat;
}

function extractWritePaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const a = args as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['path', 'file_path', 'filePath', 'target']) {
    const v = a[key];
    if (typeof v === 'string' && v.length > 0) out.push(v);
  }
  for (const key of ['paths', 'targets', 'files']) {
    const v = a[key];
    if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.length > 0) out.push(item);
      }
    }
  }
  return [...new Set(out)];
}

function toRelPath(workspaceRoot: string, p: string): string | null {
  const root = path.resolve(workspaceRoot);
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(root, p);
  const rel = path.relative(root, abs);
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

function bufEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

function sanitizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}
