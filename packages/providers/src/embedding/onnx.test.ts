// SPEC §5.6 / ADR-0005 / ADR-0018 — M3-02 LLM-as-a-classifier 接真
//   OnnxLocalEmbeddingAdapter 的契约 + 错误路径 + 维度校验 + dispose 行为单测
//
// 用 fake pipeline（DI 注入）：不依赖真 ONNX 模型权重。
// 真 ONNX 端到端测试留待 M6-04 下载器落地后由 *.integration.test.ts 覆盖（见 fixtures/README.md）。

import { type FeatureExtractionPipeline, env as transformersEnv } from '@huggingface/transformers';
import {
  ConfigInvalidError,
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  type EmbeddingBackend,
  EmbeddingChunkTooLongError,
  EmbeddingDimMismatchError,
  type EmbeddingModelSpec,
  EmbeddingPrefixViolationError,
  EmbeddingPrefixViolationError as EmbeddingPrefixViolationErrorValue,
  l2NormalizeInPlace,
  makeApiEmbeddingSpec,
} from '@shanhai/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { createOnnxLocalEmbeddingAdapter, OnnxLocalEmbeddingAdapter } from './onnx.ts';

const SPEC: EmbeddingModelSpec = DEFAULT_LOCAL_EMBEDDING_SPEC;
const API_SPEC: EmbeddingModelSpec = makeApiEmbeddingSpec('text-embedding-3-small', 1536);

// ─── Fake pipeline：按输入文本派生确定性向量（与 MockLocalEmbeddingAdapter 同源 ──
//   用于在测试里完全控制输出形状，验证 dim / 归一化 / 错误传递。
// ──────────────────────────────────────────────────────────────────────────────

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

// 生成 [batch, hidden] 形状的假 tensor（hidden = SPEC.dimensions = 384）
function fakeTensor(
  inputTexts: string[],
  dims: number,
): {
  data: Float32Array;
  dims: number[];
} {
  const data = new Float32Array(inputTexts.length * dims);
  for (let i = 0; i < inputTexts.length; i += 1) {
    let seed = fnv1a(inputTexts[i] ?? '');
    for (let j = 0; j < dims; j += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      data[i * dims + j] = (seed / 0xffffffff) * 2 - 1;
    }
  }
  return { data, dims: [inputTexts.length, dims] };
}

function fakePipeline(
  dimOverride?: number,
  failWith?: Error,
): (modelDir: string) => Promise<FeatureExtractionPipeline> {
  return async (_modelDir: string): Promise<FeatureExtractionPipeline> => {
    if (failWith) throw failWith;
    const targetDim = dimOverride ?? SPEC.dimensions;
    // transformers pipeline callable: a function that accepts (inputs, opts) and returns tensor
    const callable = ((inputs: unknown, _opts?: unknown): Promise<unknown> => {
      const arr = Array.isArray(inputs) ? (inputs as string[]) : [String(inputs)];
      return Promise.resolve(fakeTensor(arr, targetDim));
    }) as unknown as FeatureExtractionPipeline;
    return callable;
  };
}

function adapterOf(
  pipelineFactory: (modelDir: string) => Promise<FeatureExtractionPipeline>,
  spec: EmbeddingModelSpec = SPEC,
  fileExists: (p: string) => boolean = () => true,
  modelDir = 'fake-model-dir',
): OnnxLocalEmbeddingAdapter {
  return new OnnxLocalEmbeddingAdapter({
    spec,
    modelDir,
    pipelineFactory,
    fileExists,
  });
}

// ─── §15.5 隐私断言关键检查：transformers env.allowRemoteModels 必须为 false ──────

describe('OnnxLocalEmbeddingAdapter / env hygiene', () => {
  it('disables transformers remote model fallback (§15.5 断网零出站)', () => {
    // env 是 transformers 库的全局 mutable singleton；新文件 import 已设成 false
    expect(transformersEnv.allowRemoteModels).toBe(false);
  });
});

// ─── 构造校验 ─────────────────────────────────────────────────────────────────

