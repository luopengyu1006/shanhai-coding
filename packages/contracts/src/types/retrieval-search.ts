// SPEC §8.1 / §8.3 / §16.2 / §19 M3-05 — retrieval_search 三通道融合契约
//   三通道：lexical（ripgrep） + syntax（tree-sitter 符号） + semantic（embedding 向量）
//   融合：M2-13 RRF（k=60，权重可配）
//   通道命中分布指标可见（computeChannelMetrics → telemetry channel_hit_distribution）
//   §5.6.4 三向不一致时语义通道 disabled，retrieval_search 自动退化为双通道
//
// 设计：contracts 提供抽象接口 + 通用 helper；retrieval 提供具体实现。
//   不直接持有 better-sqlite3 / @huggingface/transformers 等运行时资源（§3.2 DI）。

import type { Result } from './../errors/result.ts';
import type { EmbeddingModelSpec } from './model.ts';
import type { EmbeddingBackend } from './provider.ts';
import type { VectorBackend } from './vector.ts';

// Re-export EmbeddingBackend so retrieval can import it directly from contracts.
//   (EmbeddingBackend lives in types/provider.ts since M2-01; we forward here for symmetry.)
export type { EmbeddingBackend };

// ─── 1. 通道命中 ───────────────────────────────────────────
// §8.3 channelScores：每个通道对该命中的贡献（RRF 加权后的 0..1 分数）。
//   不出现的通道不写入 key —— §5.6.4 semantic disabled 时 result.channelScores 不含 semantic。
export interface ChannelScores {
  lexical?: number;
  syntax?: number;
  semantic?: number;
}

export type ChannelName = 'lexical' | 'syntax' | 'semantic';

// ─── 2. 检索命中 ───────────────────────────────────────────
// 与 §8.1 RetrievalHit 对齐；channelScores 标记 §5.6.4 行为。
export interface RetrievalHit {
  id: string; // 命中条目 id；通常 = chunkId 或 symbolId
  filePath: string;
  startLine: number;
  endLine: number;
  snippet: string;
  score: number; // 融合后 0..1
  channelScores: ChannelScores;
  symbol?: { name: string; kind: string; container?: string };
}

// ─── 3. 检索选项 / 结果 ───────────────────────────────────────────
export interface RetrievalSearchOptions {
  projectKey: string;
  query: string;
  // 通道开关（§16.2 默认 lexical + syntax；semantic 默认关闭需 §5.6.1 用户确认）
  channels: {
    lexical: boolean;
    syntax: boolean;
    semantic: boolean;
  };
  // 权重（§16.2 默认 lexical=1.0 / syntax=1.0 / semantic=1.0；外部可调）
  weights: {
    lexical: number;
    syntax: number;
    semantic: number;
  };
  // §8.3 RRF k；默认 60
  rrfK: number;
  topK: number;
  // §5.6.4：语义通道 disabled 时的退化（无需显式设置，由 channels.semantic=false 触发）
  // §16.2 budgetTokensRatio 0..1：结果渲染进上下文占总 token 预算的比例（默认 0.06）
  budgetTokensRatio?: number;
}

export interface ChannelMetrics {
  channel: ChannelName;
  enabled: boolean;
  totalRanked: number;
  inTopK: number;
  topScore: number;
}

export interface RetrievalSearchResult {
  hits: RetrievalHit[];
  // 通道命中分布（§8.3 / §16.2 / §19 M3-05 验收「通道命中分布指标可见」）
  metrics: ChannelMetrics[];
  // §8.3 融合是否退化：仅当 semantic.enabled=true 且 backend 不可用时降级
  degraded: boolean;
  // semantic 不可用的原因（仅 degraded=true 时非 null）
  degradationReason?: 'channel_disabled' | 'backend_unavailable' | 'index_incompatible';
}

export type RetrievalSearchError =
  | 'E_RETRIEVAL_QUERY_INVALID'
  | 'E_RETRIEVAL_NO_BACKEND'
  | 'E_RETRIEVAL_INTERNAL';

// ─── 4. 通道 source 抽象（retrieval 实现 3 种）───────────────
//   §8.3 三通道 source 返回 ranked item（id + 排序位置由各自 channel 决定）。
//   semantic source 把 query text → vector → vector backend.search → 命中。
export interface ChannelSource {
  name: ChannelName;
  enabled: boolean;
  // 可选：运行时切换 enabled（§5.6.4 dim mismatch 时由上层 setEnabled(false) 禁用通道）
  setEnabled?(v: boolean): void;
  // 返回 topK 排序后的命中列表；每项至少含 id 用于 RRF 关联。
  fetch(
    query: string,
    topK: number,
  ): Promise<Result<Array<{ id: string; payload: unknown }>, never>>;
}

// ─── 5. 三通道 source 工厂 ─────────────────────────────
//   contracts 暴露「如何构造 source」的契约 + 工具；retrieval 在 DI 时组合。
export interface RetrievalServiceOptions {
  lexical: ChannelSource | null;
  syntax: ChannelSource | null;
  semantic: ChannelSource | null;
  defaultWeights: { lexical: number; syntax: number; semantic: number };
  defaultRrfK: number;
}

export interface RetrievalSearchContext {
  // 用于构造 semantic source 的依赖（§3.2 DI）
  embedding?: EmbeddingBackend;
  embeddingSpec?: EmbeddingModelSpec;
  vector?: VectorBackend;
}

// §8.3：默认 RRF K（与 §16.2 retrieval.rrfK 默认值对齐）
export const DEFAULT_RRF_K = 60;
// §16.2 默认权重（每个通道贡献 1.0，可外部覆盖）
export const DEFAULT_WEIGHTS = { lexical: 1.0, syntax: 1.0, semantic: 1.0 } as const;

// §8.3 / §5.6.4：通道命中分布归一化（仅 inTopK 维度便于 UI）
export interface ChannelShare {
  channel: ChannelName;
  share: number;
}
export function normalizeMetrics(metrics: ChannelMetrics[]): ChannelShare[] {
  const totalInTop = metrics.reduce((s, m) => s + (m.enabled ? m.inTopK : 0), 0);
  if (totalInTop === 0) return [];
  return metrics.map((m) => ({ channel: m.channel, share: m.inTopK / totalInTop }));
}

// §5.6.4 §16.2：根据 channels.enabled 推导出 disabled channels 列表
export function disabledChannels(opts: RetrievalSearchOptions): ChannelName[] {
  const out: ChannelName[] = [];
  if (!opts.channels.lexical) out.push('lexical');
  if (!opts.channels.syntax) out.push('syntax');
  if (!opts.channels.semantic) out.push('semantic');
  return out;
}
