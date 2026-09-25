// SPEC §8.1 / §8.3 / §16.2 / §19 M3-05 — retrieval_search 三通道融合顶层
//   入口：接收 RetrievalSearchOptions，组装 3 个 ChannelSource，
//     调 retrieval.fusion.reciprocalRankFusion 融合
//     输出 RetrievalSearchResult（含每通道命中分布指标 metrics）
//
// 设计：contracts 提供 ChannelSource 接口 + RetrievalSearchOptions/Result；
//   retrieval 提供具体 ChannelSource（lexical / syntax / semantic）和顶层入口。
//   §3.2 DI：依赖（embedding / vector backend / ripgrep / symbol-indexer）
//   在 kernel runtime bootstrap（M1-21）注入。

import {
  type ChannelMetrics,
  type ChannelName,
  type ChannelSource,
  type EmbeddingBackend,
  type EmbeddingModelSpec,
  type Result,
  type RetrievalHit,
  type RetrievalInternalError,
  RetrievalNoBackendError,
  RetrievalQueryInvalidError,
  type RetrievalSearchOptions,
  type RetrievalSearchResult,
  type VectorBackend,
} from '@shanhai/contracts';
import { computeChannelMetrics, type FusedItem, reciprocalRankFusion } from '../fusion/rrf.ts';
import {
  type SemanticChannelSource,
  tryCreateSemanticSource,
} from '../semantic/semantic-search.ts';

// ─── 1. lexical source（rg / ripgrep 包装）──────────────────
//   M2-10 已实现 RgAdapter.search，返回 AsyncIterable<RgHit>。
//   本卡不重复 ripgrep 集成测试，只做 ChannelSource 接口适配。
export interface LexicalSourceOptions {
  // 由 runtime 注入 ripgrep adapter；本卡不直接 import @shanhai/retrieval/rg/ripgrep.ts
  //   因为那个文件是适配器（副作用 spawn ripgrep），单测层用 InMemoryLexicalSource
  fetchItems: (query: string, topK: number) => Promise<Array<{ id: string; payload: unknown }>>;
}

export class LexicalChannelSource implements ChannelSource {
  readonly name = 'lexical' as const;
  enabled: boolean;
  private readonly fetchItems: LexicalSourceOptions['fetchItems'];
  constructor(opts: LexicalSourceOptions) {
    this.fetchItems = opts.fetchItems;
    this.enabled = true;
  }
  setEnabled(v: boolean): void {
    this.enabled = v;
  }
  async fetch(
    query: string,
    topK: number,
  ): Promise<Result<Array<{ id: string; payload: unknown }>, never>> {
    if (!this.enabled) return { ok: true, value: [] };
    return { ok: true, value: await this.fetchItems(query, topK) };
  }
}

// ─── 2. syntax source（SymbolIndexer.listSymbolsByName/PathPrefix 包装）───
//   同 lexical：本卡用回调方式注入，让单测可独立构造 InMemorySyntaxSource。
export interface SyntaxSourceOptions {
  fetchItems: (query: string, topK: number) => Promise<Array<{ id: string; payload: unknown }>>;
}

export class SyntaxChannelSource implements ChannelSource {
  readonly name = 'syntax' as const;
  enabled: boolean;
  private readonly fetchItems: SyntaxSourceOptions['fetchItems'];
  constructor(opts: SyntaxSourceOptions) {
    this.fetchItems = opts.fetchItems;
    this.enabled = true;
  }
  setEnabled(v: boolean): void {
    this.enabled = v;
  }
  async fetch(
    query: string,
    topK: number,
  ): Promise<Result<Array<{ id: string; payload: unknown }>, never>> {
    if (!this.enabled) return { ok: true, value: [] };
    return { ok: true, value: await this.fetchItems(query, topK) };
  }
}

// ─── 3. semantic source：直接用 M3-05 的 SemanticChannelSource
//    （与 semantic-search.ts 同名类合并；此处 re-export 给检索层使用）

// ─── 4. RetrievalService 顶层 ────────────────────────────────
export interface RetrievalServiceOptions {
  lexical: ChannelSource | null;
  syntax: ChannelSource | null;
  semantic: ChannelSource | null;
  defaultRrfK?: number;
  // 用于 §5.6.4 通道状态决策（运行时注入；若未提供则跳过三向校验）
  reconcileSemantic?: () => boolean;
}

