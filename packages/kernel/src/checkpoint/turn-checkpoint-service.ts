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
import { homedir } from 'node:os';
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
  ToolEffect,
  TurnCheckpointKind,
  TurnCheckpointStatus,
  TurnCheckpointView,
} from '@shanhai/contracts';
import { deriveProjectKeyId, normalizeWorkspaceRoot } from '@shanhai/contracts/utils/project-key';
import type { SnapshotExclusion } from '@shanhai/guard';
import { isStrictlyReadonlyShellCall, TurnSnapshotStore } from '@shanhai/guard';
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
  /** 工具自述的副作用；用于识别「不碰文件系统」（in_process）与「只写工作区外」 */
  effects?: readonly ToolEffect[];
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
  /** 本轮是否发生过「真正会改动文件」的调用（严格只读的命令不算） */
  sawFileWrite: boolean;
  /**
   * L2：本轮所有「内容未纳入快照」的路径（pre/post 捕获累计）。
   *   会随 post commit 的 shanhai-meta 行落库，回退预检据此把它们标为 conflict
   *   （保持当前内容、不自动回退），绝不静默丢失。
   */
  exclusions: SnapshotExclusion[];
  /** 轮次起始时刻（ISO）：用于与其它会话的轮次做时间窗重叠判定 */
  createdAt: string;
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

/**
 * 快照自带的归属元信息（写在影子仓库的 commit message 里，不改 DB schema）。
 *
 * 格式：`shanhai-meta: v1 turn=<turnId> owned=<逗号分隔的工作区相对路径>
 *                       shared=0|1 opaque=0|1 excluded=<URI 编码的 JSON 数组>`
 *
 * 用途：多会话并发时，回退需要知道「某个文件到底归谁改的」。
 *   * owned = 本轮明确写过的路径（write_file / apply_patch 等能解析出路径的工具）；
 *     解析不出路径的（shell）改动无法归属 → 不进 owned。
 *   * excluded = 本轮内容未入快照的路径（L2 大文件 / 索引异常）。
 *     用 URI 编码 JSON 承载，不受逗号/空格/中文路径影响。
 * 读回时用 turn id 校验，避免「树未变化 → 复用了父 commit」导致读到别的轮次的元信息。
 */
const SNAPSHOT_META_PREFIX = 'shanhai-meta:';

function encodeSnapshotMeta(
  turnId: string,
  ownedPaths: readonly string[],
  shared: boolean,
  opaque: boolean,
  excludedPaths: readonly string[],
): string {
  const owned = [...new Set(ownedPaths)].sort().join(',');
  const excluded = encodeURIComponent(JSON.stringify([...new Set(excludedPaths)].sort()));
  return `${SNAPSHOT_META_PREFIX} v1 turn=${turnId} shared=${shared ? '1' : '0'} opaque=${opaque ? '1' : '0'} owned=${owned} excluded=${excluded}`;
}

interface SnapshotMeta {
  shared: boolean;
  opaque: boolean;
  owned: string[];
  /** L2：该轮内容未入快照的路径（旧快照无此字段 → 空数组） */
  excluded: string[];
}

/**
 * 解析快照元信息。
 *   * turn id 不匹配 → null（不复用别的轮次的归属信息）；
 *   * 没有元信息（旧快照）→ null → 调用方按「独占工作区」处理，保持历史行为；
 *   * excluded 不存在/损坏 → 空数组（不影响其它字段）。
 */
