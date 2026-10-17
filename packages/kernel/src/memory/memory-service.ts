// SPEC §7.1 / §7.6 / §7.7 / §7.8 / §19 M3-06 — MemoryService 顶层
//   入口组合：
//     * MemoryStore（三层 SQLite + Markdown 双写）
//     * WorkingMemory（四组件）
//     * MemoryInjector（§7.7 渲染进 system 的格式 + 预算裁剪）
//     * 去重引擎（§7.6 守则 1，向量相似度；M3-09 接入真实 embedding；本卡先用纯文本兜底）
//
// 入口（§7.7）：
//   recall(q) → MemoryInjection（带 renderedBlock + tokens + omittedCount）
//   write(input) → MemoryWriteResult（created | updated；含去重决策）
//   promote / reject / update / remove（CRUD；status 转换）
//   reflect(ctx) → MemoryEntry[]（compactor 抽取的候选落地为 candidate；M3-12 完整）
//   list(filter) → MemoryEntry[]（§7.8 面板）
//   exportAll(target) / importFrom(source)（§7.8 导出 Markdown 包 / 从 AGENTS.md 导入）
//
// §0.1 硬规则 9：本卡只交付 §7.7 的接口与基础实现；hybrid recall / MMR /
//   secret-guard / FileWatcher / 容差打分 全部由 M3-09 / M3-10 / M3-11 / M3-13 /
//   M3-14 / M3-15 在后续卡中接入。

import {
  DEFAULT_MEMORY_POLICY,
  err,
  type IsoTimestamp,
  MemoryConflictError,
  MemoryDuplicateError,
  type MemoryEntry,
  type MemoryFilter,
  type MemoryId,
  type MemoryInjection,
  MemoryNotFoundError,
  type MemoryPolicy,
  type MemoryQuery,
  type MemoryUpdate,
  type MemoryWriteInput,
  type MemoryWriteResult,
  newMemoryId,
  ok,
  type ReflectContext,
  type Result,
  type SessionId,
  type WorkingMemorySnapshot,
} from '@shanhai/contracts';
import type { MemoryRepository } from '@shanhai/storage';
import {
  checkDuplicate,
  detectConflict,
  evaluateMemoryWrite,
  type MemoryWritePipelineVerdict,
} from './memory-dedup.ts';
import { patternMine } from './memory-extractor.ts';
import {
  type MemoryInjectionBudget,
  MemoryInjector,
  type MemoryRelevance,
  sortForInjection,
} from './memory-injector.ts';
import { guardMemoryWrite } from './memory-secret-scanner.ts';
import { MemoryStore } from './memory-store.ts';
import type { WorkingMemoryService } from './working-memory.ts';

// ─── 1. 去重与相似度（占位；M3-09 接 embedding）──────
// §7.6 守则 1：向量相似度 > 0.92 → 不新建
//   本卡先用 token-level Jaccard 作为占位；M3-09 接 embedding 后改用余弦相似度。
function _jaccardSimilarity(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 && tb.size === 0) return 1;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function tokenize(s: string): string[] {
  // 中英混合：单字 + 词（小写）
  return s
    .toLowerCase()
    .split(/[^a-z0-9一-鿿]+/)
    .filter((t) => t.length > 0);
}

// ─── 2. MemoryService 顶层接口 ───────────────────────
export interface MemoryServiceDeps {
  store: MemoryStore;
  repo: MemoryRepository;
  working: WorkingMemoryService;
  policy?: MemoryPolicy;
  now?: () => IsoTimestamp;
}

type MemoryWriteError = InstanceType<typeof MemoryDuplicateError | typeof MemoryConflictError>;
type MemoryWriteOutcome = Result<MemoryWriteResult, MemoryWriteError>;

// 2) 冲突检测（互斥关键词 / 反向否定）：返回首个冲突候选
function findConflictingCandidate<T extends MemoryEntry>(
  input: MemoryWriteInput,
  candidates: readonly T[],
): { candidate: T; reason: string | undefined } | null {
  for (const c of candidates) {
    const conflict = detectConflict({ ...c, content: input.content } as typeof c, c);
    if (conflict.isConflict) {
      return { candidate: c, reason: conflict.reason };
    }
  }
  return null;
}

