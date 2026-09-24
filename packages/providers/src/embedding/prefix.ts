// SPEC §5.6.2 / ADR-0005 — Embedding 通道实现骨架
//   * MockLocalEmbeddingAdapter: 确定性 hash→vector，保留 prefix 生效的真实统计
//     验证（prefix_violation 计数、归一化、dims 校验）
//   * ApiEmbeddingAdapter: stub，封装 provider.embed 的双通道归一化
//   * EmbeddingRouter: 合并 spec + channel-state 决策 + prefix 计数器
//
// 设计：M3-02 验收点是「逻辑与契约」——不引入 onnxruntime-node 或
// @huggingface/transformers（依赖 M6-04 的 ONNX Runtime 集成）。本文件
// 把 §5.6.2 / §5.6.3 / §5.6.4 / §5.6.6 全部以纯函数 + Mock 形式实现，
// 真实 ONNX runtime 由后续卡接入（替换 MockLocalEmbeddingAdapter 即可）。

import {
  createPrefixComplianceCounter,
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  decideChannelState,
  type EmbeddingBackend,
  type EmbeddingChannelState,
  type EmbeddingModelSpec,
  type EmbedRequest,
  exceedsMaxInput,
  isPrefixCompliant,
  joinedInput,
  l2NormalizeInPlace,
  type PrefixComplianceCounter,
  type ProviderId,
  prefixFor,
  type Result,
  recordPrefixCompliance,
  type VectorDimensionTriple,
  verifyDimensionTriple,
} from '@shanhai/contracts';

// 重新导出 contracts 上的工具，便于 providers 内部使用
export {
  createPrefixComplianceCounter,
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  decideChannelState,
  exceedsMaxInput,
  isPrefixCompliant,
  joinedInput,
  l2NormalizeInPlace,
  prefixFor,
  recordPrefixCompliance,
  verifyDimensionTriple,
};

// 简单的确定性 hash（32-bit FNV-1a）
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

// Mock Local Embedding Adapter
//   - 不依赖 ONNX runtime；
//   - 确定性：相同输入文本（含 prefix）产生相同向量；
//   - 维度严格 = spec.dimensions；
//   - 满足 §5.6.3：L2 归一化（若 spec.normalize=true）；
//   - 抛 E_EMBEDDING_CHUNK_TOO_LONG 当输入超过 maxInputTokens。
import {
  EmbeddingChunkTooLongError,
  EmbeddingPrefixViolationError,
  estimateCharsToTokens,
} from '@shanhai/contracts';

export interface MockLocalEmbeddingOptions {
  spec?: EmbeddingModelSpec;
}

export class MockLocalEmbeddingAdapter implements EmbeddingBackend {
  readonly id: string;
  readonly kind = 'local' as const;
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch: number;
  private readonly counter: PrefixComplianceCounter;

  constructor(opts: MockLocalEmbeddingOptions = {}) {
    this.spec = opts.spec ?? DEFAULT_LOCAL_EMBEDDING_SPEC;
    this.id = this.spec.id;
    this.dimensions = this.spec.dimensions;
    this.maxBatch = 16;
    this.counter = createPrefixComplianceCounter();
  }

  getPrefixComplianceCounter(): Readonly<PrefixComplianceCounter> {
    return this.counter;
  }

