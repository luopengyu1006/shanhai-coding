// SPEC §5.6.2 / ADR-0005 — Embedding 通道实现
//   * MockLocalEmbeddingAdapter: 确定性 hash→vector，保留 prefix 生效的真实统计
//     验证（prefix_violation 计数、归一化、dims 校验）
//   * ApiEmbeddingAdapter: 已接真（QQ-0006）——真实 POST /v1/embeddings +
//     维度校验（§5.6.4）+ L2 归一化（§5.6.3）+ maxBatch 分批；
//     未注入 transport（fetchImpl + baseUrl）时抛 ConfigInvalidError，
//     绝不返回常量占位向量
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
import { OnnxLocalEmbeddingAdapter } from './onnx.ts';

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

// Api Embedding Adapter（QQ-0006 接真：真实 HTTP POST /v1/embeddings）
//   - prefix=null 时 §5.6.2 约束 1：绝不拼 prefix，原文直发
//   - transport（fetchImpl + baseUrl）缺失 → 抛 ConfigInvalidError（ShanhaiError），
//     静默返回常量占位向量被永久禁止（占位会让语义检索「看起来合理但全错」）
//   - dims ≠ spec.dimensions → 抛 E_EMBEDDING_DIM_MISMATCH（§5.6.4 禁零填充/截断）
//   - spec.normalize=true → 对返回向量做 L2 归一化（§5.6.3 编码侧完成）
//   - inputs 超过 maxBatch → 按 maxBatch 分批串行 POST，保持输入顺序
import {
  ConfigInvalidError,
  EmbeddingDimMismatchError,
  ProviderAuthError,
  ProviderBadRequestError,
  ProviderRateLimitedError,
  ProviderUnavailableError,
  type ShanhaiError,
} from '@shanhai/contracts';

export interface ApiEmbeddingTransportOptions {
  // OpenAI 兼容服务根地址（如 https://api.openai.com）；实际请求 {baseUrl}/v1/embeddings
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  // 注入真实 fetch 函数；未注入时 embed() 抛 ConfigInvalidError（无静默降级）
  fetchImpl?: typeof fetch;
}

export interface ApiEmbeddingAdapterOptions extends ApiEmbeddingTransportOptions {
  spec: EmbeddingModelSpec;
}

interface HttpTransport {
  fetchImpl: typeof fetch;
  baseUrl: string;
}

interface EmbeddingsApiResponseItem {
  index?: number;
  embedding?: unknown;
}

export class ApiEmbeddingAdapter implements EmbeddingBackend {
  readonly id: string;
  readonly kind = 'api' as const;
  readonly spec: EmbeddingModelSpec;
  readonly dimensions: number;
  readonly maxBatch: number;
  private readonly baseUrl: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly extraHeaders: Record<string, string> | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly counter: PrefixComplianceCounter;

  constructor(opts: ApiEmbeddingAdapterOptions) {
    this.spec = opts.spec;
    this.id = this.spec.id;
    this.dimensions = this.spec.dimensions;
    this.maxBatch = 100;
    this.baseUrl = opts.baseUrl;
    this.apiKey = opts.apiKey;
    this.extraHeaders = opts.headers;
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
    const transport = this.requireTransport();
    // §5.6.2 约束 3: API 通道前缀拼接函数返回空串；直接传原文本
    // §5.6.3 长度校验（API 通道仍受 spec.maxInputTokens 约束）
    for (const raw of req.inputs) {
      const tokenLen = estimateCharsToTokens(raw.length, 1.0);
      if (exceedsMaxInput(this.spec, raw, '', tokenLen)) {
        throw new EmbeddingChunkTooLongError({
          message: `embedding input exceeds maxInputTokens=${this.spec.maxInputTokens} (api, input chars=${raw.length})`,
          details: { maxInputTokens: this.spec.maxInputTokens, tokenLen, inputChars: raw.length },
        });
      }
      this.counter.total += 1;
    }
    const out: number[][] = [];
    for (let offset = 0; offset < req.inputs.length; offset += this.maxBatch) {
      const batch = req.inputs.slice(offset, offset + this.maxBatch);
      const vectors = await this.postEmbeddings(transport, req, batch);
      for (const v of vectors) out.push(v);
    }
    return out;
  }

  async warmup(): Promise<void> {}

  async dispose(): Promise<void> {}

  private requireTransport(): HttpTransport {
    if (this.fetchImpl === undefined || this.baseUrl === undefined) {
      throw new ConfigInvalidError({
        message:
          'ApiEmbeddingAdapter has no HTTP transport: inject fetchImpl + baseUrl before calling embed (constant placeholder vectors are forbidden, see QQ-0006)',
        details: {
          specId: this.spec.id,
          hasFetchImpl: this.fetchImpl !== undefined,
          hasBaseUrl: this.baseUrl !== undefined,
        },
      });
    }
    return { fetchImpl: this.fetchImpl, baseUrl: this.baseUrl };
  }