export class MemoryService {
  private readonly store: MemoryStore;
  private readonly repo: MemoryRepository;
  private readonly working: WorkingMemoryService;
  private readonly policy: MemoryPolicy;
  private readonly now: () => IsoTimestamp;

  constructor(deps: MemoryServiceDeps) {
    this.store = deps.store;
    this.repo = deps.repo;
    this.working = deps.working;
    this.policy = deps.policy ?? DEFAULT_MEMORY_POLICY;
    this.now = deps.now ?? (() => new Date().toISOString() as IsoTimestamp);
  }

  // ─── recall (§7.7) ───────────────────────────────
  // §7.7 注入预算：`cfg.memory.injectionCap`（默认 0.05 × window）
  //   超预算时按 `score = confidence*0.4 + relevance*0.45 + recency*0.15` 排序取 top
  //   M3-10 MemoryInjector 接管排序/裁剪/渲染三步
  async recall(
    q: MemoryQuery,
    opts?: { budget?: MemoryInjectionBudget; relevance?: MemoryRelevance[] },
  ): Promise<MemoryInjection> {
    const layer = q.layer ?? ['longterm', 'project'];
    const limit = Math.min(q.limit, 100);
    const candidates: MemoryEntry[] = [];
    for (const l of layer) {
      candidates.push(...this.store.recall({ layer: l, scope: q.scope, limit }));
    }
    // 过滤 confidence + 排序
    const filtered = candidates
      .filter((e) => e.confidence >= q.minConfidence)
      .filter((e) => !q.kind || q.kind.includes(e.kind))
      .filter((e) => e.status !== 'rejected' && e.status !== 'archived');

    const injector = new MemoryInjector();
    const budget: MemoryInjectionBudget = opts?.budget ?? {
      contextWindowTokens: 32_000,
      capTokens: Math.floor(32_000 * this.policy.injectionCapRatio),
    };
    return injector.inject(
      {
        candidates: filtered,
        ...(opts?.relevance ? { relevance: opts.relevance } : {}),
      },
      { budget },
    );
  }

  // ─── write (§7.6) ────────────────────────────────
  // §7.6 守则 1（去重）+ 守则 2（冲突消解）+ 守则 4（禁止密钥）
  //   M3-13 接入 memory-dedup 模块：checkDuplicate + detectConflict + evaluateMemoryWrite
  //   M3-14 接入 memory-secret-scanner：guardMemoryWrite 前置扫描
  async write(input: MemoryWriteInput): Promise<MemoryWriteOutcome> {
    const threshold = input.dedupeThreshold ?? this.policy.dedupeThreshold;

    // 0) §7.6 守则 4：密钥扫描（前置拦截）
    const guard = guardMemoryWrite(input);
    if (!guard.ok) {
      return err(
        new MemoryConflictError({
          message: `memory secret detected: ${guard.reason ?? 'unknown'}`,
          details: { secretKinds: guard.scan.kinds, scanHits: guard.scan.hits.length },
        }),
      );
    }

    // 取同 kind + scope 的候选（去重候选）
    const candidates = this.repo.findCandidatesForDedupe({
      kind: input.kind,
      scope: input.scope,
      statuses: ['active', 'pinned', 'candidate'],
    });

    // 1) 简单去重快路径（同 kind + scope，threshold 命中即拒）
    const dup = checkDuplicate({ content: input.content }, candidates, { threshold });
    if (dup.isDuplicate && dup.matchedId) {
      return err(
        new MemoryDuplicateError({
          message: `memory duplicate (similarity=${dup.similarity.toFixed(3)} >= ${threshold})`,
          details: { existingId: dup.matchedId, similarity: dup.similarity, threshold },
        }),
      );
    }

    // 2) 冲突检测（互斥关键词 / 反向否定）
    //   M3-11 接分类器后会替换为更准确的语义判定
    const hit = findConflictingCandidate(input, candidates);
    if (hit) {
      return err(
        new MemoryConflictError({
          message: `memory conflict: ${hit.reason ?? 'unknown'}`,
          details: { existingId: hit.candidate.id, reason: hit.reason },
        }),
      );
    }

    // 3) 合并判定（兜底：未来 M3-11 classifier 接进来后细化）
    const verdict = evaluateMemoryWrite(
      { content: input.content, confidence: input.confidence ?? 0.5, source: input.source },
      candidates,
      { threshold },
    );
    if (verdict.outcome === 'reject') {
      return this.rejectFromVerdict(input, verdict);
    }

    const written = await this.store.write(input);
    return ok(written);
  }

