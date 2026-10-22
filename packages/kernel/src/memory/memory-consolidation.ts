// P4 — 记忆固化（§8.4）
//
//   触发：每 N 个 run / candidate 过多 / 空闲 / 用户点「整理记忆」。
//
//   流程（本实现为确定性版本，不依赖 LLM；可通过 summarize 端口接入便宜模型）：
//     1) 按 scope + kind 聚类（优先向量余弦，缺省退化为词元 Jaccard）
//     2) 簇内 ≥ minClusterSize：先做矛盾裁决；无矛盾则合并成 canonical
//     3) 写 canonical（active/candidate）→ 原条目归档 → 记录可回滚的映射
//     4) 项目级结论生成 AGENTS.md 提案（只提案，不写仓库）
//
//   安全边界：
//     * 合并内容重新跑指令注入扫描；命中高置信注入 → 整簇跳过
//     * pinned 永不参与合并 / 归档
//     * 回滚：归档 canonical，按记录恢复 sources 原状态

import { randomUUID } from 'node:crypto';
import type {
  MemoryAgentsProposal,
  MemoryConsolidationRecord,
  MemoryConsolidationReport,
  MemoryEntry,
  MemoryId,
  MemoryKind,
  MemoryReviewAction,
  MemoryReviewItem,
  MemoryReviewStatus,
  MemoryScope,
  MemoryStatus,
} from '@shanhai/contracts';
import type {
  MemoryGovernanceRepository,
  MemoryRepository,
  MemorySearchRepository,
} from '@shanhai/storage';
import { cosineSimilarity, tokenizeForMemoryFts } from '@shanhai/storage';
import { detectConflict } from './memory-dedup.ts';
import { scanForInstructionInjection } from './memory-instruction-scanner.ts';
import type { MemoryEmbeddingPort } from './memory-recall-engine.ts';
import type { MemoryStore } from './memory-store.ts';

export interface ConsolidationConfig {
  minClusterSize: number;
  // 向量余弦阈值（有 embedding 时）
  similarity: number;
  // 词元 Jaccard 阈值（无 embedding 时）
  lexicalSimilarity: number;
  maxCandidates: number;
  maxClustersPerCycle: number;
  // 项目级结论：至少多少条支持才生成 AGENTS.md 提案
  projectProposalSupport: number;
}

export const DEFAULT_CONSOLIDATION_CONFIG: ConsolidationConfig = {
  minClusterSize: 3,
  similarity: 0.88,
  lexicalSimilarity: 0.62,
  maxCandidates: 200,
  maxClustersPerCycle: 20,
  projectProposalSupport: 3,
};

export interface ConsolidationDeps {
  store: MemoryStore;
  repo: MemoryRepository;
  search: MemorySearchRepository;
  governance: MemoryGovernanceRepository;
  embedding?: MemoryEmbeddingPort;
  now?: () => Date;
  config?: Partial<ConsolidationConfig>;
  // 可选：接入便宜模型做摘要；返回 null = 放弃该簇
  summarize?: (
    entries: readonly MemoryEntry[],
    kind: MemoryKind,
  ) => Promise<{ content: string; detail?: string; confidence?: number } | null>;
}

export interface ConsolidateOptions {
  scopeKey: string;
  scope: MemoryScope;
  dryRun?: boolean;
}

export class MemoryConsolidationService {
  private readonly deps: ConsolidationDeps;
  private readonly config: ConsolidationConfig;
  private readonly now: () => Date;
  // 进程内串行队列（手动 + 自动固化）
  private queue: Promise<unknown> = Promise.resolve();

  constructor(deps: ConsolidationDeps) {
    this.deps = deps;
    this.config = { ...DEFAULT_CONSOLIDATION_CONFIG, ...(deps.config ?? {}) };
    this.now = deps.now ?? (() => new Date());
  }

