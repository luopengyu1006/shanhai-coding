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
  type MemoryConsolidationReport,
  MemoryDuplicateError,
  type MemoryEntry,
  type MemoryExposureView,
  type MemoryFeedbackInput,
  type MemoryFilter,
  type MemoryId,
  type MemoryInjection,
  MemoryNotFoundError,
  type MemoryPolicy,
  type MemoryQuery,
  type MemoryRecallHitMeta,
  type MemoryReviewAction,
  type MemoryReviewItem,
  type MemoryScope,
  type MemoryStatus,
  type MemoryUpdate,
  type MemoryWriteInput,
  type MemoryWriteResult,
  newMemoryId,
  ok,
  type ReflectContext,
  type Result,
  type RunId,
  type SessionId,
  type WorkingMemorySnapshot,
} from '@shanhai/contracts';
import type {
  MemoryGovernanceRepository,
  MemoryRepository,
  MemorySearchRepository,
} from '@shanhai/storage';
import { MemoryAttributionService } from './memory-attribution.ts';
import type { MemoryConsolidationService } from './memory-consolidation.ts';
import {
  checkDuplicate,
  detectConflict,
  evaluateMemoryWrite,
  type MemoryWritePipelineVerdict,
} from './memory-dedup.ts';
import { patternMine } from './memory-extractor.ts';
import {
  estimateEntryTokens,
  type MemoryInjectionBudget,
  MemoryInjector,
  type MemoryRelevance,
  sortForInjection,
} from './memory-injector.ts';
import { scanForInstructionInjection } from './memory-instruction-scanner.ts';
import { type MemoryEmbeddingPort, recallMemories } from './memory-recall-engine.ts';
import { guardMemoryWrite, scanMemoryContent } from './memory-secret-scanner.ts';
import { MemoryStore } from './memory-store.ts';
import {
  matchMemoryTriggers,
  renderTriggerHints,
  type TriggerContext,
  validateMemoryTrigger,
} from './memory-trigger.ts';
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
  // P1：FTS / 向量索引（缺省 = 退回按 layer 的旧召回路径）
  search?: MemorySearchRepository;
  // P1：embedding 通道（缺省 = 只用 FTS + 先验）
  embedding?: MemoryEmbeddingPort;
  // P3：归因服务（缺省按 repo + search 自动构造）
  attribution?: MemoryAttributionService;
  // P4：待确认队列（冲突 / 固化不确定时入队）
  governance?: MemoryGovernanceRepository;
  // P4：固化服务（聚类摘要 / 矛盾裁决 / AGENTS 提案）
  consolidation?: MemoryConsolidationService;
}

// P0：一次 recall 的曝光上下文（写入 memory_exposure，归因/调优的前提）
export interface MemoryRecallExposureContext {
  sessionId: SessionId;
  runId?: RunId;
  turnIndex?: number;
  zone?: 'pack' | 'volatile' | 'trigger';
  // false = 影子召回（注入开关关闭时仍跑召回并记录，用于评估）
  injected: boolean;
}

export interface MemoryRecallOptions {
  budget?: MemoryInjectionBudget;
  relevance?: MemoryRelevance[];
  // 最终注入条数（hybrid 路径生效；缺省 8）
  topK?: number;
  // 影子召回（注入关闭）时跳过 query embedding，避免无收益的模型推理开销
  skipEmbedding?: boolean;
  // 已在 Stable Pack 里的条目不再走 Volatile Slice（避免重复注入 / 重复曝光）
  excludeEntryIds?: readonly MemoryId[];
  exposure?: MemoryRecallExposureContext;
}

type MemoryWriteError = InstanceType<typeof MemoryDuplicateError | typeof MemoryConflictError>;
type MemoryWriteOutcome = Result<MemoryWriteResult, MemoryWriteError>;

const MEMORY_STATUSES: readonly MemoryStatus[] = [
  'candidate',
  'active',
  'pinned',
  'archived',
  'rejected',
];