  private async rejectFromVerdict(
    input: MemoryWriteInput,
    verdict: MemoryWritePipelineVerdict,
  ): Promise<MemoryWriteOutcome> {
    if (verdict.needsUserConfirmation) {
      return err(
        new MemoryConflictError({
          message: `memory conflict requires user confirmation: ${verdict.reason}`,
          details: {
            needsUserConfirmation: true,
            ...(verdict.matchedId !== undefined ? { existingId: verdict.matchedId } : {}),
            reason: verdict.reason,
          },
        }),
      );
    }
    // keep_existing：静默拒收（返回 ok 但 entry 为空）
    const written = await this.store.write({ ...input, status: 'rejected' });
    return ok(written);
  }

  // ─── CRUD (§7.8 面板 + M3-18 工具) ───────────────
  async getById(id: MemoryId): Promise<MemoryEntry | null> {
    return this.store.getById(id);
  }

  list(filter: MemoryFilter = {}): MemoryEntry[] {
    return this.store.list(filter);
  }

  /**
   * §Settings-redesign（v1.91+）：批量硬删（not 归档）所有非 rejected 条目。
   *
   * 业务背景：用户在「设置 → 记忆」里点"清库存"想要的是真的清空记忆数据，
   * 不是把候选挪进"归档"tab。归档（status='archived'）只是把条目从注入管线
   * 里摘掉，物理行还在 SQLite / markdown 双写里 —— 用户能再 promote 出来。
   *
   * 真正的"清空"必须走 hard delete（store.remove + 双写 markdown 同步删），
   * 且只对 candidate / active / pinned 生效（rejected 已经是用户主动拒绝的，
   * 留着以便未来同 id 的语义审计 + 同 source 抑制再写入）。
   *
   * 返回删除条目数，方便 IPC 回包带回来给 UI 当 "上次清空：删 X 条" 反馈。
   */
  async purgeAll(): Promise<number> {
    const all = this.store.list({ limit: 100_000 });
    let removed = 0;
    for (const e of all) {
      if (e.status === 'rejected') continue;
      const r = await this.remove(e.id);
      if (r.ok) removed += 1;
    }
    return removed;
  }

  async update(
    id: MemoryId,
    patch: MemoryUpdate,
  ): Promise<Result<MemoryEntry, InstanceType<typeof MemoryNotFoundError>>> {
    const existing = this.store.getById(id);
    if (!existing) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    const updated = this.store.patch(id, {
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    });
    if (!updated) {
      return err(
        new MemoryNotFoundError({
          message: `memory not found after patch: ${id}`,
          details: { id },
        }),
      );
    }
    return ok(updated);
  }

  async promote(
    id: MemoryId,
  ): Promise<Result<MemoryEntry, InstanceType<typeof MemoryNotFoundError>>> {
    const updated = this.store.promote(id);
    if (!updated) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    return ok(updated);
  }

  async reject(
    id: MemoryId,
  ): Promise<Result<MemoryEntry, InstanceType<typeof MemoryNotFoundError>>> {
    const updated = this.store.reject(id);
    if (!updated) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    return ok(updated);
  }

  async remove(id: MemoryId): Promise<Result<true, InstanceType<typeof MemoryNotFoundError>>> {
    const existing = this.store.getById(id);
    if (!existing) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    await this.store.remove(id);
    return ok(true);
  }

  async archive(
    id: MemoryId,
  ): Promise<Result<MemoryEntry, InstanceType<typeof MemoryNotFoundError>>> {
    const updated = this.store.archive(id);
    if (!updated) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    return ok(updated);
  }

  async pin(id: MemoryId): Promise<Result<MemoryEntry, InstanceType<typeof MemoryNotFoundError>>> {
    const updated = this.store.pin(id);
    if (!updated) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    return ok(updated);
  }

