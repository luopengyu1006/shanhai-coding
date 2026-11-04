/**
 * usage-extractor.ts — 把不同 OpenAI 兼容端返回的 usage JSON 规范化
 *
 * §Usage-multi-source：同一逻辑字段（prompt_tokens / cached / reasoning / cost）
 *   在不同 provider 上有 N 种写法。按"先平铺后嵌套、先精确后泛化"的顺序试 lookup 链；
 *   第一个返回**有效数字**（> 0，或 ≥ 0 但不是 undefined）的路径胜出。
 *
 * 设计动机：
 *   - DeepSeek 平铺 `prompt_cache_hit_tokens`（顶层） + 嵌套 `prompt_tokens_details.cached_tokens`
 *     —— 等价字段，按用户反馈优先读平铺（更直接）
 *   - MiniMax / OpenAI 嵌套 `prompt_tokens_details.cached_tokens`
 *   - 未来 Anthropic（虽然走 anthropic/provider.ts 单独路径）若复用此解析器，会
 *     走 `cache_read_input_tokens`（Anthropic 风格）路径
 *   - 自建网关可能拼成 `cached_tokens` / `cost_usd` / `costUsd` 等
 *
 * 扩展方式：往对应的 PATH 数组里加一行；按"优先级高→低"插入到合适位置。
 *
 * 不动：
 *   - LlmUsage contract（contracts 里的字段名不变）
 *   - finalizeAccumulator 调用方式（只是把硬编码替换成 pickNumber 调用）
 *   - StreamChunk 类型（仍然 emit 单个 usage chunk）
 */

import type { ProviderId } from '@shanhai/contracts';

/**
 * Lookup 链：每个函数接收原始 usage JSON，返回该字段的候选值（数字或 undefined）。
 * 优先级顺序：先列表里的，胜出规则见 pickNumber。
 *
 * 添加新 provider 字段时：
 *   1) 把字段名 path 写成 `(u) => u['xxx']` 形式
 *   2) 按"平铺 > 嵌套"、"精确 > 泛化"原则插入到合适位置
 *   3) 加单测（§Usage-multi-source 测试套件）
 */
type UsageFieldPath = (u: Record<string, unknown>) => unknown;

// ─── prompt_tokens：所有 OpenAI 兼容端都在顶层（DeepSeek / OpenAI / MiniMax 都一样）───
const PROMPT_TOKENS_PATHS: UsageFieldPath[] = [
  (u) => u['prompt_tokens'], // OpenAI / MiniMax / DeepSeek 标准
  (u) => u['promptTokens'], // 部分自定义端用 camelCase
];

// ─── completion_tokens ───
const COMPLETION_TOKENS_PATHS: UsageFieldPath[] = [
  (u) => u['completion_tokens'],
  (u) => u['completionTokens'],
];

// ─── cached_prompt_tokens：字段名差异最大，lookup 链最长 ───
//   优先级：DeepSeek 平铺 > OpenAI 嵌套 details > 部分兼容端平铺 > Anthropic > 通用兜底
//   §Cache-diag：每条 path 带 label —— 用于诊断"命中率低"到底是真没命中，
//   还是端上根本没返这个字段（label=null 说明一条都没命中）。
const CACHED_PROMPT_TOKENS_PATHS: { label: string; path: UsageFieldPath }[] = [
  { label: 'prompt_cache_hit_tokens', path: (u) => u['prompt_cache_hit_tokens'] }, // DeepSeek 平铺（用户反馈"优先读前者"）
  { label: 'cached_prompt_tokens', path: (u) => u['cached_prompt_tokens'] }, // 部分 OpenAI 兼容端用 snake_case 平铺
  {
    label: 'prompt_tokens_details.cached_tokens',
    path: (u) =>
      (u['prompt_tokens_details'] as Record<string, unknown> | undefined)?.['cached_tokens'],
  }, // OpenAI 嵌套
  { label: 'cache_read_input_tokens', path: (u) => u['cache_read_input_tokens'] }, // Anthropic（跨 provider 兼容）
  { label: 'cached_tokens', path: (u) => u['cached_tokens'] }, // 通用兜底
];

// ─── reasoning_tokens：仅推理模型返回 ───
const REASONING_TOKENS_PATHS: UsageFieldPath[] = [
  (u) =>
    (u['completion_tokens_details'] as Record<string, unknown> | undefined)?.['reasoning_tokens'], // OpenAI/MiniMax 推理模型
  (u) => u['reasoning_tokens'], // 通用兜底
];

// ─── cost_usd：少数端会直接给价格（自建网关 / 计费代理） ───
const COST_USD_PATHS: UsageFieldPath[] = [(u) => u['cost_usd'], (u) => u['costUsd']];

/**
 * pickNumber：按 lookup 链顺序，第一个返回"有效数字"的路径胜出。
 *   "有效数字"定义为：type === 'number' && Number.isFinite(v) && v >= 0
 *   - 真有数字（包括 0）：返回该数字（即使是 0 也胜出，因为 0 是合法"未命中缓存"语义）
 *   - 全是 undefined / 非数字：返回 0（缺省兜底）
 *
 * 注意：**0 也算有效**。原因是 DeepSeek 对"无缓存命中"会返回 `prompt_cache_hit_tokens: 0`，
 * 这是有意义的语义（确实没命中）。如果改"非 0 优先"，0 会被错误地判成"缺省"，
 * 后续 path 才读到真值 → 反而错。
 */