type DegradationReason = 'channel_disabled' | 'backend_unavailable' | 'index_incompatible';

interface ChannelGating {
  lexical: boolean;
  syntax: boolean;
  semantic: boolean;
  degradationReason: DegradationReason | undefined;
}

interface ChannelFetch {
  name: ChannelName;
  items: Array<{ id: string; payload: unknown }>;
}

function initialDegradationReason(
  semanticRequested: boolean,
  semanticEnabled: boolean,
  semanticSource: ChannelSource | null,
): DegradationReason | undefined {
  // channels.semantic=true 但 source 缺失（null）或 source.enabled=false → backend_unavailable
  if (semanticRequested && !semanticEnabled) return 'backend_unavailable';
  // channels.semantic=false 是用户/配置显式选择 → channel_disabled
  if (!semanticRequested && semanticSource) return 'channel_disabled';
  return undefined;
}

export class RetrievalService {
  private readonly opts: RetrievalServiceOptions;
  private readonly defaultRrfK: number;

  constructor(opts: RetrievalServiceOptions) {
    this.opts = opts;
    this.defaultRrfK = opts.defaultRrfK ?? 60;
  }

  // §8.3 / §16.2 / §19 M3-05 验收：通道命中分布指标可见
  async search(
    options: RetrievalSearchOptions,
  ): Promise<
    Result<
      RetrievalSearchResult,
      InstanceType<
        | typeof RetrievalInternalError
        | typeof RetrievalNoBackendError
        | typeof RetrievalQueryInvalidError
      >
    >
  > {
    // 0) 参数校验
    if (!options.query || options.query.trim().length === 0) {
      return {
        ok: false,
        error: new RetrievalQueryInvalidError({
          message: 'retrieval_search query is empty',
        }),
      };
    }

    // 1) 通道开关（§5.6.4）
    const gating = this.resolveChannels(options);

    // 2) 至少一个通道 enabled（否则返回 NO_BACKEND）
    if (!gating.lexical && !gating.syntax && !gating.semantic) {
      return {
        ok: false,
        error: new RetrievalNoBackendError({
          message: 'retrieval_search has no enabled channel',
          details: { channels: options.channels },
        }),
      };
    }

    // 3) 拉取三通道数据（每通道 topK）
    const topK = options.topK;
    const channels = await this.fetchChannels(options.query, topK, gating);

    // 4) §8.3 RRF 融合
    const fused = this.fuseChannels(channels, options, topK);

    // 5) 命中分布指标（§8.3 / §16.2 channel_hit_distribution）
    const metrics = this.buildMetrics(channels, fused, gating);

    // 6) 拼成 RetrievalHit[]（payload 含 file/line/snippet）
    const hits: RetrievalHit[] = fused.slice(0, topK).map((f) => this.toHit(f));
    const degradationReason = gating.degradationReason;
    return {
      ok: true,
      value: {
        hits,
        metrics,
        degraded: gating.semantic === false && options.channels.semantic === true,
        ...(degradationReason !== undefined ? { degradationReason } : {}),
      },
    };
  }

  // §5.6.4：channels.semantic=false → 强制 semantic 通道 disabled；
  //   §5.6.4 不一致 → reconcile 回调返回 false → 同样 disabled。
  private resolveChannels(options: RetrievalSearchOptions): ChannelGating {
    const semanticRequested = options.channels.semantic;
    let semantic = (this.opts.semantic?.enabled ?? false) && semanticRequested;
    let degradationReason = initialDegradationReason(
      semanticRequested,
      semantic,
      this.opts.semantic,
    );
    if (this.opts.reconcileSemantic && semanticRequested && !this.opts.reconcileSemantic()) {
      semantic = false;
      degradationReason = 'index_incompatible';
    }
    return {
      lexical: (this.opts.lexical?.enabled ?? false) && options.channels.lexical,
      syntax: (this.opts.syntax?.enabled ?? false) && options.channels.syntax,
      semantic,
      degradationReason,
    };
  }

  private async fetchChannels(
    query: string,
    topK: number,
    gating: ChannelGating,
  ): Promise<ChannelFetch[]> {
    return Promise.all([
      this.fetchChannel('lexical', gating.lexical ? this.opts.lexical : null, query, topK),
      this.fetchChannel('syntax', gating.syntax ? this.opts.syntax : null, query, topK),
      this.fetchChannel('semantic', gating.semantic ? this.opts.semantic : null, query, topK),
    ]);
  }

