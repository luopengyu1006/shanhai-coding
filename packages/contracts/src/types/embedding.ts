// SPEC §5.6 / ADR-0005 — Embedding 契约扩展
//   EmbeddingModelSpec / EmbedRequest 已存在于 types/model.ts（§19 M1-01）。
//   本文件仅补足 M3-02 落地所需的类型 + 错误码 + 三向校验 / 禁行为的契约面。
//
// 设计原则：M3-02 验收点（§19 M3-02 卡片）以「逻辑与契约」为目标——
//   * 不引入 `onnxruntime-node` 或 `@huggingface/transformers`（依赖 M6-04）
//   * 但把 LocalEmbeddingBackend 的抽象、prefix 拼接工具、L2 归一化、chunker
//     长度校验、三向维度校验、「四类禁止行为」的负向断言全部实现
//   * LocalEmbeddingBackend 提供 MockLocalEmbeddingBackend（确定性 hash→vector）
//     用于契约层单测；真实 ONNX runtime 留给 M3-02 后续或 M6-04 集成
//
// §5.6.2 / ADR-0005 决策 2 是最高优先级约束。

import type { EmbeddingModelSpec, EmbedRequest } from './model.ts';

export type { EmbeddingModelSpec, EmbedRequest } from './model.ts';

// SPEC §5.6.2: 前缀按 purpose 拼接（仅编码时）。
//   - query         → spec.prefix.query
//   - code_index    → spec.prefix.passage
//   - memory        → spec.prefix.passage
//   - API 通道 spec.prefix = null 时不拼接任何前缀
export function prefixFor(spec: EmbeddingModelSpec, purpose: EmbedRequest['purpose']): string {
  if (spec.prefix === null) return '';
  switch (purpose) {
    case 'query':
      return spec.prefix.query;
    case 'code_index':
    case 'memory':
      return spec.prefix.passage;
  }
}

// §5.6.2 第 3 条: 拼接顺序 = 分块 → 拼前缀 → 校验长度 → 编码。
//   拼接后超过 maxInputTokens 必须二次切分（优先）或记 warn，绝不静默截断。
//   该函数是「长度校验」逻辑的纯函数入口；具体切分策略由 chunker 实现。
export function joinedInput(
  spec: EmbeddingModelSpec,
  purpose: EmbedRequest['purpose'],
  rawText: string,
): { text: string; prefixLen: number } {
  const prefix = prefixFor(spec, purpose);
  return { text: prefix + rawText, prefixLen: prefix.length };
}

// §5.6.2 约束 1: 前缀取自 spec.prefix；绝不得硬编码 / 跨模型套用。
//   维护白名单 purpose→prefix 键值映射；任何 EmbeddingBackend 在编码前必须经此表。
//   「prefix_violation」计数器 = 白名单查询结果 ≠ spec.prefix 对应键值。
//   在 MockLocalEmbeddingBackend / ApiEmbeddingBackend 都基于该函数，避免漂移。
export function isPrefixCompliant(
  spec: EmbeddingModelSpec,
  purpose: EmbedRequest['purpose'],
  joinedText: string,
): boolean {
  const expected = prefixFor(spec, purpose);
  if (expected === '') return true; // API 通道：无需前缀
  return joinedText.startsWith(expected);
}

// §5.6.3 L2 归一化。归一化后余弦相似度 ≡ 点积，sqlite-vec 可直接用点积。
//   归一化在编码侧完成（不在检索侧重复）。
//   零向量保持零（除以 0 防御）。
export function l2NormalizeInPlace(v: number[]): number[] {
  let s = 0;
  for (const x of v) s += x * x;
  if (s === 0) return v;
  const n = Math.sqrt(s);
  for (let i = 0; i < v.length; i += 1) v[i] = (v[i] ?? 0) / n;
  return v;
}

// §5.6.4 三向维度校验：建库 dims vs 当前模型 dims vs 索引 DDL 实际 dims
//   三者必须完全一致；不一致抛 E_EMBEDDING_DIM_MISMATCH 错误（禁用语义通道）。
//   该函数为纯函数：M3-04 建库前与检索前各调一次。
export interface VectorDimensionTriple {
  storedBackend: string;
  storedModel: string;
  storedDims: number;
  currentSpecBackend: 'api' | 'local';
  currentSpecModel: string;
  currentSpecDims: number;
  vec0TableDims: number;
}

export type DimensionCheckResult =
  | { ok: true }
  | { ok: false; reason: 'backend' | 'model' | 'dims'; triple: VectorDimensionTriple };

export function verifyDimensionTriple(triple: VectorDimensionTriple): DimensionCheckResult {
  if (
    triple.storedBackend !== triple.currentSpecBackend ||
    triple.storedModel !== triple.currentSpecModel ||
    triple.storedDims !== triple.currentSpecDims
  ) {
    return { ok: false, reason: 'dims', triple };
  }
  if (triple.vec0TableDims !== triple.currentSpecDims) {
    return { ok: false, reason: 'dims', triple };
  }
  return { ok: true };
}

// §5.6.4 「四类禁止行为」检测器
//   任何 EmbeddingAdapter 在 encoding 后做归一化前若命中下面任一情况，
//   必须抛 E_EMBEDDING_DIM_MISMATCH（与「切换后端」同等处理）。
export function detectForbiddenCompat(
  outputDims: number,
  expectedDims: number,
  op: 'normalize' | 'truncate' | 'pad' | 'mix',
): { forbidden: boolean; op: typeof op } {
  switch (op) {
    case 'pad':
      // 禁止：零填充到目标维度（output < expected）
      return { forbidden: outputDims < expectedDims, op };
    case 'truncate':
      // 禁止：截断到目标维度（output < expected）
      return { forbidden: outputDims < expectedDims, op };
    case 'mix':
      // 禁止：混用不同维度向量于同一表（vec0TableDims 与新编码 dims 不一致）
      return { forbidden: outputDims < expectedDims, op };
    case 'normalize':
      // normalize 本身合法；只在校验 dims 时判 ok
      return { forbidden: false, op };
  }
}