  async consolidate(opts: ConsolidateOptions): Promise<MemoryConsolidationReport> {
    // 进程内串行：手动「整理并写入」和后台每 20 run 的自动固化不会重叠。
    const task = this.queue.then(() => this.runConsolidate(opts));
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async runConsolidate(opts: ConsolidateOptions): Promise<MemoryConsolidationReport> {
    const dryRun = opts.dryRun === true;
    // 跨进程租约锁：desktop 与 memoryd 同时整理同一个 scope 时只允许一个执行。
    //   dry-run 不写库，但仍然读一份可能正在被合并的快照，因此同样加锁。
    const owner = `con-${randomUUID()}`;
    const lockName = `consolidate:${opts.scopeKey}`;
    if (!this.deps.governance.tryAcquireJobLock(lockName, owner)) {
      return {
        scopeKey: opts.scopeKey,
        dryRun,
        skipped: true,
        clusters: 0,
        merged: 0,
        conflicted: 0,
        reviewQueued: 0,
        archived: 0,
        canonicalIds: [],
        proposals: [],
      };
    }
    try {
      const candidates = this.deps.search
        .listCandidates({
          layers: ['longterm', 'project'],
          scope: opts.scope,
          statuses: ['active', 'candidate'],
          limit: this.config.maxCandidates,
        })
        .filter((e) => e.status !== 'pinned');

      const vectors = await this.embedAll(candidates);
      // 关键：按 layer + scope + kind 分组，绝不把「项目级约定」和「用户级偏好」合并。
      //   合并后的 canonical 会继承代表条目的 scope，跨作用域合并会造成项目约定泄漏
      //   到其他项目，或用户级偏好被降级成单项目记忆。
      const byCluster = groupByClusterScope(candidates);
      const report: MemoryConsolidationReport = {
        scopeKey: opts.scopeKey,
        dryRun,
        clusters: 0,
        merged: 0,
        conflicted: 0,
        reviewQueued: 0,
        archived: 0,
        canonicalIds: [],
        proposals: [],
      };

      for (const entries of byCluster.values()) {
        if (report.clusters >= this.config.maxClustersPerCycle) break;
        const kind = entries[0]?.kind;
        if (!kind) continue;
        const clusters = this.cluster(entries, vectors);
        for (const cluster of clusters) {
          if (report.clusters >= this.config.maxClustersPerCycle) break;
          if (cluster.length < this.config.minClusterSize) continue;
          report.clusters += 1;

          const conflict = findConflictPair(cluster);
          if (conflict) {
            const queued = await this.resolveConflict(
              { kind, a: conflict[0], b: conflict[1], cluster },
              opts,
              report,
            );
            if (queued) report.reviewQueued += 1;
            continue;
          }

          const merged = await this.mergeCluster(cluster, opts, report);
          if (merged) report.merged += 1;
        }
      }

      report.proposals = this.buildProposals(opts.scopeKey, opts.scope, candidates);
      return report;
    } finally {
      this.deps.governance.releaseJobLock(lockName, owner);
    }
  }

  // ─── 待确认队列 ──────────────────────────────────
  listReviewQueue(scopeKey: string, status: MemoryReviewStatus = 'pending'): MemoryReviewItem[] {
    return this.deps.governance.listReviews(scopeKey, status);
  }

  async resolveReview(input: {
    id: string;
    action: MemoryReviewAction;
    scopeKey: string;
  }): Promise<MemoryReviewItem | null> {
    const item = this.deps.governance.getReview(input.id);
    if (!item) return null;
    if (item.status !== 'pending') return null;
    if (item.scopeKey !== input.scopeKey) return null;

    switch (input.action) {
      case 'keep_a':
        await this.archiveMany(item.entryIds.slice(1));
        break;
      case 'keep_b':
        await this.archiveMany(item.entryIds.slice(0, 1));
        break;
      case 'discard':
        await this.archiveMany(item.entryIds);
        break;
      case 'merge':
        for (const id of item.entryIds) {
          const entry = this.deps.repo.getById(id);
          if (!entry) continue;
          this.deps.repo.updateUtility(id, {
            utility: entry.utility ?? 0.5,
            confirmations: entry.confirmations ?? 0,
            contradictions: (entry.contradictions ?? 0) + 1,
            confidence: Math.max(0.3, entry.confidence * 0.95),
            status: 'candidate',
          });
        }
        break;
    }
    return this.deps.governance.resolveReview(
      input.id,
      input.action === 'discard' ? 'rejected' : 'approved',
    );
  }

  // ─── 回滚 ────────────────────────────────────────
  async rollback(recordId: string): Promise<boolean> {
    const record = this.deps.governance.getConsolidation(recordId);
    if (!record || record.revertedAt) return false;
    const canonical = this.deps.repo.getById(record.canonicalId);
    if (canonical && canonical.status !== 'pinned') {
      this.deps.store.archive(canonical.id);
    }
    for (const id of record.sourceIds) {
      const previous = record.sourceStatuses?.[id] ?? 'candidate';
      this.deps.store.patch(id, { status: previous });
    }
    this.deps.governance.markReverted(recordId);
    return true;
  }

  listConsolidations(scopeKey: string): MemoryConsolidationRecord[] {
    return this.deps.governance.listConsolidations(scopeKey);
  }

  // ─── AGENTS.md 提案（只生成文本，不写仓库）──────────
  buildProposals(
    scopeKey: string,
    scope: MemoryScope,
    extra: readonly MemoryEntry[] = [],
  ): MemoryAgentsProposal[] {
    const entries = [
      ...this.deps.repo.list({
        layer: ['project'],
        status: ['active', 'pinned'],
        ...(scope.projectKey ? { scope: { projectKey: scope.projectKey } } : {}),
        limit: 500,
      }),
      ...extra.filter((e) => e.layer === 'project'),
    ];
    const seen = new Set<string>();
    const grouped = new Map<MemoryKind, string[]>();
    for (const e of entries) {
      const key = `${e.kind}|${e.content.trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const list = grouped.get(e.kind) ?? [];
      list.push(e.content.trim());
      grouped.set(e.kind, list);
    }

    const proposals: MemoryAgentsProposal[] = [];
    for (const [kind, contents] of grouped) {
      if (contents.length < this.config.projectProposalSupport) continue;
      if (kind !== 'project_convention' && kind !== 'decision') continue;
      const markdown = [
        `### ${kind === 'decision' ? '项目决策' : '项目约定'}`,
        ...contents.map((c) => `- ${c}`),
        '',
      ].join('\n');
      proposals.push({ kind, content: contents.join(' / '), support: contents.length, markdown });
    }
    if (proposals.length === 0) return [];
    const header = [
      `# AGENTS.md 提案（${scopeKey}）`,
      '',
      '<!-- 由记忆固化生成；请人工审阅后再合并到 AGENTS.md。本工具不会自动修改仓库文件。 -->',
      '',
    ].join('\n');
    const firstProposal = proposals[0];
    if (firstProposal) {
      proposals[0] = { ...firstProposal, markdown: `${header}${firstProposal.markdown}` };
    }
    return proposals;
  }