function decodeSnapshotMeta(message: string, turnId: string): SnapshotMeta | null {
  for (const line of message.split('\n')) {
    const t = line.trim();
    if (!t.startsWith(SNAPSHOT_META_PREFIX)) continue;
    const parts = t.slice(SNAPSHOT_META_PREFIX.length).trim().split(/\s+/);
    const turnPart = parts.find((p) => p.startsWith('turn='));
    if (!turnPart || turnPart.slice('turn='.length) !== turnId) return null;
    const sharedPart = parts.find((p) => p.startsWith('shared='));
    const opaquePart = parts.find((p) => p.startsWith('opaque='));
    const ownedPart = parts.find((p) => p.startsWith('owned='));
    const owned = ownedPart ? ownedPart.slice('owned='.length) : '';
    const excludedPart = parts.find((p) => p.startsWith('excluded='));
    let excluded: string[] = [];
    if (excludedPart) {
      try {
        const parsed = JSON.parse(decodeURIComponent(excludedPart.slice('excluded='.length)));
        if (Array.isArray(parsed)) {
          excluded = parsed.filter((s): s is string => typeof s === 'string');
        }
      } catch {
        /* 损坏的 excluded 不影响其它字段 */
      }
    }
    return {
      shared: sharedPart?.slice('shared='.length) === '1',
      opaque: opaquePart?.slice('opaque='.length) === '1',
      owned: owned === '' ? [] : owned.split(',').filter((s) => s.length > 0),
      excluded,
    };
  }
  return null;
}

