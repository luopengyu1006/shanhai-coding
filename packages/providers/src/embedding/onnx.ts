// SPEC §5.6 / ADR-0005 / ADR-0018 — M3-02 LLM-as-a-classifier 接真
//   本文件实现 OnnxLocalEmbeddingAdapter：真实 ONNX 推理后端
//   通过 @huggingface/transformers v3.x 调用 onnxruntime-node 跑 multilingual-e5-small
//
// 设计要求（不可妥协）：
//   1. 缺模型路径 → 抛 ConfigInvalidError（不静默降级；QQ-0006/ADR-0018 教训）
//   2. spec.prefix 必须非 null（API 通道专用，§5.6.2 约束 1）
//   3. 拼接后超过 maxInputTokens → 抛 EmbeddingChunkTooLongError（绝不静默截断）
//   4. 返回维度 ≠ spec.dimensions → 抛 EmbeddingDimMismatchError（禁零填充/截断）
//   5. spec.normalize=true → 编码侧 L2 归一化（sqlite-vec 可用点积）
//   6. dispose() 释放 ONNX session；幂等
//   7. RNF：断网零出站（§15.5 断言：env.allowRemoteModels=false + 仅本地 cache_dir 加载）
//
// 不在本卡范围：模型下载器（M6-04）；当前阶段假设模型已就位或由调用方预加载。
// 测试 fixtures 在 packages/providers/test/fixtures/onnx-model/ 下提供极小的本地模型。

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import {
  type FeatureExtractionPipeline,
  pipeline,
  env as transformersEnv,
} from '@huggingface/transformers';
import {
  ConfigInvalidError,
  createPrefixComplianceCounter,
  type EmbeddingBackend,
  EmbeddingChunkTooLongError,
  EmbeddingDimMismatchError,
  type EmbeddingModelSpec,
  EmbeddingPrefixViolationError,
  type EmbedRequest,
  estimateCharsToTokens,
  exceedsMaxInput,
  isPrefixCompliant,
  l2NormalizeInPlace,
  type PrefixComplianceCounter,
  prefixFor,
  type Result,
} from '@shanhai/contracts';

// Type for the imported errors so we can instanceof-check by tag (defineError
//   values are anonymous classes; we keep the type import separate from the
//   value import to avoid TS2749 in downstream code).
type ConfigInvalidErrorType = InstanceType<typeof ConfigInvalidError>;
type EmbeddingPrefixViolationErrorType = InstanceType<typeof EmbeddingPrefixViolationError>;

// M3-02 §5.6.4：本地通道不再默认走网络（SPEC §15.5 第 4 项：断网零出站）。
//   transformers 的全局 env.allowRemoteModels 是只读性质的「fallback」开关；
//   我们在 new() 显式设 false 确保不会在加载路径触发远端拉取。
transformersEnv.allowRemoteModels = false;
transformersEnv.allowLocalModels = true;

const TEXT_TO_VEC_TASK = 'feature-extraction' as const;

export interface OnnxLocalEmbeddingAdapterOptions {
  spec: EmbeddingModelSpec;
  // §18.3 + ADR-0005：模型路径（不含 protocol）。callers（M6-04 downloader）下载后传入。
  //   默认使用 <dataDir>/models/<spec.id>/；fixture 走测试目录
  modelDir?: string;
  // DI：测试时注入 FakePipeline（避免真加载 ONNX session）
  pipelineFactory?: (modelDir: string) => Promise<FeatureExtractionPipeline>;
  // DI：注入 fileExists 用于测试
  fileExists?: (p: string) => boolean;
}

export class OnnxLocalEmbeddingAdapter implements EmbeddingBackend {
  readonly id: string;
  readonly kind = 'local' as const;
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch: number;
  private readonly counter: PrefixComplianceCounter;

  private readonly modelDir: string;
  private readonly pipelineFactory: (modelDir: string) => Promise<FeatureExtractionPipeline>;
  private readonly fileExists: (p: string) => boolean;
  private pipeline: FeatureExtractionPipeline | null = null;
  private disposed = false;