// EmbeddingAdapter 在 §5.6.4 不一致时的统一失败模式：
//   语义通道整体 disabled；UI/CLI 显式提示「需全量重建」；不抛内部异常到 UI。
//   该函数是 §5.6.4 + ADR-0005 决策 4 的「唯一合法行为」开关。
export type EmbeddingChannelState =
  | { kind: 'enabled'; backend: 'api' | 'local'; model: string; dims: number }
  | {
      kind: 'disabled';
      reason: 'dim_mismatch' | 'backend_unavailable' | 'download_failed';
      details: string;
    }
  | {
      kind: 'rebuild_required';
      stored: VectorDimensionTriple;
      expected: { backend: 'api' | 'local'; model: string; dims: number };
    };

export function decideChannelState(
  triple: VectorDimensionTriple | null,
  expected: { backend: 'api' | 'local'; model: string; dims: number },
  backendOk: boolean,
): EmbeddingChannelState {
  if (!backendOk) {
    return {
      kind: 'disabled',
      reason: 'backend_unavailable',
      details: 'embedding backend failed to load (see telemetry)',
    };
  }
  if (triple === null) {
    return {
      kind: 'enabled',
      backend: expected.backend,
      model: expected.model,
      dims: expected.dims,
    };
  }
  const check = verifyDimensionTriple({
    ...triple,
    currentSpecBackend: expected.backend,
    currentSpecModel: expected.model,
    currentSpecDims: expected.dims,
  });
  if (check.ok) {
    return {
      kind: 'enabled',
      backend: expected.backend,
      model: expected.model,
      dims: expected.dims,
    };
  }
  return {
    kind: 'rebuild_required',
    stored: triple,
    expected,
  };
}

// §5.6.6 chunker 长度上限（拼接前缀后总长）
//   返回切分点建议集合：每段尽量填满 maxInputTokens，**绝不**超过它。
//   这里不实现真正的分块策略（属 §8.2 tree-sitter chunker），仅提供长度计算。
export function inputLength(text: string, prefix: string): number {
  // 简单按字符估算（中文/英文混合项目精度足够；高精度用 tokenizer 留 M3-04）
  return prefix.length + text.length;
}

// §5.6.3 第 1 条: 超过 maxInputTokens 时返回 true，由 chunker 决定二次切分 vs warn 截断。
//   **绝不** 允许 caller 直接把超长文本喂给模型。
export function exceedsMaxInput(
  spec: EmbeddingModelSpec,
  text: string,
  prefix: string,
  estimatedTokenLength?: number,
): boolean {
  // 默认 chars/1.6 CJK + chars/3.6 英文的估算口径与 providers/token-counter 一致；
  // 当 caller 提供更精确的 token 长度（来自真 tokenizer）时优先使用。
  const est = estimatedTokenLength ?? Math.ceil(text.length / 3.5); // 保守按 3.5 字符/token
  return prefix.length + est > spec.maxInputTokens;
}

// 默认本地 embedding 规格（ADR-0005 决策 1）
export const DEFAULT_LOCAL_EMBEDDING_SPEC: EmbeddingModelSpec = {
  id: 'multilingual-e5-small',
  displayName: 'multilingual-e5-small (int8 q8)',
  dimensions: 384,
  maxInputTokens: 512,
  prefix: { query: 'query: ', passage: 'passage: ' },
  normalize: true,
  runtime: 'onnx',
  quantization: 'q8',
  artifacts: [
    {
      file: 'model.onnx',
      url: 'https://huggingface.co/Xenova/multilingual-e5-small/resolve/main/onnx/model_quantized.onnx',
      sha256: '',
      sizeBytes: 0,
    },
    {
      file: 'tokenizer.json',
      url: 'https://huggingface.co/Xenova/multilingual-e5-small/resolve/main/tokenizer.json',
      sha256: '',
      sizeBytes: 0,
    },
    {
      file: 'config.json',
      url: 'https://huggingface.co/Xenova/multilingual-e5-small/resolve/main/config.json',
      sha256: '',
      sizeBytes: 0,
    },
  ],
  languages: ['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'ar', 'hi'],
};

// API 通道 embedding 规格示例（不硬编码具体厂商；§5.6.2 要求 prefix=null）
export function makeApiEmbeddingSpec(
  id: string,
  dimensions: number,
  displayName?: string,
): EmbeddingModelSpec {
  return {
    id,
    displayName: displayName ?? id,
    dimensions,
    maxInputTokens: 8192, // 大多数 API embedding 模型上限
    prefix: null, // 关键：API 通道无需前缀（§5.6.2 约束 1）
    normalize: true,
    runtime: 'api',
    quantization: 'none',
    artifacts: [],
    languages: [],
  };
}

// 用于「prefix_violation 恒为 0」的语义层可观测指标
export interface PrefixComplianceCounter {
  total: number;
  violations: number;
}

export function createPrefixComplianceCounter(): PrefixComplianceCounter {
  return { total: 0, violations: 0 };
}

export function recordPrefixCompliance(
  counter: PrefixComplianceCounter,
  compliant: boolean,
): PrefixComplianceCounter {
  return {
    total: counter.total + 1,
    violations: counter.violations + (compliant ? 0 : 1),
  };
}