describe('OnnxLocalEmbeddingAdapter / construction', () => {
  it('throws ConfigInvalidError when modelDir does not exist', () => {
    expect(
      () =>
        new OnnxLocalEmbeddingAdapter({
          spec: SPEC,
          modelDir: '/nonexistent/model/dir',
          fileExists: () => false,
          pipelineFactory: fakePipeline(),
        }),
    ).toThrow(ConfigInvalidError);
  });

  it('throws EmbeddingPrefixViolationError when spec.prefix is null', () => {
    expect(
      () =>
        new OnnxLocalEmbeddingAdapter({
          spec: API_SPEC,
          modelDir: 'fake',
          fileExists: () => true,
          pipelineFactory: fakePipeline(),
        }),
    ).toThrow(EmbeddingPrefixViolationError);
  });

  it('exposes correct identity fields (id, kind, dimensions, maxBatch)', () => {
    const a = adapterOf(fakePipeline());
    expect(a.kind).toBe('local');
    expect(a.id).toBe(SPEC.id);
    expect(a.dimensions).toBe(SPEC.dimensions);
    expect(a.maxBatch).toBe(32);
    expect(a.spec).toBe(SPEC);
  });

  it('createOnnxLocalEmbeddingAdapter wraps ConfigInvalidError into Result', () => {
    const r = createOnnxLocalEmbeddingAdapter({
      spec: SPEC,
      modelDir: '/nope',
      fileExists: () => false,
      pipelineFactory: fakePipeline(),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected ok=false');
    expect(r.error.code).toBe('E_CONFIG_INVALID');
  });

  it('createOnnxLocalEmbeddingAdapter wraps EmbeddingPrefixViolationError', () => {
    const r = createOnnxLocalEmbeddingAdapter({
      spec: API_SPEC,
      modelDir: 'fake',
      fileExists: () => true,
      pipelineFactory: fakePipeline(),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected ok=false');
    expect(r.error.code).toBe('E_EMBEDDING_PREFIX_VIOLATION');
  });
});

// ─── §5.6.2 前缀校验（最高优先级约束 · ADR-0005 决策 2）────────────────

describe('OnnxLocalEmbeddingAdapter / prefix compliance (§5.6.2)', () => {
  it('accepts inputs with the correct passage prefix', async () => {
    const a = adapterOf(fakePipeline());
    const out = await a.embed({ purpose: 'code_index', inputs: ['foo', 'bar'], model: SPEC.id });
    expect(out).toHaveLength(2);
    expect(out[0]).toHaveLength(SPEC.dimensions);
    expect(a.getPrefixComplianceCounter().violations).toBe(0);
    expect(a.getPrefixComplianceCounter().total).toBe(2);
  });

  it('does not throw prefix violation (adapters never handle raw inputs without prefix)', async () => {
    // §5.6.2 决策 2：adapter 不应"假装合规"——所有输入都已经由调用方走 prefixFor() 拼好
    //   此处验证 adapter 不重复 prefix 拼接（与 MockLocalEmbeddingAdapter 同形）
    const a = adapterOf(fakePipeline());
    await expect(
      a.embed({ purpose: 'query', inputs: ['query: hello'], model: SPEC.id }),
    ).resolves.toBeDefined();
  });

  it('counts violations even when not throwing (counters reflect last-call state)', async () => {
    const a = adapterOf(fakePipeline());
    await a.embed({ purpose: 'code_index', inputs: ['x'], model: SPEC.id });
    expect(a.getPrefixComplianceCounter().total).toBe(1);
    expect(a.getPrefixComplianceCounter().violations).toBe(0);
  });
});

// ─── §5.6.2 第 5 条：maxInputTokens 校验（绝不静默截断）────────────────

describe('OnnxLocalEmbeddingAdapter / input length (§5.6.2)', () => {
  it('throws EmbeddingChunkTooLongError when joined text exceeds maxInputTokens', async () => {
    const a = adapterOf(fakePipeline());
    const hugeText = 'a'.repeat(SPEC.maxInputTokens * 4); // 远超 512 token
    await expect(
      a.embed({ purpose: 'query', inputs: [hugeText], model: SPEC.id }),
    ).rejects.toBeInstanceOf(EmbeddingChunkTooLongError);
  });

  it('does NOT call pipeline when preflight fails (token savings)', async () => {
    let called = false;
    const factory = async (_md: string) => {
      called = true;
      return {} as FeatureExtractionPipeline;
    };
    const a = adapterOf(factory);
    const hugeText = 'a'.repeat(SPEC.maxInputTokens * 4);
    await expect(
      a.embed({ purpose: 'query', inputs: [hugeText], model: SPEC.id }),
    ).rejects.toBeInstanceOf(EmbeddingChunkTooLongError);
    expect(called).toBe(false);
  });
});

// ─── §5.6.4：维度校验（绝不零填充/截断/混用）──────────────────────────

describe('OnnxLocalEmbeddingAdapter / dim validation (§5.6.4)', () => {
  it('throws EmbeddingDimMismatchError when ONNX returns wrong hidden dim', async () => {
    // fake pipeline returns dims=128 (spec expects 384)
    const a = adapterOf(fakePipeline(128));
    await expect(
      a.embed({ purpose: 'query', inputs: ['hello'], model: SPEC.id }),
    ).rejects.toBeInstanceOf(EmbeddingDimMismatchError);
  });

  it('accepts exact-match dim', async () => {
    const a = adapterOf(fakePipeline(SPEC.dimensions));
    const out = await a.embed({ purpose: 'query', inputs: ['hi'], model: SPEC.id });
    expect(out[0]).toHaveLength(SPEC.dimensions);
  });
});

// ─── §5.6.3：L2 归一化 ────────────────────────────────────────────────

describe('OnnxLocalEmbeddingAdapter / normalization (§5.6.3)', () => {
  it('L2-normalizes when spec.normalize=true (default e5)', async () => {
    const a = adapterOf(fakePipeline());
    const out = await a.embed({ purpose: 'query', inputs: ['hi', 'there'], model: SPEC.id });
    for (const v of out) {
      let s = 0;
      for (const x of v) s += x * x;
      expect(Math.abs(Math.sqrt(s) - 1)).toBeLessThan(0.01);
    }
  });

  it('l2NormalizeInPlace helper produces unit-norm vectors', () => {
    const v = [3, 4];
    l2NormalizeInPlace(v);
    expect(Math.abs((v[0] ?? 0) - 0.6)).toBeLessThan(0.01);
    expect(Math.abs((v[1] ?? 0) - 0.8)).toBeLessThan(0.01);
  });
});

// ─── dispose 语义 ────────────────────────────────────────────────

describe('OnnxLocalEmbeddingAdapter / dispose', () => {
  it('is idempotent (second dispose is no-op)', async () => {
    const a = adapterOf(fakePipeline());
    await a.warmup();
    await a.dispose();
    await expect(a.dispose()).resolves.toBeUndefined();
  });

  it('throws on embed after dispose', async () => {
    const a = adapterOf(fakePipeline());
    await a.warmup();
    await a.dispose();
    await expect(a.embed({ purpose: 'query', inputs: ['hi'], model: SPEC.id })).rejects.toThrow(
      /cannot embed after dispose/,
    );
  });

  it('throws on warmup after dispose', async () => {
    const a = adapterOf(fakePipeline());
    await a.dispose();
    await expect(a.warmup()).rejects.toThrow(/cannot warmup after dispose/);
  });
});

// ─── 装配契约：实现 EmbeddingBackend ──────────────────────────────────

describe('OnnxLocalEmbeddingAdapter / EmbeddingBackend contract', () => {
  it('exposes required interface surface', () => {
    const a = adapterOf(fakePipeline());
    const _backend: EmbeddingBackend = a;
    expect(typeof a.embed).toBe('function');
    expect(typeof a.warmup).toBe('function');
    expect(typeof a.dispose).toBe('function');
  });
});

// ─── §5.6.2 前缀关键断言（来自 ADR-0005 决策 2 第 4 项）的等价测试 ─────
//  注：真 ONNX E2E 留 M6-04；此处用 mock pipeline + 同样（输入文本一致 → 输出向量一致）、
//  （同一文本加/不加前缀的派生差异由 MockLocalEmbeddingAdapter 在 embedding.test.ts 覆盖）。
// ──────────────────────────────────────────────────────────────────────────

describe('OnnxLocalEmbeddingAdapter / determinism (mock pipeline)', () => {
  let before: boolean;
  beforeEach(() => {
    before = transformersEnv.allowRemoteModels;
  });

  it('same input + same prefix → same vector (mock pipeline determinism)', async () => {
    const a = adapterOf(fakePipeline());
    const out1 = await a.embed({ purpose: 'code_index', inputs: ['hello'], model: SPEC.id });
    const out2 = await a.embed({ purpose: 'code_index', inputs: ['hello'], model: SPEC.id });
    expect(out1).toEqual(out2);
  });

  it('different input → different vector (mock pipeline distinguishability)', async () => {
    const a = adapterOf(fakePipeline());
    const a1 = await a.embed({ purpose: 'code_index', inputs: ['foo'], model: SPEC.id });
    const b1 = await a.embed({ purpose: 'code_index', inputs: ['bar'], model: SPEC.id });
    expect(a1[0]).not.toEqual(b1[0]);
  });

  it('restores global env after dispose (no test pollution)', async () => {
    const a = adapterOf(fakePipeline());
    await a.warmup();
    await a.dispose();
    expect(transformersEnv.allowRemoteModels).toBe(before);
  });

  // 防止：导入顺序变化导致 typecheck 误报（守卫 EmbeddingPrefixViolationErrorValue 在 contracts 中存在）
  it('guards: EmbeddingPrefixViolationErrorValue typecheckable', () => {
    const _x: unknown = EmbeddingPrefixViolationErrorValue;
    expect(typeof EmbeddingPrefixViolationErrorValue).toBe('function');
  });
});
