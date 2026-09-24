// SPEC §5.6.2 / §5.6.4 / §8.4 / §16.2 / §19 M3-04 — SemanticIndexer 实现
//   * 建库前 §5.6.4 三向维度校验
//   * index_chunk.content 存原文不含前缀（§5.6.2 约束 2）
//   * 限速 backgroundEmbeddingRateLimit（§16.2，默认 20 chunk/s）
//   * 可暂停 / 可中断续跑 / 进度快照
//   * 切换后端后旧库被拒（§5.6.4）
//
// §3.2 DI：SemanticIndexer 不直接持有 better-sqlite3。
//   它接受 IndexSinkBatch 回调（由 kernel 在运行时注入，详见 M1-21 runtime bootstrap）。
//   M3-04 阶段我们提供 InMemorySinkBatch + sqliteSink（后者复用 storage）。

import {
  advanceProgress,
  type Chunk,
  createIndexProgress,
  type EmbeddingBackend,
  EmbeddingChunkTooLongError,
  type EmbeddingModelSpec,
  EmbeddingPrefixViolationError,
  IndexBackendMismatchError,
  type IndexDimensionTriple,
  type IndexErrorInstance,
  type IndexInputItem,
  type IndexProgress,
  type IndexSinkBatch,
  isPrefixCompliant,
  type Language,
  prefixFor,
  type Result,
  rateLimitIntervalMs,
  type SemanticIndexService,
  type SemanticIndexServiceOptions,
  verifyIndexDimensionTriple,
} from '@shanhai/contracts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ─── 1. 内存 sink（M3-04 阶段用于单测；M1-21 阶段会被真 sqliteSink 替代）───
export class InMemorySink implements IndexSinkBatch {
  readonly chunks = new Map<string, { item: IndexInputItem; content: string }>();
  readonly vectors = new Map<string, { projectKey: string; vector: readonly number[] }>();
  private meta: { backend: string; model: string; dims: number } | null = null;

  async writeOriginalChunk(item: IndexInputItem, content: string): Promise<void> {
    this.chunks.set(item.id, { item, content });
  }
  async writeVector(chunkId: string, projectKey: string, vector: readonly number[]): Promise<void> {
    this.vectors.set(chunkId, { projectKey, vector });
  }
  async initMeta(
    projectKey: string,
    spec: { backend: 'api' | 'local'; model: string; dims: number },
  ): Promise<void> {
    this.meta = { backend: spec.backend, model: spec.model, dims: spec.dims };
    void projectKey;
  }
  async readMeta(
    _projectKey: string,
  ): Promise<{ backend: string; model: string; dims: number } | null> {
    return this.meta;
  }
  // 校验用：是否存了 prefix 字符串（§5.6.2 约束 2）
  findPrefixLeak(prefix: string): boolean {
    for (const v of this.chunks.values()) {
      if (v.content.startsWith(prefix)) return true;
    }
    return false;
  }
}

// ─── 2. SemanticIndexer ──────────────────────────────────────
export class SemanticIndexer implements SemanticIndexService {
  readonly projectKey: string;
  readonly spec: EmbeddingModelSpec;
  // §5.6.4「快照」语义：progress 字段对外只读，内部维护 mutable 副本
  //   snapshot() 返回 copy；直接读字段也返回同一副本（语义等价）。
  get progress(): IndexProgress {
    return { ...this._progress };
  }
  private _progress: IndexProgress;
  private readonly embedding: EmbeddingBackend;
  private readonly sink: IndexSinkBatch;
  private readonly rateLimit: number;

  // 控制状态
  private pausedFlag = false;
  private stoppedFlag = false;
  private running: Promise<Result<IndexProgress, IndexErrorInstance>> | null = null;

  constructor(opts: SemanticIndexServiceOptions) {
    this.projectKey = opts.projectKey;
    this.spec = opts.spec;
    this.embedding = opts.embedding;
    this.sink = opts.sink;
    this.rateLimit = opts.rateLimitPerSec;
    this._progress = createIndexProgress(opts.rateLimitPerSec);
  }