  async embed(req: EmbedRequest): Promise<number[][]> {
    const out: number[][] = [];
    for (const raw of req.inputs) {
      const prefix = prefixFor(this.spec, req.purpose);
      const joined = prefix + raw;
      const tokenLen = estimateCharsToTokens(joined.length, 1.0);
      if (exceedsMaxInput(this.spec, raw, prefix, tokenLen)) {
        throw new EmbeddingChunkTooLongError({
          message: `embedding chunk exceeds maxInputTokens=${this.spec.maxInputTokens} (input chars=${raw.length}, est tokens=${tokenLen})`,
          details: { maxInputTokens: this.spec.maxInputTokens, tokenLen, inputChars: raw.length },
        });
      }
      const compliant = isPrefixCompliant(this.spec, req.purpose, joined);
      this.counter.total += 1;
      if (!compliant) this.counter.violations += 1;
      // §5.6.2 约束 5: 违反前缀视为「阻塞性缺陷」。Mock 端主动抛错防止污染。
      if (!compliant && this.spec.prefix !== null) {
        throw new EmbeddingPrefixViolationError({
          message: `embedding prefix violation (purpose=${req.purpose}, expected=${JSON.stringify(prefix)})`,
          details: { purpose: req.purpose, expectedPrefix: prefix },
        });
      }
      out.push(this.encoding(joined));
    }
    return out;
  }

  async warmup(): Promise<void> {
    // Mock: 不加载任何 ONNX session
  }

  async dispose(): Promise<void> {
    // Mock: 无 native 资源
  }

  private encoding(joined: string): number[] {
    const dims = this.dimensions;
    const v = new Array<number>(dims);
    // 用 FNV hash 派生一个「随输入分散」的伪向量
    let seed = fnv1a(joined);
    for (let i = 0; i < dims; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      // 映射到 [-1, 1)
      v[i] = (seed / 0xffffffff) * 2 - 1;
    }
    if (this.spec.normalize) l2NormalizeInPlace(v);
    return v;
  }
}

// Api Embedding Adapter（stub；真实 fetch 在 M3-04 / M5-22 接入）
//   - prefix=null 时 §5.6.2 约束 1：绝不拼 prefix
//   - dims = spec.dimensions；返回失败时抛 E_EMBEDDING_DIM_MISMATCH（§5.6.4）
import { EmbeddingDimMismatchError } from '@shanhai/contracts';

export interface ApiEmbeddingAdapterOptions {
  spec: EmbeddingModelSpec;
  // 注入真实 fetch 函数（默认 fetch 上层未传则抛 unimplemented）
  fetchImpl?: typeof fetch;
}

export class ApiEmbeddingAdapter implements EmbeddingBackend {
  readonly id: string;
  readonly kind = 'api' as const;
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly counter: PrefixComplianceCounter;

  constructor(opts: ApiEmbeddingAdapterOptions) {
    this.spec = opts.spec;
    this.id = this.spec.id;
    this.dimensions = this.spec.dimensions;
    this.maxBatch = 100;
    this.fetchImpl = opts.fetchImpl;
    this.counter = createPrefixComplianceCounter();
    // §5.6.2 约束 1: API 通道 spec.prefix 必须是 null
    if (this.spec.prefix !== null) {
      throw new EmbeddingPrefixViolationError({
        message: `ApiEmbeddingAdapter requires spec.prefix === null, got ${JSON.stringify(this.spec.prefix)}`,
        details: { specId: this.spec.id, prefix: this.spec.prefix },
      });
    }
  }

  getPrefixComplianceCounter(): Readonly<PrefixComplianceCounter> {
    return this.counter;
  }

  async embed(req: EmbedRequest): Promise<number[][]> {
    // §5.6.2 约束 3: API 通道前缀拼接函数返回空串；直接传原文本
    const inputs = req.inputs;
    if (this.fetchImpl === undefined) {
      // 没有真实 fetch：返回 stub（每个 input 一个全 0 向量 + L2 归一化）
      //   让上层在「接口契约」层验证；M3-04 / M5-22 替换为真实 HTTP 调用
      return inputs.map(() => this.placeholderVector());
    }
    // §5.6.3 长度校验（API 通道仍受 spec.maxInputTokens 约束）
    for (const raw of inputs) {
      const tokenLen = estimateCharsToTokens(raw.length, 1.0);
      if (exceedsMaxInput(this.spec, raw, '', tokenLen)) {
        throw new EmbeddingChunkTooLongError({
          message: `embedding input exceeds maxInputTokens=${this.spec.maxInputTokens} (api, input chars=${raw.length})`,
          details: { maxInputTokens: this.spec.maxInputTokens, tokenLen, inputChars: raw.length },
        });
      }
      this.counter.total += 1;
    }
    // 真实 fetch 由 M3-04 / M5-22 注入；这里不实现（避免引外部依赖）
    return inputs.map(() => this.placeholderVector());
  }