  // ─── 内部：合并 / 裁决 ───────────────────────────
  private async mergeCluster(
    cluster: readonly MemoryEntry[],
    opts: ConsolidateOptions,
    report: MemoryConsolidationReport,
  ): Promise<boolean> {
    const representative = pickRepresentative(cluster);
    const summarized = await this.trySummarize(cluster, representative.kind);
    const content = (summarized?.content ?? representative.content).slice(0, 300);
    if (content.trim().length === 0) return false;

    const scan = scanForInstructionInjection(content);
    if (!scan.ok) return false;

    const supports = cluster.reduce((n, e) => n + 1 + (e.confirmations ?? 0), 0);
    const avgConfidence =
      cluster.reduce((n, e) => n + e.confidence, 0) / Math.max(1, cluster.length);
    const avgUtility =
      cluster.reduce((n, e) => n + (e.utility ?? 0.5), 0) / Math.max(1, cluster.length);
    const status: MemoryStatus =
      supports >= 3 && (summarized?.confidence ?? avgConfidence) >= 0.6 ? 'active' : 'candidate';

    if (opts.dryRun) {
      report.canonicalIds.push(representative.id);
      return true;
    }

    const detail =
      summarized?.detail ??
      `合并自 ${cluster.length} 条记忆：${cluster.map((e) => e.id).join(', ')}`;
    let created: MemoryEntry;
    try {
      const result = await this.deps.store.write({
        layer: representative.layer,
        kind: representative.kind,
        content,
        detail: detail.slice(0, 500),
        scope: representative.scope,
        status,
        confidence: clamp01(summarized?.confidence ?? avgConfidence),
        source: { type: 'pattern_mining', occurrences: cluster.length },
        tags: unique(cluster.flatMap((e) => e.tags)),
      });
      created = result.entry;
    } catch {
      // 密钥 / 长度 / 去重失败：整簇跳过（不破坏原条目）
      return false;
    }

    this.deps.repo.updateUtility(created.id, {
      utility: clamp01(avgUtility),
      confirmations: Math.max(0, supports - 1),
      contradictions: 0,
      confidence: clamp01(summarized?.confidence ?? avgConfidence),
      status,
    });

    const sourceStatuses: Record<string, string> = {};
    for (const e of cluster) {
      sourceStatuses[e.id] = e.status;
      this.deps.store.archive(e.id);
      report.archived += 1;
    }
    const firstSource = cluster[0];
    if (firstSource) this.deps.repo.setSupersedes(created.id, firstSource.id);
    this.deps.governance.recordConsolidation({
      scopeKey: opts.scopeKey,
      canonicalId: created.id,
      sourceIds: cluster.map((e) => e.id),
      sourceStatuses,
      strategy: 'merge',
    });
    report.canonicalIds.push(created.id);
    return true;
  }