  // ─── 2.1 init：建库前 §5.6.4 三向校验 ─────────────────────────
  async init(): Promise<Result<IndexProgress, IndexErrorInstance>> {
    // read meta → 调 verifyIndexDimensionTriple → 通过则直接返回
    const stored = await this.sink.readMeta(this.projectKey);
    const expected = {
      backend: this.spec.runtime === 'api' ? 'api' : 'local',
      model: this.spec.id,
      dims: this.spec.dimensions,
    } as const;
    const triple: IndexDimensionTriple = { stored, expected };
    const check = verifyIndexDimensionTriple(triple);
    if (!check.ok) {
      this._progress = {
        ...this._progress,
        state: 'failed',
        lastError: { code: check.error.code, message: check.error.message },
      };
      return { ok: false, error: check.error };
    }
    // 通过：若 stored=null（首次），写入 meta
    if (stored === null) {
      await this.sink.initMeta(this.projectKey, expected);
    }
    this._progress = { ...this._progress, state: 'idle' };
    return { ok: true, value: this._progress };
  }

  // ─── 2.2 buildAll / appendChunks：核心循环 ──────────────────
  async buildAll(
    items: readonly IndexInputItem[],
  ): Promise<Result<IndexProgress, IndexErrorInstance>> {
    return this.runPipeline(items, 'all');
  }

  async appendChunks(
    items: readonly IndexInputItem[],
  ): Promise<Result<IndexProgress, IndexErrorInstance>> {
    return this.runPipeline(items, 'append');
  }

  private async runPipeline(
    items: readonly IndexInputItem[],
    mode: 'all' | 'append',
  ): Promise<Result<IndexProgress, IndexErrorInstance>> {
    // 防止并发
    if (this.running) return this.running;
    this._progress = {
      ...this._progress,
      state: 'running',
      total: items.length,
      done: 0,
      succeeded: 0,
      failed: 0,
    };
    this.pausedFlag = false;
    this.stoppedFlag = false;
    const promise = this.execute(items, mode);
    this.running = promise;
    try {
      const r = await promise;
      this.running = null;
      return r;
    } catch (e) {
      this.running = null;
      this._progress = {
        ...this._progress,
        state: 'failed',
        lastError: { code: 'E_INTERNAL', message: e instanceof Error ? e.message : String(e) },
      };
      // 包成 EmbeddingChunkTooLongError 默认——但实际上这里可能是内部异常。
      //   为避免 generic E=ShanhaiError 误匹配，抛内部错时直接用 unknown；
      //   调用方通过 lastError 字段读取。
      throw e;
    }
  }

  private async execute(
    items: readonly IndexInputItem[],
    mode: 'all' | 'append',
  ): Promise<Result<IndexProgress, IndexErrorInstance>> {
    const purpose: 'code_index' = 'code_index';
    const prefix = prefixFor(this.spec, purpose);
    const interval = rateLimitIntervalMs(this.rateLimit);

    for (let i = 0; i < items.length; i += 1) {
      // 用户暂停/停止信号
      if (this.stoppedFlag) {
        this._progress = { ...this._progress, state: 'stopped' };
        return {
          ok: false,
          error: new IndexBackendMismatchError({
            message: `indexing stopped by user (mode=${mode})`,
            details: { mode, reason: 'user_stop' },
          }),
        };
      }
      while (this.pausedFlag && !this.stoppedFlag) {
        this._progress = { ...this._progress, state: 'paused' };
        await sleep(50);
      }
      if (this.stoppedFlag) {
        this._progress = { ...this._progress, state: 'stopped' };
        return {
          ok: false,
          error: new IndexBackendMismatchError({
            message: `indexing stopped while paused (mode=${mode})`,
            details: { mode, reason: 'user_stop_paused' },
          }),
        };
      }
      this._progress = { ...this._progress, state: 'running' };

      const item = items[i]!;
      const result = await this.processOne(item, prefix);
      this._progress = advanceProgress(this._progress, result.ok);

      // 限速
      if (interval > 0 && i + 1 < items.length) await sleep(interval);

      // 中断续跑点：每条处理后写一次 snapshot()，便于外部 polling 恢复
      //   这里用 throw + catch 把状态留在内存中；M3-04 不引入持久化 checkpoint
      //   （属 §5.6.5 未来的 durability 增强）
    }

    // mode=all 完成：标记 idle；append 完成：保留 running（等下一次）
    this._progress = { ...this._progress, state: mode === 'all' ? 'idle' : 'running' };
    return { ok: true, value: this._progress };
  }