function describeExclusions(list: readonly SnapshotExclusion[]): string {
  const fmt = (b: number | null): string =>
    b === null ? '未知大小' : b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)}MB` : `${b}B`;
  return list.map((e) => `${e.path}(${fmt(e.bytes)}, ${e.reason})`).join(', ');
}

/** 预检提示文案：合并冲突与「内容未快照」两大类如实施告（措辞与既有 UI 文案保持一致） */
function buildPlanBlockedReason(conflictCount: number, excludedCount: number): string | null {
  const notes: string[] = [];
  if (conflictCount > 0) {
    notes.push(
      `有 ${conflictCount} 个文件存在合并冲突，需勾选确认后强制回退（冲突文件保持当前内容）`,
    );
  }
  if (excludedCount > 0) {
    notes.push(
      `另有 ${excludedCount} 个超大/异常文件内容未纳入快照，回退时同样保持当前内容（不会自动还原或删除），请自行确认`,
    );
  }
  return notes.length > 0 ? notes.join('；') : null;
}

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
    const createdAt = this.isoNow();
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
        createdAt,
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
      sawFileWrite: false,
      exclusions: [],
      createdAt,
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
      if (snap.excluded.length > 0) {
        this.logger(
          `[turn-checkpoint] ask anchor ${id} 排除 ${snap.excluded.length} 个路径: ${describeExclusions(snap.excluded)}`,
        );
      }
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
          if (changed.length === 0) {
            // 本轮没有任何可跟踪文件变动 → post 树 ≡ pre 树。
            //   过去这里退回全量 `git add -A` 扫穿工作区（只读命令也扫盘，
            //   是「程序卡死」的主要来源之一）。既然没有变化，直接复用 pre。
            this.repo.updateFinalize(active.id, {
              postCommit: active.preCommit,
              postTree: active.preTree,
              status: 'ready',
              finalizedAt: this.isoNow(),
              error: null,
            });
            this.repo.setFileCount(active.id, 0);
            return;
          }
          paths = changed;
        }
      } else if (active.writtenPaths.size > 0) {
        paths = [...active.writtenPaths];
      }
      // L2 预筛：post 只 add 没超过阈值的路径；超大的从 paths 里剔除并登记 exclusions。
      //   必须在编码 meta 之前做，否则路径还没来得及写进 message，预检就丢证据了。
      //   剩余 paths 为空时也要捕获：forceNew 会建一个携带 meta 的空提交，
      //   让回退预检能把这笔「说清楚但快照不了」的账挂在 commit 里。
      if (paths) {
        const oversize = this.git.pickOversize(active.workspaceRoot, paths);
        if (oversize.length > 0) {
          const skip = new Set(oversize.map((e) => e.path));
          const kept: string[] = [];
          for (const p of paths) {
            if (skip.has(p.replace(/\\/g, '/'))) continue;
            kept.push(p);
          }
          paths = kept;
          this.recordExclusions(active, oversize, 'turn post 预筛');
        }
      }
      // L4：把归属信息写进 commit message（不改 DB schema）。
      //   owned = 本轮明确写过的路径；解析不出路径的（shell）改动不在其中。
      //   shared = 本轮是否与其它会话在同一工作区并发（并发时归属不可靠 → 回退更保守）。
      const shared = this.detectSharedWorkspace(active);
      const meta = encodeSnapshotMeta(
        active.id,
        [...active.writtenPaths],
        shared,
        active.opaqueWrite,
        active.exclusions.map((e) => e.path),
      );
      const post = await this.git.capture(active.workspaceRoot, {
        message: `turn post ${active.id}\n${meta}`,
        ...(paths ? { paths } : {}),
        parent: active.preCommit,
        sessionId: active.sessionId,
        checkpointId: `${active.id}-post`,
        indexKey: active.sessionId,
        // L2：有排除记录时强制新建 commit —— 即使树没变，也要让 meta（含 excluded）
        //   落在一个属于本轮的 commit message 上，回退预检才能读到（否则被
        //   reused 复用父 commit，元信息丢失）。
        forceNew: active.exclusions.length > 0,
      });
      // 兜底：post 捕获期间在 add 内部另外发现并排除的路径（如未跟踪目录里的大文件），
      //   此时 message 已定型，只能记日志。预筛已覆盖主流场景，这里只是保险绳。
      this.recordExclusions(active, post.excluded, 'turn post add 兜底');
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
    // 工具自述「完全不碰文件系统」（effects 全是 in_process，如 memory_*）：
    //   工作区一个字节都不会变 → 无文件可回退，不应触发任何快照。
    //   （ToolPipeline 已先拦一道；这里是第二道，防止其他调用方绕过它。）
    if (isInProcessOnly(input.effects)) return { ok: true };
    // 写目标全在工作区外（home / 外部路径）：
    //   影子仓库的 `git add -A -- .` 只覆盖 worktree 内的文件，
    //   越界文件既不会被快照、也不会被回退 → 为它做一次全仓扫描毫无价值。
    //   这里跳过文件快照（保留提示词回退）。
    if (writesOnlyOutsideWorkspace(input)) {
      this.logger(
        `[turn-checkpoint] ${input.toolName}: 写目标全在工作区外，跳过文件快照（仅提示词回退）`,
      );
      return { ok: true };
    }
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
    const isRealWrite = this.recordWrite(active, input);
    // L1：本轮只发生「严格只读」的调用 → 没改任何文件 → 不需要文件快照。
    //   只读轮次真正做到「零磁盘成本」（过去也会触发一次全量 pre 捕获）。
    //   若本轮后续出现真正的写操作，那时才捕获 pre（仍在该次写入之前）。
    if (!isRealWrite) {
      return { ok: true };
    }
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

  private recordWrite(active: ActiveTurn, input: BeforeWriteInput): boolean {
    // L1：严格只读的 shell 调用（ls / git status / cat …）确定不会改动任何文件。
    //   这类调用过去会被当成「不透明写入」→ 白白触发一次全工作区 diff（扫盘），
    //   而且会让归属判定退化成「说不清谁改的」。
    //   必须在提取写路径之前判定：只读命令的 args 里可能有 target 等字段，
    //   但它并不会真的写这些文件。
    if (input.permission === 'execute' || input.permission === 'destructive') {
      const args = (
        input.args && typeof input.args === 'object'
          ? (input.args as Record<string, unknown>)
          : undefined
      ) as Record<string, unknown> | undefined;
      if (
        isStrictlyReadonlyShellCall(input.toolName, input.permission, args, active.workspaceRoot)
      ) {
        // 只读命令：本轮没有任何文件改动 → 不进入不透明分支。
        //   注意：不能把 sawFileWrite 置回 false —— 本轮若先有写操作、
        //   后有只读命令，整体仍算「写过文件」。
        return false;
      }
    }
    active.sawFileWrite = true;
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
    return true;
  }

  /** L2：把捕获期产生的排除记录累进本轮状态（去重），并留日志 */
  private recordExclusions(
    active: ActiveTurn,
    excluded: readonly SnapshotExclusion[] | undefined,
    phase: string,
  ): void {
    if (!excluded || excluded.length === 0) return;
    for (const e of excluded) {
      if (!active.exclusions.some((x) => x.path === e.path)) active.exclusions.push(e);
    }
    this.logger(
      `[turn-checkpoint] ${phase} 捕获排除 ${excluded.length} 个路径（内容未入快照）: ${describeExclusions(excluded)}`,
    );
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
      this.recordExclusions(active, res.excluded, 'turn pre');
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
    let analysis: {
      files: CheckpointPlanFile[];
      conflicts: string[];
      degraded: boolean;
      excluded: string[];
    };
    try {
      analysis = await this.analyzeFiles(cp);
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
      blockedReason: buildPlanBlockedReason(analysis.conflicts.length, analysis.excluded.length),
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
      let analysis: {
        files: CheckpointPlanFile[];
        conflicts: string[];
        degraded: boolean;
        excluded: string[];
      };
      try {
        analysis = !cp.pre_commit
          ? { files: [], conflicts: [], degraded: false, excluded: [] }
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
   * 普通轮次与提问点共用同一套归属 + 三方合并分析。
   *
   *   * 归属：只把「本会话在目标点之后真正写过的文件」纳入回退范围 ——
   *     提问前本轮的写入在 pre_tree 里，提问后重新作答的写入会形成新的一轮
   *     （resume 后第一次写由 beforeWrite 懒建 beginTurn），因此都能落到
   *     本会话的 pre/post 差集里；别的会话在同一目录的改动不会被算进来。
   *   * 三方合并：base 取最近的完整快照，用来识别「别人之后又改过同一文件」，
   *     能合并就合并、重叠就报冲突，绝不静默覆盖其他会话的成果。
   *
   *   只有照片段缺失（有 pre 无 post）时才退化为全量差异，并显式标记 degraded。
   */

  /**
   * 三方合并基线：目标点及之后「最近一次完整轮」的 post 快照。
   *   * 不能用 latestWithFiles(session) 兜底到目标点之前：目标轮快照不完整
   *     （有 pre 无 post）时，上一轮的 post 往往正好等于目标轮的 pre，
   *     合并会判定「无需变更」→ 回退静默不还原任何文件。
   *   * 目标点之后没有任何完整轮 → 返回 null，调用方退化为直接还原。
   *   * 提问点锚点自身要跳过：它的 post 恒等于 pre（不是「之后的完整轮」），
   *     若被当成 base，三方合并会把所有改动都判定为 unchanged。
   */
  /**
   * 读取某一轮的归属元信息（写在 post commit 的 message 里）。
   *   * 读不到 / turn id 不匹配 → null（无法判定，按历史行为处理）。
   */
  private async readTurnMeta(turn: TurnCheckpoint, ws: string): Promise<SnapshotMeta | null> {
    if (!turn.post_commit) return null;
    try {
      const message = await this.git.readCommitMessage(ws, turn.post_commit);
      if (!message) return null;
      return decodeSnapshotMeta(message, turn.id);
    } catch {
      return null;
    }
  }

  /**
   * 某一轮「明确归属自己的路径」；null = 无法判定（调用方按历史行为处理）。
   *
   * 判定规则：
   *   * 无元信息（旧快照）→ null；
   *   * 独占工作区（shared=false）→ null（保持原有「diff 归属」行为，
   *     单会话下 build 产物的回退能力不受影响）；
   *   * 共享 + opaque（shell 写入）→ []（无法区分自己的产物与别人的改动
   *     → 一律不归属，宁可不回退也不覆盖别人）；
   *   * 共享 + 路径明确 → 明确写过的那些路径。
   */
  private async ownedPathsOfTurn(
    turn: TurnCheckpoint,
    ws: string,
    shared: boolean,
  ): Promise<string[] | null> {
    // 非共享 → 不读 meta（保持原 diff 归属行为，零额外开销）
    if (!shared) return null;
    const meta = await this.readTurnMeta(turn, ws);
    if (meta === null) return null;
    if (!meta.shared) return null;
    if (meta.opaque) return [];
    return meta.owned;
  }

  /**
   * 该轮是否「不可信」——它的 post 树可能混入别的会话的改动。
   *   * 共享工作区 + opaque（shell 写入）→ 不可信。
   * 不可信的轮次不能用作合并基线（否则 base 会带着别人的内容，
   * mergeThreeWay 命中 base==ours → 静默覆盖别人的改动）。
   */
  private async isUntrustedTurn(
    turn: TurnCheckpoint,
    ws: string,
    shared: boolean,
  ): Promise<boolean> {
    // 非共享 → 不可能混入他人改动，不读 meta
    if (!shared) return false;
    const meta = await this.readTurnMeta(turn, ws);
    if (meta === null) return false;
    return meta.shared && meta.opaque;
  }

  /** 该回退点所在的工作区是否曾与其它会话并发（共享） */
  private async isSharedWorkspace(cp: TurnCheckpoint): Promise<boolean> {
    const meta = await this.readTurnMeta(cp, cp.workspace_root);
    if (meta !== null) return meta.shared;
    // 没有元信息 → 查数据库：时间窗内是否有其它会话在同一项目开工
    try {
      const projectKey =
        (cp as unknown as { project_key?: string }).project_key ??
        deriveProjectKeyId(cp.workspace_root);
      const others = this.repo.listOverlappingOtherTurns(
        projectKey,
        cp.session_id,
        cp.created_at,
        this.isoNow(),
      );
      return others.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * 三方合并基线：目标点及之后「最近一次完整轮」的 post 快照。
   *   * 不能用 latestWithFiles(session) 兜底到目标点之前：目标轮快照不完整
   *     （有 pre 无 post）时，上一轮的 post 往往正好等于目标轮的 pre，
   *     合并会判定「无需变更」→ 回退静默不还原任何文件。
   *   * 目标点之后没有任何完整轮 → 返回 null，调用方退化为直接还原。
   *   * 提问点锚点自身要跳过：它的 post 恒等于 pre（不是「之后的完整轮」），
   *     若被当成 base，三方合并会把所有改动都判定为 unchanged。
   *   * 「不可信」的轮次（共享工作区 + shell 写入）要跳过：
   *     它们的 post 树可能混入别的会话的改动，用作基线会覆盖别人的修改。
   */
  private async baseCommitOf(cp: TurnCheckpoint, shared: boolean): Promise<string | null> {
    let base: string | null = null;
    for (const turn of this.repo.listTurnsAtOrAfter(cp.session_id, cp.created_at)) {
      if (turn.id === cp.id && turn.kind === 'ask') continue;
      if (turn.post_commit !== null && turn.post_tree !== null) {
        if (await this.isUntrustedTurn(turn, cp.workspace_root, shared)) continue;
        base = turn.post_commit;
      }
    }
    return base;
  }

  private async analyzeFiles(cp: TurnCheckpoint): Promise<{
    files: CheckpointPlanFile[];
    conflicts: string[];
    degraded: boolean;
    /** L2：因「内容未纳入快照」而以 conflict 形式披露的路径（保持当前内容） */
    excluded: string[];
  }> {
    const ws = cp.workspace_root;
    // 方案 A（性能）：先一次性算出「本回退点是否曾与他人共享工作区」。
    //   非共享（绝大多数单会话场景）→ 完全跳过逐轮读 meta，保持原有零额外开销；
    //   只有共享时才逐轮读（每轮 1 次 git log）。
    const sharedWs = await this.isSharedWorkspace(cp);
    // 预检用的 verify 索引：先复制一份热的 pre 索引（复用 stat 缓存），
    //   否则每次点「回退预览」都要对全仓重新 hash（本仓实测 697ms → 79ms）。
    const current = await this.git.writeWorkingTree(ws, 'verify', { copyFromIndexKey: 'pre' });
    const turns = this.repo.listTurnsAtOrAfter(cp.session_id, cp.created_at);
    let degraded = false;
    const attributed = new Set<string>();
    // L2：窗口内任一轮「内容未入快照」的路径 → 回退时一律按 conflict 处理：
    //   保持当前内容、需用户确认，绝不自动还原/删除我们手里没有的版本。
    const excludedByMeta = new Set<string>();
    for (const turn of turns) {
      // 元信息读取必须在树相等短路之前：只有大文件排除的轮次树往往没变，
      //   短路后就再也读不到它的 excluded 记录了。
      if (turn.post_commit) {
        const m = await this.readTurnMeta(turn, ws);
        if (m) {
          for (const p of m.excluded) excludedByMeta.add(p);
        }
      }
      if (!turn.pre_tree || !turn.post_tree) {
        // 有 pre 无 post = 该轮确实写过文件，但结束时没能留下 post 树 →
        // 无法精确归属，退化到全量差异并显式提示用户。
        // 目标轮自身也适用：否则「本轮改了哪些文件」无从得知，会漏还原。
        if (turn.pre_tree && !turn.post_tree) degraded = true;
        continue;
      }
      if (turn.pre_tree === turn.post_tree) continue;
      // L0/L3：共享工作区时，只承认「本轮明确写过的路径」。
      //
      // 为什么必须裁剪：opaque 轮（shell 写入）的 post 树是用「工作区当前状态」
      // 建的，若另一个会话在本轮期间改了文件，那份改动也会进 post 树 →
      //   * 归属集合被污染（把别人的改动当成自己的）；
      //   * 更致命的是合并基线（base = 本会话最近完整轮的 post）也带着别人的内容
      //     → mergeThreeWay 命中 base==ours → 直接返回 theirs → 静默覆盖别人的改动。
      // 裁剪后，别人的改动既不进归属集合、也不进基线 → 不会被覆盖。
      const owned = await this.ownedPathsOfTurn(turn, ws, sharedWs);
      if (owned !== null) {
        for (const p of owned) attributed.add(p);
        continue;
      }
      const diff = await this.git.diffTrees(turn.pre_tree, turn.post_tree, ws);
      for (const d of diff) attributed.add(d.path);
    }
    // 只有「归属信息不完整」时才退化为全量差异；否则「本轮没有改动」就是空集合。
    if (degraded) {
      // L0：共享工作区下不能用全量差异兜底 —— 那会把别的会话的改动
      //   一并算成「本会话的」，回退时就会覆盖对方的修改。
      //   此时只保留 degraded 提示（用户知道归属不完整），不扩大回退范围。
      if (!sharedWs) {
        const fallback = await this.git.diffTrees(cp.pre_tree as string, current.tree, ws);
        for (const d of fallback) attributed.add(d.path);
      }
    }
    const baseCommit = await this.baseCommitOf(cp, sharedWs);
    const files: CheckpointPlanFile[] = [];
    const conflicts: string[] = [];
    const excludedShown: string[] = [];
    // 未在归属集合里但真实存在的排除路径（典型：本轮新创建的超大文件——
    //   它从未进过任何树，diff 自然看不见它）也要展示，否则回退静默保留
    //   一个 agent 生成的大文件，用户却毫不知情。
    for (const p of [...excludedByMeta].sort()) {
      if (attributed.has(p)) continue;
      if (this.git.readWorkFile(ws, p) === null) continue;
      files.push({ path: p, action: 'conflict' });
      conflicts.push(p);
      excludedShown.push(p);
    }
    for (const relPath of attributed) {
      if (excludedByMeta.has(relPath)) {
        // 内容未入快照：没有可信基线可还原，按 conflict 处理（保持当前内容）
        files.push({ path: relPath, action: 'conflict' });
        conflicts.push(relPath);
        excludedShown.push(relPath);
        continue;
      }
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
    return { files, conflicts, degraded, excluded: [...new Set(excludedShown)].sort() };
  }

  private async applyFiles(
    cp: TurnCheckpoint,
    files: readonly CheckpointPlanFile[],
    counters: { restored: number; deleted: number; merged: number; conflicts: string[] },
  ): Promise<void> {
    const ws = cp.workspace_root;
    const sharedWs = await this.isSharedWorkspace(cp);
    const baseCommit = await this.baseCommitOf(cp, sharedWs);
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

  /**
   * L3：本轮是否与其它会话「共享」了同一个工作区。
   *
   * 共享 = 同一时间窗内，另一个会话也在这个项目上开工。
   *   * 同进程内：看 this.active（另一个会话的活动轮次）；
   *   * 跨进程 / 已结束的会话：查数据库里时间窗重叠的其它会话轮次。
   *
   * 为什么重要：
   *   工作区共享时，shell 产生的改动无法区分归属（既可能是本会话的构建产物，
   *   也可能是对方的编辑）。此时若还按「全部归属本会话」去回退，
   *   就会静默覆盖对方的改动。
   *   判定为 shared 后，回退会只处理「本会话明确写过的路径」，
   *   其余路径一律不动。
   */
  private detectSharedWorkspace(active: ActiveTurn): boolean {
    const key = normalizeWorkspaceRoot(active.workspaceRoot);
    // 同进程内：另一个会话正在同一工作区活动
    for (const t of this.active.values()) {
      if (t.sessionId === active.sessionId) continue;
      if (normalizeWorkspaceRoot(t.workspaceRoot) === key) return true;
    }
    // 跨会话：数据库里时间窗重叠的其它会话轮次
    try {
      const others = this.repo.listOverlappingOtherTurns(
        deriveProjectKeyId(active.workspaceRoot),
        active.sessionId,
        active.createdAt,
        this.isoNow(),
      );
      return others.length > 0;
    } catch {
      // 查不到就按「不共享」处理（保持旧的独占行为，不阻断写入）
      return false;
    }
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

/** effects 全是 in_process → 工具不碰文件系统（内存 / DB / 进程内服务）。 */
function isInProcessOnly(effects: readonly ToolEffect[] | undefined): boolean {
  return (
    effects !== undefined && effects.length > 0 && effects.every((e) => e.kind === 'in_process')
  );
}

/**
 * 写目标是否「全部在工作区外」。
 *
 * 判定依据（两者取并集）：
 *   * effects 里声明的写路径（scope 明确为 home / external，或 $home / 绝对外部路径）；
 *   * args 里解析出的 path / paths 等写目标。
 *
 * 只有在「能确定至少一个写目标」且「它们全在工作区外」时才返回 true：
 *   * 解析不出任何路径（如 run_command 的命令文本）→ 返回 false（照常快照），
 *     不能因为「不知道」就跳过回退能力；
 *   * 混合内外（部分在工作区内）→ 返回 false。
 */
function writesOnlyOutsideWorkspace(input: BeforeWriteInput): boolean {
  const root = path.resolve(input.workspaceRoot);
  const args = (
    input.args && typeof input.args === 'object'
      ? (input.args as Record<string, unknown>)
      : undefined
  ) as Record<string, unknown> | undefined;
  const candidates: string[] = [];

  for (const effect of input.effects ?? []) {
    if (effect.kind === 'in_process') continue;
    if (effect.kind === 'read') continue;
    // effects.when 条件不满足 → 该条声明本次不生效（如 create_skill 的
    //   project / user 两分支），不能拿未生效的声明做判定。
    if (!effectApplies(effect, args)) continue;
    candidates.push(effect.path);
  }

  candidates.push(...extractWritePaths(input.args));

  const resolved: string[] = [];
  for (const raw of candidates) {
    if (raw === '$home' || raw.startsWith('$home/') || raw.startsWith('$home\\')) {
      resolved.push(path.resolve(homedir(), raw.slice('$home'.length).replace(/^[\\/]+/, '')));
      continue;
    }
    if (raw === '$workspace' || raw.startsWith('$workspace/') || raw.startsWith('$workspace\\')) {
      resolved.push(path.resolve(root, raw.slice('$workspace'.length).replace(/^[\\/]+/, '')));
      continue;
    }
    if (!path.isAbsolute(raw)) {
      // 相对路径 → 按工作区根解析（落在工作区内）
      resolved.push(path.resolve(root, raw));
      continue;
    }
    resolved.push(path.resolve(raw));
  }

  // 一个写目标都确定不了（如 run_command 的命令文本）→ 不能因为「不知道」
  //   就放弃回退能力，仍然照常快照。
  if (resolved.length === 0) return false;
  // 只要有一个写目标在工作区内，就不能跳过快照。
  return resolved.every((abs) => toRelPath(root, abs) === null);
}

/** effects.when 条件判定（与 guard/execution-plan 语义一致）：缺省恒真；多条件为「或」；equals:null 表示参数缺省 */
function effectApplies(effect: ToolEffect, args: Record<string, unknown> | undefined): boolean {
  if (effect.when === undefined || effect.when.length === 0) return true;
  return effect.when.some((cond) => {
    const actual = args?.[cond.key];
    if (cond.equals === null) return actual === undefined || actual === null;
    return actual === cond.equals;
  });
}

function bufEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

function sanitizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}