  private async fetchChannel(
    name: ChannelName,
    source: ChannelSource | null,
    query: string,
    topK: number,
  ): Promise<ChannelFetch> {
    if (!source) return { name, items: [] };
    const r = await source.fetch(query, topK);
    return { name, items: r.ok ? r.value : [] };
  }

  private fuseChannels(
    channels: readonly ChannelFetch[],
    options: RetrievalSearchOptions,
    topK: number,
  ): FusedItem<{ id: string; payload: unknown }>[] {
    const itemsById = new Map<string, { item: { id: string; payload: unknown } }>();
    for (const ch of channels) {
      for (const it of ch.items) {
        const cur = itemsById.get(it.id);
        if (!cur) itemsById.set(it.id, { item: it });
      }
    }
    return reciprocalRankFusion({
      channels: channels
        .filter((c) => c.items.length > 0)
        .map((c) => ({ name: c.name, items: [...itemsById.values()].map((v) => v.item) })),
      k: options.rrfK ?? this.defaultRrfK,
      weights: options.weights,
      topK,
    });
  }

  private buildMetrics(
    channels: readonly ChannelFetch[],
    fused: FusedItem<{ id: string; payload: unknown }>[],
    gating: ChannelGating,
  ): ChannelMetrics[] {
    const rawMetrics = computeChannelMetrics({
      channels: channels.map((c) => ({ name: c.name, items: c.items })),
      fused,
    });
    return rawMetrics.map((m) => this.toChannelMetric(m, gating));
  }

  private toChannelMetric(
    m: ReturnType<typeof computeChannelMetrics>[number],
    gating: ChannelGating,
  ): ChannelMetrics {
    const channel = m.channel as ChannelName;
    return {
      channel,
      enabled: this.channelEnabled(channel, gating.lexical, gating.syntax, gating.semantic),
      totalRanked: m.totalRanked,
      inTopK: m.inTopK,
      topScore: m.topScore,
    };
  }

  private channelEnabled(name: ChannelName, l: boolean, sy: boolean, sm: boolean): boolean {
    switch (name) {
      case 'lexical':
        return l;
      case 'syntax':
        return sy;
      case 'semantic':
        return sm;
    }
  }

  // payload 由 lexical / syntax / semantic source 自定义；这里只提取常见字段
  private toHit(f: FusedItem<{ id: string; payload: unknown }>): RetrievalHit {
    const p = (f.item.payload ?? {}) as {
      filePath?: string;
      startLine?: number;
      endLine?: number;
      snippet?: string;
      symbol?: { name: string; kind: string; container?: string };
    };
    const channelScores: { lexical?: number; syntax?: number; semantic?: number } = {};
    if (f.channels.includes('lexical')) channelScores.lexical = f.score;
    if (f.channels.includes('syntax')) channelScores.syntax = f.score;
    if (f.channels.includes('semantic')) channelScores.semantic = f.score;
    return {
      id: f.item.id,
      filePath: p.filePath ?? '',
      startLine: p.startLine ?? 0,
      endLine: p.endLine ?? 0,
      snippet: p.snippet ?? '',
      score: f.score,
      channelScores,
      ...(p.symbol !== undefined ? { symbol: p.symbol } : {}),
    };
  }
}

// ─── 5. 工厂：标准三通道装配（§3.2 DI 入口）───────────────────
export interface CreateRetrievalServiceOptions {
  lexical?: ChannelSource | null;
  syntax?: ChannelSource | null;
  semantic?: ChannelSource | null;
  defaultRrfK?: number;
  reconcileSemantic?: () => boolean;
}

export function createRetrievalService(opts: CreateRetrievalServiceOptions): RetrievalService {
  return new RetrievalService({
    lexical: opts.lexical ?? null,
    syntax: opts.syntax ?? null,
    semantic: opts.semantic ?? null,
    ...(opts.defaultRrfK !== undefined ? { defaultRrfK: opts.defaultRrfK } : {}),
    ...(opts.reconcileSemantic !== undefined ? { reconcileSemantic: opts.reconcileSemantic } : {}),
  });
}

export function createSemanticSourceFromContext(
  ctx: {
    embedding?: EmbeddingBackend;
    embeddingSpec?: EmbeddingModelSpec;
    vector?: VectorBackend;
  },
  projectKey: string,
): SemanticChannelSource | null {
  return tryCreateSemanticSource(ctx, projectKey);
}