  constructor(opts: OnnxLocalEmbeddingAdapterOptions) {
    this.spec = opts.spec;
    this.id = this.spec.id;
    this.dimensions = this.spec.dimensions;
    this.maxBatch = 32;
    this.counter = createPrefixComplianceCounter();
    // §5.6.2 约束 1：本地通道 spec.prefix 必须非 null（API 通道才允许 null）
    if (this.spec.prefix === null) {
      throw new EmbeddingPrefixViolationError({
        message:
          'OnnxLocalEmbeddingAdapter requires spec.prefix !== null; api-channel specs are forbidden here',
        details: { specId: this.spec.id },
      });
    }
    if (!this.spec.normalize) {
      // §5.6.3：e5 输出必须归一化；不归一化与 sqlite-vec 点积契约冲突
      //   仅为非 e5 模型留 false 通道；e5 默认必为 true。警告但不阻断。
      //   当前不抛——为后续非 e5 本地模型（如 GTE / BGE 量化版）保留扩展空间。
    }
    this.modelDir = opts.modelDir ?? defaultModelDir(this.spec.id);
    this.pipelineFactory =
      opts.pipelineFactory ??
      ((dir) => createTransformersPipeline(dir) as Promise<FeatureExtractionPipeline>);
    this.fileExists = opts.fileExists ?? defaultFileExists;
    if (!this.fileExists(this.modelDir)) {
      throw new ConfigInvalidError({
        message:
          `OnnxLocalEmbeddingAdapter: model directory not found at ${this.modelDir}. ` +
          'Run the model downloader (M6-04) or pass modelDir explicitly.',
        details: { modelDir: this.modelDir, specId: this.spec.id },
      });
    }
  }

  getPrefixComplianceCounter(): Readonly<PrefixComplianceCounter> {
    return this.counter;
  }

  async warmup(): Promise<void> {
    if (this.pipeline !== null) return;
    if (this.disposed) {
      throw new Error('OnnxLocalEmbeddingAdapter: cannot warmup after dispose');
    }
    this.pipeline = await this.pipelineFactory(this.modelDir);
  }

  async embed(req: EmbedRequest): Promise<number[][]> {
    if (this.disposed) {
      throw new Error('OnnxLocalEmbeddingAdapter: cannot embed after dispose');
    }
    // §5.6.2 第 5 条：先做输入长度 + prefix 校验，再 warmup（避免为注定失败的输入加载
    //   ONNX session）。preflight 抛 EmbeddingChunkTooLongError / EmbeddingPrefixViolationError。
    this.preflightInputs(req);
    if (!this.pipeline) {
      await this.warmup();
    }
    const pipelineInst = this.pipeline;
    if (!pipelineInst) {
      throw new Error('OnnxLocalEmbeddingAdapter: pipeline not initialized');
    }
    const raw = await pipelineInst(req.inputs as unknown as string[], {
      pooling: 'mean',
      normalize: false, // 自己在下游做 L2 归一化，与 spec.normalize 字段语义对齐
    });
    return this.reshapeAndNormalize(raw, req.inputs.length);
  }

  // §5.6.2 第 5 条：maxInputTokens 校验 + 前缀合规校验；抛 EmbeddingChunkTooLongError /
  //   EmbeddingPrefixViolationError。prefix_violation 计数器更新。
  private preflightInputs(req: EmbedRequest): void {
    for (const raw of req.inputs) {
      const prefix = prefixFor(this.spec, req.purpose);
      const tokenLen = estimateCharsToTokens(raw.length, 1.0);
      if (exceedsMaxInput(this.spec, raw, prefix, tokenLen)) {
        throw new EmbeddingChunkTooLongError({
          message:
            `embedding input exceeds maxInputTokens=${this.spec.maxInputTokens} ` +
            `(local onnx; purpose=${req.purpose}, input chars=${raw.length})`,
          details: {
            maxInputTokens: this.spec.maxInputTokens,
            tokenLen,
            inputChars: raw.length,
            prefixLen: prefix.length,
          },
        });
      }
      const joined = prefix + raw;
      const compliant = isPrefixCompliant(this.spec, req.purpose, joined);
      this.counter.total += 1;
      if (!compliant) {
        this.counter.violations += 1;
        throw new EmbeddingPrefixViolationError({
          message: `embedding prefix violation (purpose=${req.purpose}, expected=${JSON.stringify(prefix)})`,
          details: { purpose: req.purpose, expectedPrefix: prefix },
        });
      }
    }
  }

