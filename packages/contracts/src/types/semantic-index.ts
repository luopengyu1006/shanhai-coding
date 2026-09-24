// SPEC §5.6.2 / §5.6.4 / §8.4 / §16.2 / §19 M3-04 — 语义索引服务契约
//   验收点：
//     * 10 万 chunk 索引可中断续跑
//     * 建库前执行 §5.6.4 三向维度校验；落库记录 embedding_backend/model/dims
//     * index_chunk.content 存原文不含前缀（§5.6.2 约束 2）
//     * 后台限速 backgroundEmbeddingRateLimit（默认 20 chunk/s）
//     * 切换后端后旧库被拒并要求显式重建
//
// 设计：contracts 提供抽象接口；retrieval 提供具体实现；
//   VectorSink 抽象「写向量到 vec0 虚拟表」的真实存储，services 由调用方注入
//   （与 §3.2 DI 一致）。语义索引服务不直接持有 better-sqlite3 句柄。

import type { Result } from '../errors/result.ts';
import {
  type ChunkerParserUnavailableError,
  type ChunkingFailedError,
  type EmbeddingChunkTooLongError,
  type EmbeddingPrefixViolationError,
  IndexBackendMismatchError,
  type IndexPrefixViolationError,
} from './../errors/shanhai-error.ts';
import type { ChunkerOptions, ChunkStats, Language } from './chunk.ts';
import type { EmbeddingModelSpec } from './model.ts';
import type { EmbeddingBackend } from './provider.ts';

// ─── 1. 索引状态 ──────────────────────────────────────────────
export type IndexState =
  | 'idle' // 未启动或已完成
  | 'running' // 正在构建
  | 'paused' // 用户暂停
  | 'stopped' // 用户停止（与 idle 不同——stopped 不可恢复）
  | 'failed'; // 失败（带 error）；可 reset() 回 idle

export interface IndexProgress {
  state: IndexState;
  total: number; // 计划处理 chunk 总数（最近一次 buildAll/appendChunks 的输入）
  done: number; // 已处理（包含成功 + 失败）
  succeeded: number;
  failed: number;
  rateLimitPerSec: number;
  // 上一条已发生的错误（便于 UI 提示）
  lastError?: { code: string; message: string };
}

// ─── 2. 索引计划 ──────────────────────────────────────────────
//   SemanticIndexService 不直接持有数据库——通过 callbacks / sinks 注入。
//   设计：append 入参 = 字符串 + 元数据；底层调用 chunker（§M3-03）+ embedding（§M3-02）
//   + VectorSink 写库。
export interface IndexInputItem {
  id: string; // chunk id（uuid v7）
  projectKey: string;
  source: string; // 源码片段（chunk 输出前的内容）
  path: string; // 文件相对路径
  startLine: number;
  endLine: number;
  language: Language;
}

export interface IndexSinkBatch {
  // 持久化原文（§5.6.2 约束 2：不含前缀）
  writeOriginalChunk(item: IndexInputItem, originalContent: string): Promise<void>;
  // 写向量（VectorBackend 输出的 number[]）—— 由 VectorSink 内部决定存到 vec0 还是内存
  writeVector(
    chunkId: string,
    projectKey: string,
    vector: readonly number[],
    metadata?: Record<string, unknown>,
  ): Promise<void>;
  // 标记 meta（一次性写入 embedding_backend/model/dims）
  initMeta(
    projectKey: string,
    spec: { backend: 'api' | 'local'; model: string; dims: number },
  ): Promise<void>;
  // 读 meta（启动时校验）
  readMeta(projectKey: string): Promise<{ backend: string; model: string; dims: number } | null>;
}

// ─── 3. SemanticIndexService 接口 ──────────────────────────────
export interface SemanticIndexServiceOptions {
  projectKey: string;
  spec: EmbeddingModelSpec;
  embedding: EmbeddingBackend;
  sink: IndexSinkBatch;
  // §16.2 默认 20 chunk/s
  rateLimitPerSec: number;
  // chunker 选项（M3-03）：chunkTargetTokens 必须 < spec.maxInputTokens
  chunker: ChunkerOptions;
}

export interface SemanticIndexService {
  readonly projectKey: string;
  readonly spec: EmbeddingModelSpec;
  readonly progress: IndexProgress;

