import {
  ConfigInvalidError,
  EmbeddingChunkTooLongError,
  EmbeddingDimMismatchError,
  type EmbeddingModelSpec,
  EmbeddingPrefixViolationError,
  type EmbedRequest,
  makeApiEmbeddingSpec,
  ProviderAuthError,
  ProviderRateLimitedError,
  ProviderUnavailableError,
  ShanhaiError,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  ApiEmbeddingAdapter,
  createEmbeddingBackend,
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  EmbeddingRouter,
  exceedsMaxInput,
  isChannelHealthy,
  isPrefixCompliant,
  joinedInput,
  l2NormalizeInPlace,
  MockLocalEmbeddingAdapter,
  prefixFor,
  verifyDimensionTriple,
} from './prefix.ts';

const LOCAL_SPEC: EmbeddingModelSpec = DEFAULT_LOCAL_EMBEDDING_SPEC;
const OPENAI_SPEC: EmbeddingModelSpec = makeApiEmbeddingSpec('text-embedding-3-small', 1536);

function req(purpose: EmbedRequest['purpose'], inputs: string[]): EmbedRequest {
  return { purpose, inputs, model: LOCAL_SPEC.id };
}

// ---------- QQ-0006 接真：mock HTTP transport（记录调用 + 按输入派生确定性向量） ----------

const API_BASE = 'https://embeddings.test';

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

// 与 MockLocalEmbeddingAdapter.encoding 同源的确定性伪向量（未归一化）
function seededVector(text: string, dims: number): number[] {
  let seed = fnv1a(text);
  const v = new Array<number>(dims);
  for (let i = 0; i < dims; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    v[i] = (seed / 0xffffffff) * 2 - 1;
  }
  return v;
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: { model?: string; input?: string[]; dimensions?: number };
}

interface MockTransportOptions {
  dims?: number;
  fixedVector?: number[];
  status?: number;
}

function mockEmbeddingsTransport(opts: MockTransportOptions = {}): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const dims = opts.dims ?? OPENAI_SPEC.dimensions;
  const status = opts.status ?? 200;
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const parsed =
      rawBody.length > 0
        ? (JSON.parse(rawBody) as RecordedCall['body'])
        : ({} as RecordedCall['body']);
    const headers: Record<string, string> = {};
    const h = init?.headers;
    if (h != null && !(h instanceof Headers) && !Array.isArray(h)) Object.assign(headers, h);
    calls.push({ url: String(url), method: init?.method ?? 'GET', headers, body: parsed });
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: 'mock failure' } }), { status });
    }
    const inputs = Array.isArray(parsed.input) ? parsed.input : [];
    const data = inputs.map((text, index) => ({
      index,
      ...(opts.fixedVector !== undefined
        ? { embedding: opts.fixedVector }
        : { embedding: seededVector(text, dims) }),
    }));
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