  private async processOne(
    item: IndexInputItem,
    prefix: string,
  ): Promise<
    Result<
      true,
      | InstanceType<typeof EmbeddingPrefixViolationError>
      | InstanceType<typeof EmbeddingChunkTooLongError>
    >
  > {
    // 1) Chunk 原文（含 prefix 不进存储）
    //   chunker 接收 source；prefix 由 §5.6.2 拼接后送 embedding；存库时只存原文
    //   为了简化单测，我们把 source 视为已经按 §M3-03 chunker 产出的一段；
    //   真实场景下 chunker 会从 file content 切出多块。
    // 这里演示用单一 item = 单一 chunk
    const chunk: Chunk = {
      content: item.source,
      startLine: item.startLine,
      endLine: item.endLine,
      language: item.language as Language,
      reason: 'syntax',
      truncated: false,
    };

    // 2) §5.6.2 约束 2：原文（含 prefix 仅用于 embedding）— 写入 sink 时是原文
    await this.sink.writeOriginalChunk(item, chunk.content);

    // 3) §5.6.2 约束 5：prefix 校验
    const joinedText = prefix + chunk.content;
    if (this.spec.prefix !== null && !isPrefixCompliant(this.spec, 'code_index', joinedText)) {
      return {
        ok: false,
        error: new EmbeddingPrefixViolationError({
          message: `chunk ${item.id} missing required prefix`,
          details: { chunkId: item.id, expectedPrefix: prefix },
        }),
      };
    }

    // 4) §5.6.3 编码（含拼接 prefix；底层 EmbeddingBackend 已做 L2 归一化 + 长度校验）
    let vector: number[][];
    try {
      vector = await this.embedding.embed({
        purpose: 'code_index',
        inputs: [joinedText],
        model: this.spec.id,
      });
    } catch (e) {
      if (e instanceof EmbeddingChunkTooLongError) {
        return { ok: false, error: e };
      }
      throw e;
    }

    // 5) 写向量到 sink
    const v = vector[0];
    if (!v || v.length !== this.spec.dimensions) {
      return {
        ok: false,
        error: new EmbeddingPrefixViolationError({
          message: `vector dims mismatch for ${item.id}: got=${v?.length} expected=${this.spec.dimensions}`,
          details: { chunkId: item.id, got: v?.length, expected: this.spec.dimensions },
        }),
      };
    }
    await this.sink.writeVector(item.id, item.projectKey, v);
    return { ok: true, value: true };
  }

  // ─── 2.3 用户控制 ───────────────────────────────────────────
  pause(): void {
    this.pausedFlag = true;
  }
  resume(): void {
    this.pausedFlag = false;
  }
  stop(): void {
    this.stoppedFlag = true;
  }
  reset(): void {
    this.pausedFlag = false;
    this.stoppedFlag = false;
    this._progress = createIndexProgress(this.rateLimit);
  }

  // ─── 2.4 snapshot ──────────────────────────────────────────
  snapshot(): IndexProgress {
    return { ...this._progress };
  }
}

// ─── 3. 工厂：组装常见配置 ─────────────────────────────────
export function createSemanticIndexer(
  projectKey: string,
  spec: EmbeddingModelSpec,
  embedding: EmbeddingBackend,
  sink: IndexSinkBatch,
  rateLimitPerSec = 20,
  chunker?: { chunkTargetTokens?: number; overlapRatio?: number; charsPerToken?: number },
): SemanticIndexer {
  // 校验 chunkTargetTokens < spec.maxInputTokens（§16.2）
  const targetTokens = chunker?.chunkTargetTokens ?? 400;
  const overlapRatio = chunker?.overlapRatio ?? 0.15;
  const charsPerToken = chunker?.charsPerToken ?? 3.5;
  if (targetTokens >= spec.maxInputTokens) {
    throw new Error(
      `chunkTargetTokens=${targetTokens} must be < spec.maxInputTokens=${spec.maxInputTokens} (per §16.2)`,
    );
  }
  return new SemanticIndexer({
    projectKey,
    spec,
    embedding,
    sink,
    rateLimitPerSec,
    chunker: {
      language: 'typescript',
      chunkTargetTokens: targetTokens,
      overlapRatio,
      maxInputTokens: spec.maxInputTokens,
      charsPerToken,
    },
  });
}