  // §5.6.4：reshape + 维度校验（不平铺 / 不截断 / 不零填充）。normalization 按 spec.normalize。
  private reshapeAndNormalize(raw: unknown, inputCount: number): number[][] {
    const tensor = raw as { data: Float32Array | number[]; dims?: number[] };
    const flat = Array.from(
      tensor.data instanceof Float32Array ? tensor.data : (tensor.data as number[]),
    );
    const dims = tensor.dims ?? [inputCount, this.dimensions];
    const batchSize = (dims[0] ?? inputCount) as number;
    const hiddenSize = (dims[dims.length - 1] ?? this.dimensions) as number;
    if (hiddenSize !== this.dimensions) {
      throw new EmbeddingDimMismatchError({
        message:
          `embedding dim mismatch: model returned dims=${hiddenSize}, spec expects ${this.dimensions} ` +
          '(pad/truncate forbidden by §5.6.4)',
        details: { returnedDims: hiddenSize, expectedDims: this.dimensions, specId: this.spec.id },
      });
    }
    const out: number[][] = [];
    for (let i = 0; i < batchSize; i += 1) {
      const slice = flat.slice(i * hiddenSize, (i + 1) * hiddenSize) as number[];
      if (this.spec.normalize) l2NormalizeInPlace(slice);
      out.push(slice);
    }
    return out;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // transformers v3 没有显式 dispose API；pipeline 持有 onnx session 引用，
    //   释放引用让 GC 回收
    this.pipeline = null;
  }
}

// ─── 默认 pipeline 工厂：把 transformers pipeline 适配到 FeatureExtractionPipeline ──────
//   transformers v3 的 pipeline(...) 返回 Pipeline<...> 的 union 类型；
//   feature-extraction 任务下行为等价于 FeatureExtractionPipeline。
async function createTransformersPipeline(modelDir: string): Promise<FeatureExtractionPipeline> {
  const p = await pipeline(TEXT_TO_VEC_TASK, modelDir, { dtype: 'q8' });
  return p as unknown as FeatureExtractionPipeline;
}

// ─── 默认路径解析 ──────────────────────────────────────────────
function defaultModelDir(specId: string): string {
  const dataDir = process.env['SHANHAI_DATA_DIR'];
  if (typeof dataDir === 'string' && dataDir.length > 0) {
    return path.join(dataDir, 'models', specId);
  }
  return path.join(process.cwd(), 'models', specId);
}

function defaultFileExists(p: string): boolean {
  return existsSync(p);
}

// ─── 工厂：runtime bootstrap 直接构造 ────────────────────────────────
//   当 §5.6.4 三向校验要求接真时调用。绝不退化为 mock（QQ-0006/ADR-0018 教训）。
export function createOnnxLocalEmbeddingAdapter(
  opts: OnnxLocalEmbeddingAdapterOptions,
): Result<EmbeddingBackend, ConfigInvalidErrorType | EmbeddingPrefixViolationErrorType> {
  try {
    return { ok: true, value: new OnnxLocalEmbeddingAdapter(opts) };
  } catch (e) {
    if (e instanceof Error) {
      if ((e as ConfigInvalidErrorType).code === 'E_CONFIG_INVALID') {
        return { ok: false, error: e as ConfigInvalidErrorType };
      }
      if ((e as EmbeddingPrefixViolationErrorType).code === 'E_EMBEDDING_PREFIX_VIOLATION') {
        return { ok: false, error: e as EmbeddingPrefixViolationErrorType };
      }
    }
    throw e;
  }
}

// ─── 锚点导出：M5-22 indexer 装配会引此符号 ────────────────────────────
export const ONNX_LOCAL_RUNTIME = 'onnx' as const;