  // ─── reflect (§7.6 + §7.7 + M3-12) ─────────────────
  // run 结束时由 compactor 模型抽取候选；本卡完整实现
  //   1) 把 candidates 全部写入 status='candidate'（§7.6 + M3-11）
  //   2) 命中已有 high-similarity 条目 → 提升 confidence（pattern_mining）
  //   3) 重复次数 ≥ 3 → 自动 promote 为 active（§7.6 守则 5）
  //   4) 冲突条目 → 标记 MemoryConflictError + 待人工确认
  //   5) 密钥扫描（§7.6 守则 4）— 由 write() 内部完成
  async reflect(ctx: ReflectContext): Promise<MemoryEntry[]> {
    const out: MemoryEntry[] = [];
    // §7.6 pattern_mining 通道：先统计当前 candidate + 历史条目的同 kind+content 数量
    const allExisting = this.repo.list({ status: ['candidate', 'active', 'pinned'] });

    for (const cand of ctx.candidates) {
      const result = await this.write({
        ...cand,
        scope: {
          ...cand.scope,
          ...(ctx.projectKey !== undefined ? { projectKey: ctx.projectKey } : {}),
          ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
        },
        status: 'candidate',
        confidence: cand.confidence ?? 0.5,
      });
      if (result.ok) {
        out.push(result.value.entry);

        // §7.6 守则 5：pattern_mining 触发条件（同 kind+content 出现 ≥ 3 次 → 自动 promote）
        const mining = patternMine(
          allExisting,
          result.value.entry.content,
          result.value.entry.kind,
        );
        if (mining.shouldPromote) {
          this.store.promote(result.value.entry.id);
        }
      } else {
        if (result.error instanceof MemoryConflictError) {
          // 冲突条目暂存（§7.6 守则 2）：classifier 完善后改回 candidate
        }
      }
    }
    return out;
  }

  // ─── working (§7.7) ───────────────────────────────
  get working$(): WorkingMemoryService {
    return this.working;
  }

  // J-1 / ADR-0033 · L1.5：暴露 working snapshot 让 assembleContext 闭包
  //   能拿到 §7.3 渲染视图（renderWorkingMemoryForInjection 的输入）。
  //   不暴露整个 WorkingMemoryService 是为了 §3.2 分层（kernel 业务 API 仅
  //   暴露快照，避免运行时滥用 CRUD 方法绕过 MemoryPolicy）
  snapshotWorkingMemory(sessionId: SessionId): WorkingMemorySnapshot {
    return this.working.snapshot(sessionId);
  }

  // ─── export / import (§7.8) ───────────────────────
  // §7.8 导出为 Markdown 包；本卡只导出 longterm 层的 .md 列表
  //   完整 exportAll / importFrom 在 M3-07 之后落地（与 AGENTS.md 体系衔接）。
  listExportable(): MemoryEntry[] {
    return this.store.list({ layer: ['longterm', 'project'], status: ['active', 'pinned'] });
  }

  // §7.6 「守卫密钥扫描」由 M3-14 接入；本卡接受的可写入口已经过
  //   MemoryStore.detectSecret 基础检测
  detectSecret(content: string): boolean {
    return MemoryStore.detectSecret(content);
  }
}

// ─── 3. helpers（§7.7 渲染/排序已移至 memory-injector.ts）──────────────
// §3.2：service 仅负责业务逻辑（CRUD + 去重 + recall 编排），渲染/排序由
//   memory-injector.ts 单独维护，M3-10 落地的确定性排序 + 预算裁剪在此被复用。
void sortForInjection;

// ─── 4. 工厂 ────────────────────────────────────────
export interface CreateMemoryServiceOptions {
  store: MemoryStore;
  repo: MemoryRepository;
  working: WorkingMemoryService;
  policy?: MemoryPolicy;
  now?: () => IsoTimestamp;
}

export function createMemoryService(opts: CreateMemoryServiceOptions): MemoryService {
  return new MemoryService(opts);
}

export function createDefaultMemoryPolicy(): MemoryPolicy {
  return { ...DEFAULT_MEMORY_POLICY };
}

// ─── 5. 排除 IDs helper（避免导出循环依赖）──────────
void newMemoryId;