  private async postEmbeddings(
    transport: HttpTransport,
    req: EmbedRequest,
    batch: string[],
  ): Promise<number[][]> {
    const url = `${transport.baseUrl.replace(/\/$/, '')}/v1/embeddings`;
    let res: Response;
    try {
      res = await transport.fetchImpl(url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          model: req.model,
          input: batch,
          ...(req.dimensions !== undefined ? { dimensions: req.dimensions } : {}),
        }),
      });
    } catch (e) {
      throw new ProviderUnavailableError({
        message: `POST ${url} transport failure: ${(e as Error).message}`,
        cause: e,
      });
    }
    if (!res.ok) throw await toHttpError(res, url);
    const json = (await res.json()) as { data?: unknown };
    return this.parseResponse(json.data, batch.length, url);
  }

  private buildHeaders(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey !== undefined) h['authorization'] = `Bearer ${this.apiKey}`;
    if (this.extraHeaders !== undefined) Object.assign(h, this.extraHeaders);
    return h;
  }

  private parseResponse(data: unknown, expectedCount: number, url: string): number[][] {
    if (!Array.isArray(data) || data.length !== expectedCount) {
      throw new ProviderUnavailableError({
        message: `malformed ${url} response: expected data.length=${expectedCount}, got ${Array.isArray(data) ? data.length : typeof data}`,
        details: { expectedCount, actual: Array.isArray(data) ? data.length : null },
      });
    }
    const items = data as EmbeddingsApiResponseItem[];
    const ordered = [...items].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return ordered.map((item, position) => this.validateVector(item.embedding, position, url));
  }

  private validateVector(embedding: unknown, position: number, url: string): number[] {
    if (!Array.isArray(embedding)) {
      throw new ProviderUnavailableError({
        message: `malformed ${url} response: data[${position}].embedding is not an array`,
        details: { position },
      });
    }
    const raw = embedding as unknown[];
    for (const x of raw) {
      if (typeof x !== 'number' || !Number.isFinite(x)) {
        throw new ProviderUnavailableError({
          message: `malformed ${url} response: data[${position}].embedding contains non-finite value`,
          details: { position },
        });
      }
    }
    // §5.6.4: 返回维度 ≠ spec.dimensions → 抛 E_EMBEDDING_DIM_MISMATCH；严禁零填充/截断
    if (raw.length !== this.dimensions) {
      throw new EmbeddingDimMismatchError({
        message: `embedding dim mismatch: ${url} returned dims=${raw.length}, spec expects ${this.dimensions} (pad/truncate forbidden by §5.6.4)`,
        details: { returnedDims: raw.length, expectedDims: this.dimensions, specId: this.spec.id },
      });
    }
    const v = raw as number[];
    // §5.6.3: L2 归一化在编码侧完成，保证 cosine ≡ dot（sqlite-vec 直接点积）
    if (this.spec.normalize) l2NormalizeInPlace(v);
    return v;
  }
}

async function toHttpError(res: Response, url: string): Promise<ShanhaiError> {
  const bodyText = await res.text().catch(() => '');
  const init = {
    message: `POST ${url} failed: HTTP ${res.status} ${res.statusText}`.trimEnd(),
    details: { status: res.status, body: bodyText.slice(0, 512) },
  };
  if (res.status === 401 || res.status === 403) return new ProviderAuthError(init);
  if (res.status === 429) return new ProviderRateLimitedError(init);
  if (res.status >= 400 && res.status < 500) return new ProviderBadRequestError(init);
  return new ProviderUnavailableError(init);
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

// 工厂函数：按 spec.runtime 选 EmbeddingBackend
//   - runtime='onnx' → 新 OnnxLocalEmbeddingAdapter（接真 transformers pipeline）；
//     无模型时构造抛 ConfigInvalidError（QQ-0006 不降级）
//   - runtime='api'  → ApiEmbeddingAdapter；无 transport 时构造成功，但 embed()
//     抛 ConfigInvalidError（不静默返回常量向量）
//   旧 MockLocalEmbeddingAdapter 不再被工厂装配——runtime='onnx' 且需要 mock 时
//   显式 new MockLocalEmbeddingAdapter（仅限 tests/benchmarks，QQ-0006 守护）。
export function createEmbeddingBackend(
  spec: EmbeddingModelSpec,
  api: ApiEmbeddingTransportOptions = {},
  onnxOptions: { modelDir?: string } = {},
): EmbeddingBackend {
  if (spec.runtime === 'onnx') {
    // 动态 import 避免 SSR / Native-loading 时 pull @huggingface/transformers
    //   当 bundlers 把它 tree-shake 失败时。
    return createOnnxFromSpec(spec, onnxOptions.modelDir);
  }
  return new ApiEmbeddingAdapter({ spec, ...api });
}

function createOnnxFromSpec(spec: EmbeddingModelSpec, modelDir?: string): EmbeddingBackend {
  // spec.runtime !== 'onnx' 的 case 不应到达此处；前置 runtime check 在工厂层做。
  return new OnnxLocalEmbeddingAdapter({
    spec,
    ...(modelDir !== undefined ? { modelDir } : {}),
  });
}

// 「embedding.prefix_violation 恒为 0」的语义层契约：
//   该函数返回 true 当且仅当 channel enabled 且 violation 占比为 0
export function isChannelHealthy(state: EmbeddingRouterState): boolean {
  if (state.channel.kind !== 'enabled') return false;
  return state.compliance.violations === 0;
}

// provider id 集合的便捷类型
export type EmbeddingProvider = ProviderId;