  private async resolveConflict(
    input: { kind: MemoryKind; a: MemoryEntry; b: MemoryEntry; cluster: readonly MemoryEntry[] },
    opts: ConsolidateOptions,
    report: MemoryConsolidationReport,
  ): Promise<boolean> {
    report.conflicted += 1;
    const { a, b } = input;
    const aExplicit = a.source.type === 'user_explicit';
    const bExplicit = b.source.type === 'user_explicit';

    // 双方都是用户显式写入 → 不自动裁决，进入待确认队列
    if (aExplicit && bExplicit) {
      if (opts.dryRun) return true;
      const queued = this.deps.governance.enqueueReview({
        scopeKey: opts.scopeKey,
        kind: input.kind,
        reason: 'conflict',
        entryIds: [a.id, b.id],
        suggestedAction: 'keep_a',
        summary: `两条用户显式记忆冲突：${a.content} ↔ ${b.content}`,
      });
      return queued !== null;
    }

    // 一方显式 → 显式胜出；都不是显式 → 比较 utility，差距不足则入队
    let winner: MemoryEntry | null = null;
    let loser: MemoryEntry | null = null;
    if (aExplicit !== bExplicit) {
      winner = aExplicit ? a : b;
      loser = aExplicit ? b : a;
    } else {
      const ua = a.utility ?? 0.5;
      const ub = b.utility ?? 0.5;
      if (Math.abs(ua - ub) >= 0.2) {
        winner = ua > ub ? a : b;
        loser = ua > ub ? b : a;
      }
    }

    if (!winner || !loser) {
      if (opts.dryRun) return true;
      const queued = this.deps.governance.enqueueReview({
        scopeKey: opts.scopeKey,
        kind: input.kind,
        reason: 'conflict',
        entryIds: [a.id, b.id],
        suggestedAction: 'keep_a',
        summary: `无法自动裁决：${a.content} ↔ ${b.content}`,
      });
      // 无法判定时两条都降权（§6.4）
      for (const e of [a, b]) {
        this.deps.repo.updateUtility(e.id, {
          utility: clamp01((e.utility ?? 0.5) - 0.05),
          confirmations: e.confirmations ?? 0,
          contradictions: (e.contradictions ?? 0) + 1,
          confidence: Math.max(0.2, e.confidence * 0.95),
        });
      }
      return queued !== null;
    }

    if (opts.dryRun) return false;
    this.deps.store.archive(loser.id);
    report.archived += 1;
    const winnerAfter = this.deps.repo.getById(winner.id);
    if (winnerAfter) {
      this.deps.repo.updateUtility(winner.id, {
        utility: clamp01(Math.max(winnerAfter.utility ?? 0.5, 0.6)),
        confirmations: (winnerAfter.confirmations ?? 0) + 1,
        contradictions: winnerAfter.contradictions ?? 0,
        confidence: clamp01(Math.max(winnerAfter.confidence, 0.6)),
      });
    }
    this.deps.governance.recordConsolidation({
      scopeKey: opts.scopeKey,
      canonicalId: winner.id,
      sourceIds: [loser.id],
      sourceStatuses: { [loser.id]: loser.status },
      strategy: 'conflict_resolve',
    });
    return false;
  }

  private async archiveMany(ids: readonly MemoryId[]): Promise<void> {
    for (const id of ids) {
      const entry = this.deps.repo.getById(id);
      if (!entry || entry.status === 'pinned') continue;
      this.deps.store.archive(id);
    }
  }