function apiReq(purpose: EmbedRequest['purpose'], inputs: string[]): EmbedRequest {
  return { purpose, inputs, model: OPENAI_SPEC.id };
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

describe('embedding / prefix tools (M3-02 §5.6.2)', () => {
  it('prefixFor returns query: for purpose=query', () => {
    expect(prefixFor(LOCAL_SPEC, 'query')).toBe('query: ');
  });

  it('prefixFor returns passage: for purpose=code_index', () => {
    expect(prefixFor(LOCAL_SPEC, 'code_index')).toBe('passage: ');
  });

  it('prefixFor returns passage: for purpose=memory', () => {
    expect(prefixFor(LOCAL_SPEC, 'memory')).toBe('passage: ');
  });

  it('prefixFor returns "" for API spec (prefix=null)', () => {
    expect(prefixFor(OPENAI_SPEC, 'query')).toBe('');
    expect(prefixFor(OPENAI_SPEC, 'code_index')).toBe('');
  });

  it('joinedInput composes prefix + raw and reports prefixLen', () => {
    const j = joinedInput(LOCAL_SPEC, 'query', 'hello');
    expect(j.text).toBe('query: hello');
    expect(j.prefixLen).toBe(7);
  });

  it('isPrefixCompliant true when joined text starts with required prefix', () => {
    expect(isPrefixCompliant(LOCAL_SPEC, 'query', 'query: hello')).toBe(true);
    expect(isPrefixCompliant(LOCAL_SPEC, 'code_index', 'passage: code')).toBe(true);
  });

  it('isPrefixCompliant false when prefix is missing', () => {
    expect(isPrefixCompliant(LOCAL_SPEC, 'query', 'hello')).toBe(false);
    expect(isPrefixCompliant(LOCAL_SPEC, 'memory', 'no-prefix-here')).toBe(false);
  });

  it('isPrefixCompliant true when API spec prefix is null', () => {
    expect(isPrefixCompliant(OPENAI_SPEC, 'query', 'no prefix needed')).toBe(true);
  });

  it('exceedsMaxInput returns true for very long input', () => {
    expect(exceedsMaxInput(LOCAL_SPEC, 'x'.repeat(10_000), 'passage: ', undefined)).toBe(true);
  });

  it('exceedsMaxInput returns false for short input', () => {
    expect(exceedsMaxInput(LOCAL_SPEC, 'short', 'query: ', undefined)).toBe(false);
  });

  it('l2NormalizeInPlace makes vector unit length', () => {
    const v = [3, 4];
    const r = l2NormalizeInPlace(v);
    expect(r).toBe(v);
    const s = Math.sqrt((v[0] ?? 0) ** 2 + (v[1] ?? 0) ** 2);
    expect(s).toBeCloseTo(1, 10);
  });

  it('l2NormalizeInPlace returns zero vector unchanged (no NaN)', () => {
    const v = [0, 0, 0];
    const r = l2NormalizeInPlace(v);
    expect(r).toEqual([0, 0, 0]);
  });
});

describe('verifyDimensionTriple (M3-02 §5.6.4 三向校验)', () => {
  it('ok when stored / current / vec0TableDims all match', () => {
    const r = verifyDimensionTriple({
      storedBackend: 'local',
      storedModel: 'multilingual-e5-small',
      storedDims: 384,
      currentSpecBackend: 'local',
      currentSpecModel: 'multilingual-e5-small',
      currentSpecDims: 384,
      vec0TableDims: 384,
    });
    expect(r.ok).toBe(true);
  });

  it('reject when stored backend != current', () => {
    const r = verifyDimensionTriple({
      storedBackend: 'api',
      storedModel: 'multilingual-e5-small',
      storedDims: 384,
      currentSpecBackend: 'local',
      currentSpecModel: 'multilingual-e5-small',
      currentSpecDims: 384,
      vec0TableDims: 384,
    });
    expect(r.ok).toBe(false);
  });

  it('reject when stored model differs', () => {
    const r = verifyDimensionTriple({
      storedBackend: 'local',
      storedModel: 'bge-small-zh',
      storedDims: 384,
      currentSpecBackend: 'local',
      currentSpecModel: 'multilingual-e5-small',
      currentSpecDims: 384,
      vec0TableDims: 384,
    });
    expect(r.ok).toBe(false);
  });

  it('reject when stored dims differ from current', () => {
    const r = verifyDimensionTriple({
      storedBackend: 'local',
      storedModel: 'multilingual-e5-small',
      storedDims: 768,
      currentSpecBackend: 'local',
      currentSpecModel: 'multilingual-e5-small',
      currentSpecDims: 384,
      vec0TableDims: 384,
    });
    expect(r.ok).toBe(false);
  });

  it('reject when vec0TableDims differs from currentSpecDims', () => {
    const r = verifyDimensionTriple({
      storedBackend: 'local',
      storedModel: 'multilingual-e5-small',
      storedDims: 384,
      currentSpecBackend: 'local',
      currentSpecModel: 'multilingual-e5-small',
      currentSpecDims: 384,
      vec0TableDims: 768,
    });
    expect(r.ok).toBe(false);
  });
});

describe('MockLocalEmbeddingAdapter (M3-02 §5.6.2 / §5.6.3)', () => {
  it('embeds inputs and returns vectors of spec.dimensions', async () => {
    const adapter = new MockLocalEmbeddingAdapter();
    const vectors = await adapter.embed(req('query', ['hello']));
    expect(vectors).toHaveLength(1);
    expect(vectors[0]).toHaveLength(LOCAL_SPEC.dimensions);
  });

  it('returns unit-length vectors when spec.normalize=true', async () => {
    const adapter = new MockLocalEmbeddingAdapter();
    const vectors = await adapter.embed(req('query', ['hello']));
    expect(vectors).toHaveLength(1);
    const [v] = vectors;
    if (!v) throw new Error('expected non-empty vectors');
    const sum = v.reduce((s, x) => s + x * x, 0);
    expect(Math.sqrt(sum)).toBeCloseTo(1, 6);
  });

  it('is deterministic: same input → same vector', async () => {
    const adapter = new MockLocalEmbeddingAdapter();
    const a = await adapter.embed(req('query', ['stable input']));
    const b = await adapter.embed(req('query', ['stable input']));
    expect(a[0]).toEqual(b[0]);
  });

  it('embeds without prefix for API spec (prefix=null)', async () => {
    const adapter = new MockLocalEmbeddingAdapter({ spec: makeApiEmbeddingSpec('mock', 64) });
    const vectors = await adapter.embed({
      purpose: 'query',
      inputs: ['no prefix here'],
      model: 'mock',
    });
    expect(vectors[0]).toHaveLength(64);
  });

  it('throws EmbeddingChunkTooLongError when input exceeds maxInputTokens', async () => {
    const adapter = new MockLocalEmbeddingAdapter();
    const longInput = 'x'.repeat(20_000);
    await expect(adapter.embed(req('code_index', [longInput]))).rejects.toBeInstanceOf(
      EmbeddingChunkTooLongError,
    );
  });

  it('prefix_violation counter stays at 0 with correct prefixFor calls', async () => {
    const adapter = new MockLocalEmbeddingAdapter();
    await adapter.embed(req('query', ['a']));
    await adapter.embed(req('code_index', ['b']));
    await adapter.embed(req('memory', ['c']));
    const counter = adapter.getPrefixComplianceCounter();
    expect(counter.total).toBe(3);
    expect(counter.violations).toBe(0);
  });
});

describe('ApiEmbeddingAdapter (M3-02 §5.6.2 API 通道 · QQ-0006 接真)', () => {
  it('rejects constructor when spec.prefix is not null', () => {
    expect(() => new ApiEmbeddingAdapter({ spec: LOCAL_SPEC })).toThrow(
      EmbeddingPrefixViolationError,
    );
  });

  it('throws ShanhaiError when no transport is injected (不再返回常量占位向量)', async () => {
    const adapter = new ApiEmbeddingAdapter({ spec: OPENAI_SPEC });
    await expect(adapter.embed(apiReq('query', ['api side']))).rejects.toBeInstanceOf(ShanhaiError);
  });

  it('throws ConfigInvalidError when fetchImpl injected but baseUrl missing', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({ spec: OPENAI_SPEC, fetchImpl: t.fetchImpl });
    await expect(adapter.embed(apiReq('query', ['api side']))).rejects.toBeInstanceOf(
      ConfigInvalidError,
    );
    expect(t.calls).toHaveLength(0);
  });

  it('POSTs to {baseUrl}/v1/embeddings with model/input, json + auth headers', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: `${API_BASE}/`,
      apiKey: 'sk-test',
      fetchImpl: t.fetchImpl,
    });
    await adapter.embed({ ...apiReq('query', ['hello']), dimensions: 1536 });
    expect(t.calls).toHaveLength(1);
    const call = t.calls[0];
    expect(call?.url).toBe(`${API_BASE}/v1/embeddings`);
    expect(call?.method).toBe('POST');
    expect(call?.headers['content-type']).toBe('application/json');
    expect(call?.headers['authorization']).toBe('Bearer sk-test');
    expect(call?.body.model).toBe(OPENAI_SPEC.id);
    expect(call?.body.input).toEqual(['hello']);
    expect(call?.body.dimensions).toBe(1536);
  });

  it('produces unit-length vectors via real HTTP path (L2 归一化 §5.6.3)', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    const vectors = await adapter.embed(apiReq('query', ['api side']));
    expect(vectors[0]).toHaveLength(OPENAI_SPEC.dimensions);
    const sum = vectors[0]?.reduce((s, x) => s + x * x, 0) ?? 0;
    expect(Math.sqrt(sum)).toBeCloseTo(1, 6);
  });

  it('keeps raw vectors untouched when spec.normalize=false', async () => {
    const spec: EmbeddingModelSpec = { ...OPENAI_SPEC, dimensions: 4, normalize: false };
    const t = mockEmbeddingsTransport({ fixedVector: [3, 4, 0, 0] });
    const adapter = new ApiEmbeddingAdapter({ spec, baseUrl: API_BASE, fetchImpl: t.fetchImpl });
    const vectors = await adapter.embed({ purpose: 'query', inputs: ['v'], model: spec.id });
    expect(vectors[0]).toEqual([3, 4, 0, 0]);
  });

  it('L2-normalizes non-unit response vectors when spec.normalize=true', async () => {
    const spec: EmbeddingModelSpec = { ...OPENAI_SPEC, dimensions: 4 };
    const t = mockEmbeddingsTransport({ fixedVector: [3, 4, 0, 0] });
    const adapter = new ApiEmbeddingAdapter({ spec, baseUrl: API_BASE, fetchImpl: t.fetchImpl });
    const vectors = await adapter.embed({ purpose: 'query', inputs: ['v'], model: spec.id });
    expect(vectors[0]).toEqual([0.6, 0.8, 0, 0]);
  });

  it('does NOT prepend prefix when spec.prefix=null (请求体原文直发)', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    const counter = adapter.getPrefixComplianceCounter();
    await adapter.embed(apiReq('code_index', ['should stay plain']));
    expect(t.calls[0]?.body.input).toEqual(['should stay plain']);
    // API 通道不会因缺 prefix 而增加 violation（isPrefixCompliant 在 prefix=null 时返回 true）
    expect(counter.total).toBe(1);
    expect(counter.violations).toBe(0);
  });

  it('splits inputs into ceil(n/maxBatch) POSTs and preserves input order', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    const inputs = Array.from({ length: 250 }, (_, i) => `chunk-${i}`);
    const vectors = await adapter.embed(apiReq('code_index', inputs));
    expect(t.calls).toHaveLength(3);
    expect(t.calls.map((c) => c.body.input?.length)).toEqual([100, 100, 50]);
    expect(vectors).toHaveLength(250);
    expect(vectors[0]).toEqual(l2NormalizeInPlace(seededVector('chunk-0', OPENAI_SPEC.dimensions)));
    expect(vectors[249]).toEqual(
      l2NormalizeInPlace(seededVector('chunk-249', OPENAI_SPEC.dimensions)),
    );
  });

  it('throws EmbeddingDimMismatchError when API returns wrong dims (§5.6.4 禁零填充/截断)', async () => {
    const t = mockEmbeddingsTransport({ dims: OPENAI_SPEC.dimensions - 1 });
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    await expect(adapter.embed(apiReq('query', ['a']))).rejects.toBeInstanceOf(
      EmbeddingDimMismatchError,
    );
  });

  it('throws EmbeddingChunkTooLongError before any HTTP call when input exceeds maxInputTokens', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    await expect(adapter.embed(apiReq('code_index', ['x'.repeat(20_000)]))).rejects.toBeInstanceOf(
      EmbeddingChunkTooLongError,
    );
    expect(t.calls).toHaveLength(0);
  });

  it('maps HTTP 401 to ProviderAuthError', async () => {
    const t = mockEmbeddingsTransport({ status: 401 });
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    await expect(adapter.embed(apiReq('query', ['a']))).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it('maps HTTP 429 to ProviderRateLimitedError', async () => {
    const t = mockEmbeddingsTransport({ status: 429 });
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    await expect(adapter.embed(apiReq('query', ['a']))).rejects.toBeInstanceOf(
      ProviderRateLimitedError,
    );
  });

  it('maps HTTP 500 to ProviderUnavailableError', async () => {
    const t = mockEmbeddingsTransport({ status: 500 });
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    await expect(adapter.embed(apiReq('query', ['a']))).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  it('wraps transport-level fetch failure into ProviderUnavailableError', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const adapter = new ApiEmbeddingAdapter({ spec: OPENAI_SPEC, baseUrl: API_BASE, fetchImpl });
    await expect(adapter.embed(apiReq('query', ['a']))).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  it('throws ProviderUnavailableError on malformed response (data count mismatch)', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200 });
    const adapter = new ApiEmbeddingAdapter({ spec: OPENAI_SPEC, baseUrl: API_BASE, fetchImpl });
    await expect(adapter.embed(apiReq('query', ['a']))).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  it('throws ProviderUnavailableError when embedding contains non-finite value', async () => {
    // JSON 无法表达 NaN：服务端返回 null 即视为退化响应
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [null, 1] }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const spec: EmbeddingModelSpec = { ...OPENAI_SPEC, dimensions: 2 };
    const adapter = new ApiEmbeddingAdapter({ spec, baseUrl: API_BASE, fetchImpl });
    await expect(
      adapter.embed({ purpose: 'query', inputs: ['a'], model: spec.id }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('ApiEmbeddingAdapter 负向退化断言红线 (QQ-0006(c) · §15.5 风格)', () => {
  // 红线：占位实现（常量向量）一旦回归，本组测试必须失败。

  it('红线 1: 无 transport 时 embed 必须抛 ShanhaiError，绝不静默返回向量', async () => {
    const adapter = new ApiEmbeddingAdapter({ spec: OPENAI_SPEC });
    let returned: number[][] | null = null;
    try {
      returned = await adapter.embed(apiReq('query', ['a', 'b']));
    } catch (e) {
      expect(e).toBeInstanceOf(ShanhaiError);
      expect((e as ShanhaiError).retryable).toBe(false);
    }
    expect(returned).toBeNull();
  });

  it('红线 2: 不同输入的向量两两余弦相似度不得全为 1（常量占位检测）', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    const vectors = await adapter.embed(
      apiReq('query', ['login handler', 'database migration', 'retry policy']),
    );
    expect(vectors).toHaveLength(3);
    // 若实现退回 placeholderVector（全 1/√dims），任意两向量 cos ≡ 1，此断言必炸
    const [v0, v1, v2] = vectors as [number[], number[], number[]];
    expect(cosine(v0, v1)).toBeLessThan(1 - 1e-9);
    expect(cosine(v0, v2)).toBeLessThan(1 - 1e-9);
    expect(cosine(v1, v2)).toBeLessThan(1 - 1e-9);
    expect(vectors[0]).not.toEqual(vectors[1]);
  });

  it('红线 3: 输出不得等于常量填充向量 1/√dims（旧占位形态）', async () => {
    const t = mockEmbeddingsTransport();
    const adapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    const vectors = await adapter.embed(apiReq('query', ['anything']));
    const placeholder = new Array<number>(OPENAI_SPEC.dimensions).fill(
      1 / Math.sqrt(OPENAI_SPEC.dimensions),
    );
    expect(vectors[0]).not.toEqual(placeholder);
  });
});

describe('createEmbeddingBackend factory (M3-02)', () => {
  // M3-02 LLM-as-a-classifier 接真：runtime='onnx' 现在装配 OnnxLocalEmbeddingAdapter，
  //   而不是 MockLocal。缺模型时构造抛 ConfigInvalidError（QQ-0006/ADR-0018 不降级）。
  it('returns OnnxLocalEmbeddingAdapter for onnx runtime (throws ConfigInvalidError without model)', () => {
    expect(() => createEmbeddingBackend(LOCAL_SPEC)).toThrow(ConfigInvalidError);
  });

  it('accepts explicit modelDir override to skip auto-detection', () => {
    // fake modelDir 通过 fileExists=false 显式制造"缺模型"路径，
    //   验证工厂透传 modelDir 参数不破坏 onnxOptions 字段语义。
    const tmpPath = 'C:\\__shanhai_test_no_model_dir__';
    expect(() => createEmbeddingBackend(LOCAL_SPEC, {}, { modelDir: tmpPath })).toThrow(
      ConfigInvalidError,
    );
  });

  it('returns ApiEmbeddingAdapter for api runtime', () => {
    const b = createEmbeddingBackend(OPENAI_SPEC);
    expect(b.kind).toBe('api');
  });
});

// ─── M3-02 / M6-04 待办：真 sha256 占位 ──────────────────────────────────────
//   §5.6.5 / ADR-0005 / ADR-0018：DEFAULT_LOCAL_EMBEDDING_SPEC.artifacts[].sha256 必须是
//   HuggingFace LFS 上 Xenova/multilingual-e5-small 三个 artifact 的真 sha256。本沙箱无外网
//   （ENOTSOCK，§15.5 隐私红线），无法在线核验；占位 '' 必须让任何 `download` 立刻抛
//   ConfigInvalidError，验证链 fail-fast。
//   当 §5.6.4 M6-04 真模型落地（下载到 <dataDir>/models/<specId>/）后，本卡只需把真 sha
//   粘到 DEFAULT_LOCAL_EMBEDDING_SPEC.artifacts[].sha256 字段即可。
//   本组 it.todo 是占位追踪：vitest 把 todo 标 pending（不影响绿），reviewer 可借此识别未填。
describe('DEFAULT_LOCAL_EMBEDDING_SPEC artifacts sha256 (M3-02 / M6-04)', () => {
  it.todo('every artifacts[].sha256 must be 64-hex after M6-04 fills real values');
  it.todo('every artifacts[].sizeBytes must equal HF LFS bytes after M6-04 fills real values');
});

describe('EmbeddingRouter (M3-02 §5.6.4 通道状态)', () => {
  it('snapshot: enabled when storedTriple=null (first-time path)', () => {
    const adapter = new MockLocalEmbeddingAdapter();
    const router = new EmbeddingRouter({
      backend: adapter,
      storedTriple: null,
      vec0TableDims: 384,
    });
    const s = router.snapshot();
    expect(s.channel.kind).toBe('enabled');
    expect(isChannelHealthy(s)).toBe(true);
  });

  it('snapshot: rebuild_required when stored dims differ', () => {
    const adapter = new MockLocalEmbeddingAdapter();
    const router = new EmbeddingRouter({
      backend: adapter,
      storedTriple: {
        storedBackend: 'local',
        storedModel: 'multilingual-e5-small',
        storedDims: 768,
        currentSpecBackend: 'local',
        currentSpecModel: 'multilingual-e5-small',
        currentSpecDims: 384,
        vec0TableDims: 768,
      },
      vec0TableDims: 768,
    });
    const s = router.snapshot();
    expect(s.channel.kind).toBe('rebuild_required');
    expect(isChannelHealthy(s)).toBe(false);
  });

  it('verifyDimensions returns Err on mismatch', () => {
    const adapter = new MockLocalEmbeddingAdapter();
    const router = new EmbeddingRouter({
      backend: adapter,
      storedTriple: null,
      vec0TableDims: 384,
    });
    const r = router.verifyDimensions(
      {
        storedBackend: 'local',
        storedModel: 'multilingual-e5-small',
        storedDims: 768,
        currentSpecBackend: 'local',
        currentSpecModel: 'multilingual-e5-small',
        currentSpecDims: 384,
        vec0TableDims: 768,
      },
      { backend: 'local', model: 'multilingual-e5-small', dims: 384 },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(EmbeddingDimMismatchError);
    }
  });
});

describe('M3-02 §5.6.2 prefix 关键不变性 (5.6.2 单测)', () => {
  // ADR-0005 决策 2 第 4 条: 必须有专门单测
  //   ①同文本加/不加前缀的向量余弦相似度显著 < 1
  //   ②query: 与 passage: 产生的向量互不相同
  //   ③API 后端下入库内容不含任何前缀字符串
  const adapter = new MockLocalEmbeddingAdapter();

  it('with-prefix vs no-prefix vector are NOT cos-equal (significantly < 1)', async () => {
    const withPrefix = await adapter.embed(req('query', ['search "database migration"']));
    // 注：Mock 端对 noPrefix 调用会因 prefix_violation 抛错；
    //   此处用 API 通道（prefix=null + mock transport）产生 noPrefix 视角的向量对比
    const t = mockEmbeddingsTransport();
    const apiAdapter = new ApiEmbeddingAdapter({
      spec: OPENAI_SPEC,
      baseUrl: API_BASE,
      fetchImpl: t.fetchImpl,
    });
    const apiNoPrefix = await apiAdapter.embed({
      purpose: 'query',
      inputs: ['search "database migration"'],
      model: OPENAI_SPEC.id,
    });
    // Mock 端的 withPrefix 与 API 端的 noPrefix 应显著不同（cos < 0.5）
    //   因为 hash seed 不同（一个含 prefix 一个不含），向量方向必然差异
    const c = cosine(withPrefix[0] as number[], apiNoPrefix[0] as number[]);
    expect(Math.abs(c)).toBeLessThan(0.5);
  });

  it('query: vs passage: vectors differ on same raw text', async () => {
    const text = 'function handleLogin() { /* ... */ }';
    const qVec = await adapter.embed({ purpose: 'query', inputs: [text], model: LOCAL_SPEC.id });
    const pVec = await adapter.embed({
      purpose: 'code_index',
      inputs: [text],
      model: LOCAL_SPEC.id,
    });
    expect(qVec[0]).not.toEqual(pVec[0]);
  });
});

describe('M3-02 §5.6.4 四类禁止行为负向测试 (5.6.2 单测)', () => {
  // §5.6.4 严格禁止：
  //   零填充 / 截断 / 混用 / 静默重建
  //   本测试通过 detectForbiddenCompat 显式断言这些行为被拦截
  // （detectForbiddenCompat 在 contracts/types/embedding.ts 中定义；这里引用）

  it('detectForbiddenCompat: pad is forbidden when output < expected', async () => {
    const { detectForbiddenCompat } = await import('@shanhai/contracts');
    expect(detectForbiddenCompat(384, 768, 'pad').forbidden).toBe(true);
    expect(detectForbiddenCompat(768, 768, 'pad').forbidden).toBe(false);
  });

  it('detectForbiddenCompat: truncate is forbidden when output < expected', async () => {
    const { detectForbiddenCompat } = await import('@shanhai/contracts');
    expect(detectForbiddenCompat(384, 768, 'truncate').forbidden).toBe(true);
    expect(detectForbiddenCompat(768, 768, 'truncate').forbidden).toBe(false);
  });

  it('detectForbiddenCompat: mix is forbidden when dims differ', async () => {
    const { detectForbiddenCompat } = await import('@shanhai/contracts');
    expect(detectForbiddenCompat(384, 768, 'mix').forbidden).toBe(true);
    expect(detectForbiddenCompat(768, 768, 'mix').forbidden).toBe(false);
  });

  it('detectForbiddenCompat: normalize is always allowed (not in forbidden list)', async () => {
    const { detectForbiddenCompat } = await import('@shanhai/contracts');
    expect(detectForbiddenCompat(384, 768, 'normalize').forbidden).toBe(false);
    expect(detectForbiddenCompat(768, 768, 'normalize').forbidden).toBe(false);
  });
});