  // 启动前：三向维度校验（§5.6.4）。一致返回 ok；不一致时返回 IndexBackendMismatchError。
  init(): Promise<Result<IndexProgress, IndexErrorInstance>>;

  // 全量构建：对一组 IndexInputItem 全部 chunk + embed + 写库
  buildAll(items: readonly IndexInputItem[]): Promise<Result<IndexProgress, IndexErrorInstance>>;

  // 增量构建：单次入一批（M3-04 后通常由文件监听触发）
  appendChunks(
    items: readonly IndexInputItem[],
  ): Promise<Result<IndexProgress, IndexErrorInstance>>;

  // 用户控制
  pause(): void;
  resume(): void;
  stop(): void;
  reset(): void;

  // 当前进度（快照）
  snapshot(): IndexProgress;
}

// §3.3 Result<T, E = ShanhaiError> 要求 E 是 ShanhaiError 实例类型。
//   M3-04 暴露的 Error 类型别名（用 InstanceType<typeof X> 与 isolatedModules + verbatimModuleSyntax 兼容）。
export type IndexBackendMismatchErrorInstance = InstanceType<typeof IndexBackendMismatchError>;
export type IndexErrorInstance =
  | InstanceType<typeof IndexBackendMismatchError>
  | InstanceType<typeof IndexPrefixViolationError>
  | InstanceType<typeof EmbeddingPrefixViolationError>
  | InstanceType<typeof EmbeddingChunkTooLongError>
  | InstanceType<typeof ChunkingFailedError>
  | InstanceType<typeof ChunkerParserUnavailableError>;

// ─── 4. 三向校验（§5.6.4）──────────────────────────────────
// §5.6.4：stored vs expected 三向校验
export interface IndexDimensionTriple {
  stored: { backend: string; model: string; dims: number } | null;
  expected: { backend: 'api' | 'local'; model: string; dims: number };
}

export function verifyIndexDimensionTriple(
  triple: IndexDimensionTriple,
): Result<true, InstanceType<typeof IndexBackendMismatchError>> {
  if (triple.stored === null) {
    return { ok: true, value: true };
  }
  const mismatched =
    triple.stored.backend !== triple.expected.backend ||
    triple.stored.model !== triple.expected.model ||
    triple.stored.dims !== triple.expected.dims;
  if (!mismatched) return { ok: true, value: true };
  return {
    ok: false,
    error: new IndexBackendMismatchError({
      message: `vector index spec mismatch: stored=${triple.stored.backend}/${triple.stored.model}/${triple.stored.dims}D vs expected=${triple.expected.backend}/${triple.expected.model}/${triple.expected.dims}D`,
      details: { stored: triple.stored, expected: triple.expected, action: 'rebuild_index' },
    }),
  };
}

// ─── 5. 进度 helper ─────────────────────────────────────────
export function createIndexProgress(rateLimitPerSec: number): IndexProgress {
  return {
    state: 'idle',
    total: 0,
    done: 0,
    succeeded: 0,
    failed: 0,
    rateLimitPerSec,
  };
}

export function advanceProgress(prev: IndexProgress, ok: boolean): IndexProgress {
  return {
    ...prev,
    done: prev.done + 1,
    succeeded: prev.succeeded + (ok ? 1 : 0),
    failed: prev.failed + (ok ? 0 : 1),
  };
}

// ─── 6. 限速：每秒 chunk 数（§16.2）────────────────────────
//   返回两次 embed 之间至少要等多少 ms。
//   minIntervalMs = 1000 / rateLimit；rateLimit=20 → 50ms/chunk。
export function rateLimitIntervalMs(rateLimitPerSec: number): number {
  if (rateLimitPerSec <= 0) return 0;
  return Math.max(1, Math.floor(1000 / rateLimitPerSec));
}

// ─── 7. 统计合并 ─────────────────────────────────────────────
export function mergeChunkStats(target: ChunkStats, delta: ChunkStats): ChunkStats {
  return {
    total: target.total + delta.total,
    byReason: {
      syntax: target.byReason.syntax + delta.byReason.syntax,
      window: target.byReason.window + delta.byReason.window,
      split: target.byReason.split + delta.byReason.split,
      empty: target.byReason.empty + delta.byReason.empty,
    },
    truncatedInputs: target.truncatedInputs + delta.truncatedInputs,
  };
}