function pickNumber(raw: Record<string, unknown>, paths: UsageFieldPath[]): number {
  let fallback = 0;
  for (const path of paths) {
    const v = path(raw);
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      return v;
    }
    if (fallback === 0 && typeof v === 'number' && Number.isFinite(v)) {
      fallback = v;
    }
  }
  return fallback;
}

/**
 * 把原始 usage JSON 规范化成 LlmUsage 字段。
 *   - promptTokens: 全路径尝试，第一个 ≥ 0 数字胜出
 *   - cachedPromptTokens / reasoningTokens: 同上
 *   - costUsd: 同上（多数端不发，0 兜底）
 *
 * 输出字段顺序固定，与 LlmUsage contract 一致。
 */
export function extractUsage(rawUsage: Record<string, unknown>): {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  reasoningTokens: number;
  costUsd: number;
} {
  return {
    promptTokens: pickNumber(rawUsage, PROMPT_TOKENS_PATHS),
    completionTokens: pickNumber(rawUsage, COMPLETION_TOKENS_PATHS),
    cachedPromptTokens: pickNumber(
      rawUsage,
      CACHED_PROMPT_TOKENS_PATHS.map((e) => e.path),
    ),
    reasoningTokens: pickNumber(rawUsage, REASONING_TOKENS_PATHS),
    costUsd: pickNumber(rawUsage, COST_USD_PATHS),
  };
}

/**
 * §Cache-diag：诊断"缓存命中率低"的真伪。
 *
 *   返回值语义：
 *     - path !== null → usage 里有这个字段，value 是它报的值（0 = 真没命中）
 *     - path === null → usage 里**一条 cached 字段都没有** → 端没返缓存数据，
 *       此时"命中率 0"是**没测到**，不是没命中（先修字段映射，再谈缓存策略）
 *
 *   仅用于诊断日志 / 单测，不进 LlmUsage contract。
 */
export function describeCachedTokens(rawUsage: Record<string, unknown>): {
  path: string | null;
  value: number;
} {
  for (const entry of CACHED_PROMPT_TOKENS_PATHS) {
    const v = entry.path(rawUsage);
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      return { path: entry.label, value: v };
    }
  }
  return { path: null, value: 0 };
}

/**
 * 整条 usage chunk 的 emit（包含 modelId / providerId / timing 等固定字段）。
 * 把 SSE 解析的"几行 JSON"封装成统一的 LlmUsage。
 */
export function buildUsageChunk(
  rawUsage: Record<string, unknown>,
  modelId: string,
  providerId: ProviderId,
  latencyMs: number,
  ttftMs: number,
): import('@shanhai/contracts').LlmStreamChunk {
  const u = extractUsage(rawUsage);
  return {
    type: 'usage',
    usage: {
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      cachedPromptTokens: u.cachedPromptTokens,
      costUsd: u.costUsd,
      modelId,
      providerId,
      latencyMs,
      ttftMs,
      // §Reasoning-fix：透传到 LlmUsage（仅推理模型非 0）。cond ? set : omit 让下游
      //   区分"模型返 0"（真无思维链）和"模型没返"（普通模型）。下游可选项访问。
      ...(u.reasoningTokens > 0 ? { reasoningTokens: u.reasoningTokens } : {}),
    },
  };
}

/**
 * §Reasoning-fix 配套：把 DeepSeek 特有的 `prompt_cache_miss_tokens` 也读出来。
 *   不同于 cached（命中），miss 是"未命中缓存"——成本不同。
 *   不进 LlmUsage contract（避免扩张），仅在 extractor 内部 + debug log 用。
 *   当前主要给 §DeepSeek-validate 交叉校验用。
 */
export function extractPromptMissTokens(rawUsage: Record<string, unknown>): number {
  return pickNumber(rawUsage, [
    (u) => u['prompt_cache_miss_tokens'], // DeepSeek 平铺
  ]);
}

/**
 * §DeepSeek-validate：DeepSeek 自带不变量 `prompt_tokens == hit + miss`。
 *   如果 mismatch，说明上游网关层加了字段但口径不一致 —— 应该警告。
 *   返回 null = 数据里没有 hit/miss（不是 DeepSeek 风格，跳过校验）。
 */
export function validateDeepSeekCacheInvariant(rawUsage: Record<string, unknown>): {
  hit: number;
  miss: number;
  total: number;
  consistent: boolean;
} | null {
  const hit = pickNumber(rawUsage, [(u) => u['prompt_cache_hit_tokens']]);
  const miss = extractPromptMissTokens(rawUsage);
  const total = pickNumber(rawUsage, PROMPT_TOKENS_PATHS);
  // 至少有一个 hit / miss 才算 DeepSeek 风格
  const hasHit = rawUsage['prompt_cache_hit_tokens'] !== undefined;
  const hasMiss = rawUsage['prompt_cache_miss_tokens'] !== undefined;
  if (!hasHit && !hasMiss) return null;
  return {
    hit,
    miss,
    total,
    consistent: hit + miss === total,
  };
}