function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === 'string' && (MEMORY_STATUSES as readonly string[]).includes(value);
}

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
  private readonly search: MemorySearchRepository | undefined;
  private readonly embedding: MemoryEmbeddingPort | undefined;
  private readonly attribution: MemoryAttributionService;
  private readonly governance: MemoryGovernanceRepository | undefined;
  private readonly consolidation: MemoryConsolidationService | undefined;
  // P0：同一 run + turn + entry 只记一次曝光（assembleContext 每个 LLM 请求都会调 recall）
  private readonly exposureKeys = new Set<string>();
  private exposureKeyOrder: string[] = [];
  // P4：同一 run + turn 只做一次归档影子召回（assemble 每轮会多次 recall）
  private lastArchivedProbeKey: string | null = null;

  constructor(deps: MemoryServiceDeps) {
    this.store = deps.store;
    this.repo = deps.repo;
    this.working = deps.working;
    this.policy = deps.policy ?? DEFAULT_MEMORY_POLICY;
    this.now = deps.now ?? (() => new Date().toISOString() as IsoTimestamp);
    this.search = deps.search;
    this.embedding = deps.embedding;
    this.attribution =
      deps.attribution ??
      new MemoryAttributionService({
        repo: deps.repo,
        ...(deps.search ? { index: deps.search } : {}),
        now: this.now,
      });
    this.governance = deps.governance;
    this.consolidation = deps.consolidation;
  }

  // ─── recall (§7.7) ───────────────────────────────
  // §7.7 注入预算：`cfg.memory.injectionCap`（默认 0.05 × window）
  //   超预算时按 `score = confidence*0.4 + relevance*0.45 + recency*0.15` 排序取 top
  //
  // P1：text 非空且装配了 search 索引 → 走 hybrid recall（FTS + 向量 + 先验 + MMR）；
  //   否则退回旧的「按 layer 取候选」路径（保证单测 / 未装配检索层时行为不变）。
  async recall(q: MemoryQuery, opts?: MemoryRecallOptions): Promise<MemoryInjection> {
    const layer = q.layer ?? ['longterm', 'project'];
    const budget: MemoryInjectionBudget = opts?.budget ?? {
      contextWindowTokens: 32_000,
      capTokens: Math.floor(32_000 * this.policy.injectionCapRatio),
    };
    const injection =
      this.search !== undefined && q.text.trim().length > 0
        ? await this.recallHybrid(q, layer, budget, opts)
        : this.recallFallback(q, layer, budget, opts);
    this.recordExposure(injection, opts?.exposure);
    // P4：归档条目影子召回（只记录、不注入）；30 天内命中 3 次 → 复活
    this.probeArchived(q, opts?.exposure);
    return injection;
  }

  /**
   * 归档条目不可注入，但仍参与「影子召回」：
   *   - 记录 zone='archived_probe' 的曝光（injected=0），供 §8.5 复活判定
   *   - 达到 30 天 3 次后把状态改回 candidate
   * 写失败不影响主链路。
   */
  private probeArchived(q: MemoryQuery, ctx: MemoryRecallExposureContext | undefined): void {
    if (!this.search || !ctx || q.text.trim().length === 0) return;
    // assembleContext 同一轮会多次 recall（工具续轮）：同一 run+turn 只查一次 FTS
    const probeKey = [
      ctx.runId ?? '',
      ctx.sessionId,
      String(ctx.turnIndex ?? 0),
      q.scope.projectKey ?? '',
      q.scope.userId ?? '',
      q.text,
    ].join('|');
    if (probeKey === this.lastArchivedProbeKey) return;
    this.lastArchivedProbeKey = probeKey;
    try {
      const hits = this.search.searchFts(q.text, {
        scope: q.scope,
        limit: 3,
        statuses: ['archived'],
      });
      if (hits.length === 0) return;
      const rows: Array<{
        runId?: string;
        sessionId: string;
        entryId: string;
        turnIndex: number;
        zone: string;
        rank: number;
        score: number;
        channels: { fts: number; vector: number; prior: number };
        tokens: number;
        injected: boolean;
      }> = [];
      hits.forEach((hit, i) => {
        const entry = this.store.getById(hit.id);
        if (!entry) return;
        const row = {
          ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
          sessionId: ctx.sessionId,
          entryId: hit.id,
          turnIndex: ctx.turnIndex ?? 0,
          zone: 'archived_probe',
          rank: i + 1,
          score: 0,
          channels: { fts: 1, vector: 0, prior: 0 },
          tokens: estimateEntryTokens(entry),
          injected: false,
        };
        if (this.markExposureOnce(row)) rows.push(row);
      });
      if (rows.length > 0) this.search.logExposures(rows);
      // 复活判定放在曝光落库之后；失败静默
      for (const hit of hits) {
        if (!this.attribution.shouldResurrect(hit.id)) continue;
        this.store.patch(hit.id, { status: 'candidate' });
      }
    } catch {
      // 影子召回是增强项
    }
  }

  private async recallHybrid(
    q: MemoryQuery,
    layers: readonly ('working' | 'longterm' | 'project')[],
    budget: MemoryInjectionBudget,
    opts?: MemoryRecallOptions,
  ): Promise<MemoryInjection> {
    const excluded = new Set<string>(opts?.excludeEntryIds ?? []);
    const hits = (
      await recallMemories(this.search as MemorySearchRepository, {
        text: q.text,
        layers,
        scope: q.scope,
        candidateLimit: Math.max(q.limit, 60),
        topK: opts?.topK ?? 8,
        minConfidence: q.minConfidence,
        ...(q.kind ? { kinds: q.kind } : {}),
        ...(this.embedding && opts?.skipEmbedding !== true ? { embedding: this.embedding } : {}),
        now: this.now,
      })
    ).filter((h) => !excluded.has(h.entry.id));

    const injector = new MemoryInjector();
    const result = injector.inject(
      {
        candidates: hits.map((h) => h.entry),
        relevance:
          opts?.relevance ?? hits.map((h) => ({ entryId: h.entry.id, relevance: h.score })),
      },
      { budget },
    );
    // 只保留最终 kept 条目的 meta（预算裁剪后条目可能变少）
    const kept = new Set(result.entries.map((e) => e.id));
    const meta: MemoryRecallHitMeta[] = hits
      .filter((h) => kept.has(h.entry.id))
      .map((h, i) => ({
        entryId: h.entry.id,
        rank: i + 1,
        score: h.score,
        channels: h.channels,
      }));
    return { ...result, hits: meta };
  }

  private recallFallback(
    q: MemoryQuery,
    layer: readonly ('working' | 'longterm' | 'project')[],
    budget: MemoryInjectionBudget,
    opts?: MemoryRecallOptions,
  ): MemoryInjection {
    const limit = Math.min(q.limit, 100);
    const candidates: MemoryEntry[] = [];
    for (const l of layer) {
      candidates.push(...this.store.recall({ layer: l, scope: q.scope, limit }));
    }
    const filtered = candidates
      .filter((e) => !(opts?.excludeEntryIds ?? []).includes(e.id))
      .filter((e) => e.confidence >= q.minConfidence)
      .filter((e) => !q.kind || q.kind.includes(e.kind))
      .filter((e) => e.status !== 'rejected' && e.status !== 'archived');

    const injector = new MemoryInjector();
    return injector.inject(
      {
        candidates: filtered,
        ...(opts?.relevance ? { relevance: opts.relevance } : {}),
      },
      { budget },
    );
  }

  // P0：曝光日志 + hit 计数。写失败不影响召回（§0.1 hard rule 10）。
  private recordExposure(
    injection: MemoryInjection,
    ctx: MemoryRecallExposureContext | undefined,
  ): void {
    if (!ctx || !this.search) return;
    try {
      const metaById = new Map((injection.hits ?? []).map((h) => [h.entryId as string, h]));
      const rows = injection.entries
        .map((entry, i) => {
          const meta = metaById.get(entry.id as string);
          return {
            ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
            sessionId: ctx.sessionId,
            entryId: entry.id,
            turnIndex: ctx.turnIndex ?? 0,
            zone: ctx.zone ?? 'volatile',
            rank: meta?.rank ?? i + 1,
            score: meta?.score ?? entry.confidence,
            channels: meta?.channels ?? { fts: 0, vector: 0, prior: 0 },
            tokens: estimateEntryTokens(entry),
            injected: ctx.injected,
          };
        })
        .filter((row) => this.markExposureOnce(row));
      if (rows.length === 0) return;
      this.search.logExposures(rows);
      // 只在「首次曝光」时累加 hit_count，避免同一次 assemble 的工具续轮把计数刷爆
      if (ctx.injected) {
        for (const row of rows) this.store.recordHit(row.entryId);
      }
    } catch {
      // 观测链路失败不影响主链路
    }
  }

  // 返回 true = 首次见到（应写入）；重复键返回 false。
  //   键维度：session + run + turn + entry + zone + injected。
  //   注：hit_count 仍按 injected 状态计（即使日志去重），避免每轮重复 ++。
  private markExposureOnce(row: {
    runId?: string;
    sessionId: string;
    entryId: string;
    turnIndex: number;
    zone: string;
    injected: boolean;
  }): boolean {
    const key = `${row.sessionId}|${row.runId ?? ''}|${row.turnIndex}|${row.entryId}|${row.zone}|${row.injected}`;
    if (this.exposureKeys.has(key)) return false;
    this.exposureKeys.add(key);
    this.exposureKeyOrder.push(key);
    if (this.exposureKeyOrder.length > 4000) {
      const drop = this.exposureKeyOrder.splice(0, 1000);
      for (const k of drop) this.exposureKeys.delete(k);
    }
    return true;
  }

  // P1：写入后异步补建向量索引（失败不影响记忆写入）
  private async indexEntry(entry: MemoryEntry): Promise<boolean> {
    if (!this.search || !this.embedding) return false;
    try {
      const text = entry.detail ? `${entry.content}\n${entry.detail}` : entry.content;
      const vector = await this.embedding.embed(text, 'memory');
      if (!vector || vector.length === 0) return false;
      this.search.upsertVector(entry.id, this.embedding.model, vector.length, vector);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * P1：为历史条目补建向量（启动时后台跑，限制批量避免阻塞交互）。
   *   返回 indexed / skipped，便于启动日志观测。
   */
  async backfillVectors(limit = 200): Promise<{ indexed: number; skipped: number }> {
    if (!this.search || !this.embedding) return { indexed: 0, skipped: 0 };
    const ids = this.search.listEntryIdsWithoutVector(limit);
    let indexed = 0;
    for (const id of ids) {
      const entry = this.store.getById(id);
      if (!entry) continue;
      if (await this.indexEntry(entry)) indexed += 1;
      // ONNX 编码是 CPU 密集型：每条之间让出 EventLoop，避免启动期卡顿
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return { indexed, skipped: ids.length - indexed };
  }

  // P1：启动时对账 FTS 行数（历史数据升级 / 外部写入兜底）
  ensureSearchIndex(): { rebuilt: boolean; indexed: number } {
    if (!this.search) return { rebuilt: false, indexed: 0 };
    return this.search.ensureFtsIndexed();
  }

  /**
   * P1/P3：清理过期观测数据（曝光 + 归因）。
   *   启动时调用一次即可；返回删除行数，便于日志观测。
   *   保留窗口内仍需支撑 utility EMA 与「为什么注入」。
   */
  pruneTelemetry(opts?: { retentionDays?: number; limit?: number }): {
    exposures: number;
    outcomes: number;
  } {
    if (!this.search) return { exposures: 0, outcomes: 0 };
    const days = opts?.retentionDays ?? 30;
    const limit = opts?.limit ?? 5000;
    const before = new Date(Date.parse(this.now()) - days * 24 * 60 * 60 * 1000).toISOString();
    return {
      exposures: this.search.pruneExposures(before, limit),
      outcomes: this.search.pruneOutcomes(before, limit),
    };
  }

  // ─── P3 价值闭环 ──────────────────────────────────
  // 显式点赞 / 点踩：写入 memory_outcome 并更新 utility / confidence / status
  async feedback(input: MemoryFeedbackInput, sessionId?: SessionId): Promise<Result<MemoryEntry>> {
    const existing = this.store.getById(input.id);
    if (!existing) {
      return err(
        new MemoryNotFoundError({
          message: `memory not found: ${input.id}`,
          details: { id: input.id },
        }),
      );
    }
    const sid = sessionId ?? existing.scope.sessionId ?? ('ui' as SessionId);
    if (input.source === 'model') {
      // 模型工具调用是弱信号：避免「模型自述有用」把 utility 刷高
      this.attribution.applySignal({
        signal: input.signal === 'useful' ? 'model_reported_useful' : 'model_reported_not_useful',
        sessionId: sid,
        entryId: input.id,
        ...(input.note ? { note: input.note } : {}),
      });
    } else {
      this.attribution.feedback({
        id: input.id,
        signal: input.signal,
        sessionId: sid,
        ...(input.note ? { note: input.note } : {}),
      });
    }
    const updated = this.store.getById(input.id);
    if (!updated) {
      return err(
        new MemoryNotFoundError({
          message: `memory not found after feedback: ${input.id}`,
          details: { id: input.id },
        }),
      );
    }
    return ok(updated);
  }

  // 「为什么注入这条」：最近 10 次曝光（status / 通道贡献 / 是否真的注入）
  why(id: MemoryId): MemoryExposureView[] {
    return this.search?.listExposuresByEntry(id, 10) ?? [];
  }

  // P3：Stable Pack 曝光（常驻前缀里的条目也要能被归因）
  //   * 不累加 hit_count：pack 每个 run 都在，累加会让 hitCount 失去区分度
  //   * zone='pack'，channels.prior=1（它是被编译进常驻包，而非语义召回）
  logPackExposure(input: {
    sessionId: SessionId;
    runId?: RunId;
    turnIndex?: number;
    entryIds: readonly MemoryId[];
    tokens?: number;
  }): void {
    if (!this.search || input.entryIds.length === 0) return;
    try {
      const perEntryTokens = Math.ceil((input.tokens ?? 0) / input.entryIds.length);
      const rows = input.entryIds
        .map((entryId, i) => ({
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          sessionId: input.sessionId,
          entryId,
          turnIndex: input.turnIndex ?? 0,
          zone: 'pack',
          rank: i + 1,
          score: 1,
          channels: { fts: 0, vector: 0, prior: 1 },
          tokens: perEntryTokens,
          injected: true,
        }))
        .filter((row) => this.markExposureOnce(row));
      if (rows.length > 0) this.search.logExposures(rows);
    } catch {
      // 观测链路失败不影响主链路
    }
  }

  // run 成功 → 对本次 run 曝光过的条目 +0.4（系统弱信号）
  async recordRunOutcome(input: {
    runId: RunId;
    sessionId: SessionId;
    success: boolean;
  }): Promise<void> {
    if (!input.success) return;
    this.attribution.recordRunSuccess({ runId: input.runId, sessionId: input.sessionId });
  }

  // 新用户消息出现纠正 → 惩罚上一 run 曝光过的条目
  // P4：scope 用于「同一偏好重复提出」的相似记忆降权
  async attributeUserMessage(input: {
    sessionId: SessionId;
    currentRunId?: RunId;
    text: string;
    scope?: MemoryScope;
  }): Promise<void> {
    this.attribution.attributeUserMessage({
      sessionId: input.sessionId,
      ...(input.currentRunId !== undefined ? { currentRunId: input.currentRunId } : {}),
      text: input.text,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
    });
  }

  // ─── P4 触发式记忆 ────────────────────────────────
  //   command / error_signature / file_glob 命中 → 1-3 条提示（≤200 tokens）
  matchTriggerHints(input: {
    scope: MemoryScope;
    context: TriggerContext;
    sessionId?: SessionId;
    runId?: RunId;
    turnIndex?: number;
  }): { block: string; entries: MemoryEntry[] } {
    try {
      const candidates = this.repo.listWithTriggers(input.scope);
      const matches = matchMemoryTriggers(candidates, input.context);
      const rendered = renderTriggerHints(matches);
      if (rendered.entries.length > 0 && this.search && input.sessionId) {
        const rows = rendered.entries.map((entry, i) => ({
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          sessionId: input.sessionId as string,
          entryId: entry.id,
          turnIndex: input.turnIndex ?? 0,
          zone: 'trigger',
          rank: i + 1,
          score: 1,
          channels: { fts: 0, vector: 0, prior: 1 },
          tokens: estimateEntryTokens(entry),
          injected: true,
        }));
        const fresh = rows.filter((row) => this.markExposureOnce(row));
        if (fresh.length > 0) this.search.logExposures(fresh);
      }
      return rendered;
    } catch {
      // 触发式记忆是增强项
      return { block: '', entries: [] };
    }
  }

  // ─── P4 固化 / 待确认 / 回滚 ──────────────────────
  async consolidate(
    scopeKey: string,
    scope: MemoryScope,
    opts: { dryRun?: boolean } = {},
  ): Promise<MemoryConsolidationReport> {
    if (!this.consolidation) {
      return {
        scopeKey,
        dryRun: opts.dryRun === true,
        clusters: 0,
        merged: 0,
        conflicted: 0,
        reviewQueued: 0,
        archived: 0,
        canonicalIds: [],
        proposals: [],
      };
    }
    return this.consolidation.consolidate({
      scopeKey,
      scope,
      ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
    });
  }

  listReviewQueue(scopeKey: string): MemoryReviewItem[] {
    return this.consolidation?.listReviewQueue(scopeKey) ?? [];
  }

  resolveReview(input: {
    id: string;
    action: MemoryReviewAction;
    scopeKey: string;
  }): Promise<MemoryReviewItem | null> {
    return this.consolidation?.resolveReview(input) ?? Promise.resolve(null);
  }

  rollbackConsolidation(recordId: string): Promise<boolean> {
    return this.consolidation?.rollback(recordId) ?? Promise.resolve(false);
  }

  proposeAgentsMd(scopeKey: string, scope: MemoryScope) {
    return this.consolidation?.buildProposals(scopeKey, scope) ?? [];
  }

  // P4：冲突入待确认队列（失败不影响写入语义）
  private enqueueConflictReview(
    input: MemoryWriteInput,
    existingId: MemoryId,
    reason: string | undefined,
  ): void {
    if (!this.governance) return;
    try {
      this.governance.enqueueReview({
        scopeKey: this.scopeKeyOf(input.scope),
        kind: input.kind,
        reason: 'conflict',
        entryIds: [existingId],
        suggestedAction: 'keep_a',
        summary: `新记忆与既有条目冲突：${input.content}${reason ? ` (${reason})` : ''}`,
      });
    } catch {
      // 队列写失败不阻塞写入判定
    }
  }

  private scopeKeyOf(scope: MemoryScope): string {
    // 与 runtime 的 Pack scopeKey 保持一致：项目键直接使用 projectKey
    return scope.projectKey ?? `user:${scope.userId ?? 'local'}`;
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

    // 0.5) P4：指令注入扫描 —— 所有来源都扫。
    //   早期只拦自动来源，但 memory_write 把模型写入标记为 user_explicit，
    //   等于给了模型一条绕过通道；现在高置信注入一律拒绝（标签逃逸也属于此类）。
    {
      const scan = scanForInstructionInjection(
        input.detail ? `${input.content}\n${input.detail}` : input.content,
      );
      if (!scan.ok) {
        return err(
          new MemoryConflictError({
            message: 'memory rejected: instruction-injection pattern detected',
            details: { instructionScan: scan.hits, source: input.source.type },
          }),
        );
      }
    }

    // 0.6) P4：触发器校验（长度 / 正则可编译 / ReDoS）
    if (input.trigger) {
      const triggerCheck = validateMemoryTrigger(input.trigger);
      if (!triggerCheck.ok) {
        return err(
          new MemoryConflictError({
            message: `memory trigger rejected: ${triggerCheck.reason}`,
            details: { triggerReason: triggerCheck.reason, triggerType: input.trigger.type },
          }),
        );
      }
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
      // P4：进入待确认队列，用户可在设置面板裁决
      this.enqueueConflictReview(input, hit.candidate.id, hit.reason);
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
    // P1：向量索引是渐进增强——失败只影响语义通道，不影响记忆写入
    await this.indexEntry(written.entry);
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
      const r = await this.remove(e.id, { emitDeleteSignal: false });
      if (r.ok) removed += 1;
    }
    return removed;
  }

  async update(
    id: MemoryId,
    patch: MemoryUpdate,
    opts: { emitEditSignal?: boolean } = {},
  ): Promise<
    Result<MemoryEntry, InstanceType<typeof MemoryNotFoundError | typeof MemoryConflictError>>
  > {
    const existing = this.store.getById(id);
    if (!existing) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    // 编辑同样要过写入守则：长度 / 密钥 / 指令注入 / 状态与置信度合法性。
    //   否则 memory_update 会成为绕过 memory_write 校验的后门。
    const nextContent = patch.content ?? existing.content;
    const nextDetail = patch.detail ?? existing.detail ?? '';
    if (nextContent.trim().length === 0) {
      return err(
        new MemoryConflictError({
          message: 'memory content cannot be empty',
          details: { id },
        }),
      );
    }
    if (nextContent.length > 300) {
      return err(
        new MemoryConflictError({
          message: `memory content exceeds 300 chars (got ${nextContent.length})`,
          details: { id },
        }),
      );
    }
    if (patch.confidence !== undefined && !(patch.confidence >= 0 && patch.confidence <= 1)) {
      return err(
        new MemoryConflictError({
          message: 'confidence must be within [0, 1]',
          details: { id, confidence: patch.confidence },
        }),
      );
    }
    if (patch.status !== undefined && !isMemoryStatus(patch.status)) {
      return err(
        new MemoryConflictError({
          message: `invalid memory status: ${String(patch.status)}`,
          details: { id, status: patch.status },
        }),
      );
    }
    const secret = scanMemoryContent(nextContent);
    const secretDetail = nextDetail ? scanMemoryContent(nextDetail) : null;
    if (secret.hasSecret || secretDetail?.hasSecret === true) {
      return err(
        new MemoryConflictError({
          message: 'memory rejected: secret pattern detected',
          details: { id, secretKinds: [...secret.kinds, ...(secretDetail?.kinds ?? [])] },
        }),
      );
    }
    const instruction = scanForInstructionInjection(
      nextDetail ? `${nextContent}\n${nextDetail}` : nextContent,
    );
    if (!instruction.ok) {
      return err(
        new MemoryConflictError({
          message: 'memory rejected: instruction-injection pattern detected',
          details: { id, instructionScan: instruction.hits },
        }),
      );
    }
    const contentChanged =
      (patch.content !== undefined && patch.content !== existing.content) ||
      (patch.detail !== undefined && patch.detail !== existing.detail);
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
    // 内容可能变化 → 重建该条向量（失败不影响更新）
    if (patch.content !== undefined || patch.detail !== undefined) {
      await this.indexEntry(updated);
    }
    // P3/P4：用户手动编辑 → 正向信号（模型工具编辑不参与，避免自激）
    if (contentChanged && opts.emitEditSignal !== false) {
      this.attribution.applySignal({
        signal: 'user_edit',
        sessionId: existing.scope.sessionId ?? ('ui' as SessionId),
        entryId: id,
      });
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

  async remove(
    id: MemoryId,
    opts: { emitDeleteSignal?: boolean } = {},
  ): Promise<Result<true, InstanceType<typeof MemoryNotFoundError>>> {
    const existing = this.store.getById(id);
    if (!existing) {
      return err(new MemoryNotFoundError({ message: `memory not found: ${id}`, details: { id } }));
    }
    // P3/P4：用户手动删除 → 负向信号（必须在删除前写，条目随后不存在）
    if (opts.emitDeleteSignal !== false) {
      try {
        this.attribution.applySignal({
          signal: 'user_delete',
          sessionId: existing.scope.sessionId ?? ('ui' as SessionId),
          entryId: id,
        });
      } catch {
        // 归因失败不阻塞删除
      }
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
  search?: MemorySearchRepository;
  embedding?: MemoryEmbeddingPort;
  attribution?: MemoryAttributionService;
  governance?: MemoryGovernanceRepository;
  consolidation?: MemoryConsolidationService;
}

export function createMemoryService(opts: CreateMemoryServiceOptions): MemoryService {
  return new MemoryService(opts);
}

export function createDefaultMemoryPolicy(): MemoryPolicy {
  return { ...DEFAULT_MEMORY_POLICY };
}

// ─── 5. 排除 IDs helper（避免导出循环依赖）──────────
void newMemoryId;