  private async trySummarize(
    cluster: readonly MemoryEntry[],
    kind: MemoryKind,
  ): Promise<{ content: string; detail?: string; confidence?: number } | null> {
    if (!this.deps.summarize) return null;
    try {
      return await this.deps.summarize(cluster, kind);
    } catch {
      return null;
    }
  }

  // ─── 内部：聚类 / 向量 ───────────────────────────
  private cluster(
    entries: readonly MemoryEntry[],
    vectors: Map<string, readonly number[]> | null,
  ): MemoryEntry[][] {
    // 连通分量（union-find）：A≈B、A≈C 但 B≉C 时仍归为同一簇。
    //   纯贪心在线聚类会因插入顺序把 B 单独留下，导致「三个相似条目合并失败」。
    const threshold = this.threshold(vectors);
    const parent = entries.map((_, i) => i);
    const find = (i: number): number => {
      let root = i;
      while (parent[root] !== root) root = parent[root] as number;
      let cur = i;
      while (parent[cur] !== cur) {
        const next = parent[cur] as number;
        parent[cur] = root;
        cur = next;
      }
      return root;
    };
    const union = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i];
        const b = entries[j];
        if (a && b && this.similarity(a, b, vectors) >= threshold) union(i, j);
      }
    }
    const groups = new Map<number, MemoryEntry[]>();
    entries.forEach((entry, i) => {
      const root = find(i);
      const list = groups.get(root) ?? [];
      list.push(entry);
      groups.set(root, list);
    });
    return [...groups.values()];
  }

  private threshold(vectors: Map<string, readonly number[]> | null): number {
    return vectors ? this.config.similarity : this.config.lexicalSimilarity;
  }

  private similarity(
    a: MemoryEntry,
    b: MemoryEntry,
    vectors: Map<string, readonly number[]> | null,
  ): number {
    const va = vectors?.get(a.id);
    const vb = vectors?.get(b.id);
    if (va && vb && va.length === vb.length) return cosineSimilarity(va, vb);
    return jaccard(a.content, b.content);
  }

  private async embedAll(
    entries: readonly MemoryEntry[],
  ): Promise<Map<string, readonly number[]> | null> {
    const embedding = this.deps.embedding;
    if (!embedding || entries.length === 0 || entries.length > 80) return null;
    const out = new Map<string, readonly number[]>();
    try {
      for (const e of entries) {
        const vec = await embedding.embed(
          e.detail ? `${e.content}\n${e.detail}` : e.content,
          'memory',
        );
        if (!vec || vec.length === 0) return null;
        out.set(e.id, vec);
      }
    } catch {
      return null;
    }
    return out;
  }
}

// ─── helpers ─────────────────────────────────────────
// 聚类分组键：layer + 作用域 + kind。
//   scope 规则与 recall 保持一致：有 projectKey = 项目级；否则 user 级。
function groupByClusterScope(entries: readonly MemoryEntry[]): Map<string, MemoryEntry[]> {
  const map = new Map<string, MemoryEntry[]>();
  for (const e of entries) {
    const scopeKey = e.scope.projectKey
      ? `project:${e.scope.projectKey}`
      : `user:${e.scope.userId ?? 'local'}`;
    const key = `${e.layer}|${scopeKey}|${e.kind}`;
    const list = map.get(key) ?? [];
    list.push(e);
    map.set(key, list);
  }
  return map;
}

function findConflictPair(cluster: readonly MemoryEntry[]): [MemoryEntry, MemoryEntry] | null {
  for (let i = 0; i < cluster.length; i += 1) {
    for (let j = i + 1; j < cluster.length; j += 1) {
      const a = cluster[i];
      const b = cluster[j];
      if (a && b && detectConflict(a, b).isConflict) return [a, b];
    }
  }
  return null;
}

function pickRepresentative(cluster: readonly MemoryEntry[]): MemoryEntry {
  const sorted = [...cluster].sort((a, b) => {
    const ua = a.utility ?? 0.5;
    const ub = b.utility ?? 0.5;
    if (ua !== ub) return ub - ua;
    if (a.confidence !== b.confidence) return b.confidence - a.confidence;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return sorted[0] as MemoryEntry;
}

function jaccard(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 && tb.size === 0) return 1;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function tokenize(s: string): string[] {
  // 复用 FTS 的「汉字 bigram + 英文词」分词，避免整句中文被当成一个 token
  return tokenizeForMemoryFts(s);
}

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0;
  return Math.max(0, Math.min(1, v));
}