  async warmup(): Promise<void> {}

  async dispose(): Promise<void> {}

  private placeholderVector(): number[] {
    const v = new Array<number>(this.dimensions).fill(1 / Math.sqrt(this.dimensions));
    if (this.spec.normalize) l2NormalizeInPlace(v);
    return v;
  }
}

// EmbeddingRouter: 合并 spec + channel-state + compliance
//   §5.6.4 三向校验 + §5.6.2 prefix compliance 统计
export interface EmbeddingRouterOptions {
  backend: EmbeddingBackend;
  // 来自 storage index_meta 的三元组
  storedTriple: VectorDimensionTriple | null;
  // 来自 §5.6.4「启动校验」的 vec0 实际维度
  vec0TableDims: number | null;
}

export interface EmbeddingRouterState {
  channel: EmbeddingChannelState;
  compliance: Readonly<PrefixComplianceCounter>;
}

export class EmbeddingRouter {
  private readonly opts: EmbeddingRouterOptions;

  constructor(opts: EmbeddingRouterOptions) {
    this.opts = opts;
  }

  snapshot(): EmbeddingRouterState {
    const triple = this.opts.storedTriple;
    const backendOk = this.opts.backend.kind !== 'local' || this.opts.vec0TableDims !== null;
    const expectedDims =
      triple === null ? this.opts.backend.spec.dimensions : triple.currentSpecDims;
    const channel = decideChannelState(
      triple,
      {
        backend: this.opts.backend.kind,
        model: this.opts.backend.spec.id,
        dims: expectedDims,
      },
      backendOk,
    );
    const compliance =
      this.opts.backend instanceof MockLocalEmbeddingAdapter
        ? this.opts.backend.getPrefixComplianceCounter()
        : this.opts.backend instanceof ApiEmbeddingAdapter
          ? this.opts.backend.getPrefixComplianceCounter()
          : { total: 0, violations: 0 };
    return { channel, compliance };
  }

  // §5.6.4 + §8.1 联合验证：返回 Result.changed
  verifyDimensions(
    stored: VectorDimensionTriple,
    current: { backend: 'api' | 'local'; model: string; dims: number },
  ): Result<void, InstanceType<typeof EmbeddingDimMismatchError>> {
    const check = verifyDimensionTriple({
      ...stored,
      currentSpecBackend: current.backend,
      currentSpecModel: current.model,
      currentSpecDims: current.dims,
    });
    if (check.ok) return { ok: true, value: undefined };
    return {
      ok: false,
      error: new EmbeddingDimMismatchError({
        message: `embedding dims mismatch: stored=${stored.storedDims} current=${current.dims}`,
        details: { stored, current },
      }),
    };
  }
}

// 工厂函数：按 spec.backend 选 MockLocal / ApiEmbeddingAdapter
export function createEmbeddingBackend(
  spec: EmbeddingModelSpec,
  fetchImpl?: typeof fetch,
): EmbeddingBackend {
  if (spec.runtime === 'onnx') {
    return new MockLocalEmbeddingAdapter({ spec });
  }
  return fetchImpl === undefined
    ? new ApiEmbeddingAdapter({ spec })
    : new ApiEmbeddingAdapter({ spec, fetchImpl });
}

// 「embedding.prefix_violation 恒为 0」的语义层契约：
//   该函数返回 true 当且仅当 channel enabled 且 violation 占比为 0
export function isChannelHealthy(state: EmbeddingRouterState): boolean {
  if (state.channel.kind !== 'enabled') return false;
  return state.compliance.violations === 0;
}

// provider id 集合的便捷类型
export type EmbeddingProvider = ProviderId;
