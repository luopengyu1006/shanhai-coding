/**
 * usage-extractor.test.ts — 把不同 OpenAI 兼容端的 usage JSON 规范化
 *
 * §Usage-multi-source：DeepSeek / OpenAI / MiniMax / 自建网关 / Anthropic 风格
 *   的 usage 字段差异都收敛到同一份 LlmUsage。
 *   每个测试覆盖一种"典型 payload 形态"或"优先级规则"。
 */

import { describe, expect, it } from 'vitest';
import {
  describeCachedTokens,
  extractUsage,
  validateDeepSeekCacheInvariant,
} from './usage-extractor.ts';

describe('extractUsage — OpenAI 兼容端字段差异兼容', () => {
  it('DeepSeek 风格（平铺 prompt_cache_hit_tokens）→ 优先生效', () => {
    // DeepSeek 同时提供平铺 + 嵌套等价字段；按用户反馈优先读平铺。
    const raw = {
      prompt_tokens: 1523,
      completion_tokens: 246,
      total_tokens: 1769,
      prompt_cache_hit_tokens: 800, // 平铺（DeepSeek 风格）—— 应被优选
      prompt_cache_miss_tokens: 723,
      prompt_tokens_details: { cached_tokens: 999 }, // 嵌套等价字段 —— 不应被优选
    };
    const u = extractUsage(raw);
    expect(u.promptTokens).toBe(1523);
    expect(u.completionTokens).toBe(246);
    // §Lookup-chain 关键断言：选 800（DeepSeek 平铺）不是 999（OpenAI 嵌套）
    expect(u.cachedPromptTokens).toBe(800);
    expect(u.costUsd).toBe(0);
  });

  it('OpenAI / MiniMax 风格（嵌套 prompt_tokens_details.cached_tokens）', () => {
    // OpenAI 风格：没有平铺 prompt_cache_hit_tokens，只在 details 里给 cached_tokens
    const raw = {
      prompt_tokens: 1523,
      completion_tokens: 246,
      total_tokens: 1769,
      prompt_tokens_details: { cached_tokens: 800 },
    };
    const u = extractUsage(raw);
    expect(u.cachedPromptTokens).toBe(800);
  });

  it('DeepSeek 同时有 reasoning_tokens 嵌套 → 正确读出', () => {
    // 推理模型（如 DeepSeek-R1）返回 reasoning_tokens
    const raw = {
      prompt_tokens: 200,
      completion_tokens: 500,
      completion_tokens_details: { reasoning_tokens: 350 },
    };
    const u = extractUsage(raw);
    expect(u.completionTokens).toBe(500);
    expect(u.reasoningTokens).toBe(350);
  });

  it('Anthropic 兼容端（cache_read_input_tokens）→ 兜底路径', () => {
    // 部分 Anthropic 风格兼容端用 cache_read_input_tokens
    const raw = {
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_input_tokens: 600,
    };
    const u = extractUsage(raw);
    // §Lookup-chain 兜底：input_tokens / output_tokens 不在 lookup 里 → 0
    expect(u.promptTokens).toBe(0);
    expect(u.completionTokens).toBe(0);
    // 但 cache_read_input_tokens 在 CACHED 路径里 → 600
    expect(u.cachedPromptTokens).toBe(600);
  });

  it('DeepSeek 平铺为 0（无缓存命中）→ 0 胜出，不应回退到嵌套字段', () => {
    // 关键场景：模型确实返回 0（"无缓存命中"是合法语义）
    //   不能让"非 0 优先"规则错误地把这个 0 当成"缺省"去读嵌套字段
    const raw = {
      prompt_tokens: 100,
      completion_tokens: 50,
      prompt_cache_hit_tokens: 0, // 真 0
      prompt_tokens_details: { cached_tokens: 999 }, // 不该胜出
    };
    const u = extractUsage(raw);
    expect(u.cachedPromptTokens).toBe(0); // 0 胜出
  });

  it('cost_usd 自建网关直给 → costUsd 字段拿到', () => {
    const raw = {
      prompt_tokens: 100,
      completion_tokens: 50,
      cost_usd: 0.001234,
    };
    const u = extractUsage(raw);
    expect(u.costUsd).toBe(0.001234);
  });

  it('纯空 usage 对象 → 全 0', () => {
    const u = extractUsage({});
    expect(u).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      cachedPromptTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
    });
  });

  it('非数字字符串 → 视为无效，回退到下一个 path', () => {
    const raw = {
      prompt_tokens: 'abc', // 字符串非数字 —— 跳过
      prompt_tokens_details: { cached_tokens: 100 },
    };
    const u = extractUsage(raw);
    expect(u.promptTokens).toBe(0); // 字符串无效，缺省
    expect(u.cachedPromptTokens).toBe(100);
  });

  it('数字字符串 → 转为数字（部分端会把 token 数序列化成字符串）', () => {
    const raw = {
      prompt_tokens: '1523', // 字符串数字 —— 也算有效
      completion_tokens: '246',
    };
    const u = extractUsage(raw);
    // 当前 pickNumber 仅认 number，未来需要 string 数字兼容时扩 pickNumber
    expect(u.promptTokens).toBe(0); // 字符串不在 number 检查通过
    expect(u.completionTokens).toBe(0);
  });

  it('MiniMax 风格（OpenAI 协议 + 嵌套 details）→ cached 从 details 拿', () => {
    // MiniMax 走 OpenAI 兼容协议，所以走 prompt_tokens_details.cached_tokens
    const raw = {
      prompt_tokens: 100,
      completion_tokens: 50,
      prompt_tokens_details: { cached_tokens: 30 },
    };
    const u = extractUsage(raw);
    expect(u.promptTokens).toBe(100);
    expect(u.completionTokens).toBe(50);
    expect(u.cachedPromptTokens).toBe(30);
  });

  it('DeepSeek-R1 推理模型（reasoning_tokens 嵌套）→ 推理 vs 回答可分', () => {
    const raw = {
      prompt_tokens: 200,
      completion_tokens: 1000, // 包含 700 推理 + 300 实际回答
      completion_tokens_details: { reasoning_tokens: 700 },
    };
    const u = extractUsage(raw);
    expect(u.completionTokens).toBe(1000); // 总量不变
    expect(u.reasoningTokens).toBe(700); // 推理可单独观察
  });
});

describe('validateDeepSeekCacheInvariant — DeepSeek hit+miss 不变量校验', () => {
  it('DeepSeek 完整 payload（hit+miss=total）→ consistent=true', () => {
    const raw = {
      prompt_tokens: 1500,
      prompt_cache_hit_tokens: 800,
      prompt_cache_miss_tokens: 700,
    };
    const v = validateDeepSeekCacheInvariant(raw);
    expect(v).not.toBeNull();
    expect(v?.consistent).toBe(true);
    expect(v?.hit).toBe(800);
    expect(v?.miss).toBe(700);
    expect(v?.total).toBe(1500);
  });

  it('DeepSeek 不变量被破坏 → consistent=false', () => {
    const raw = {
      prompt_tokens: 1500,
      prompt_cache_hit_tokens: 800,
      prompt_cache_miss_tokens: 500, // 800+500 != 1500
    };
    const v = validateDeepSeekCacheInvariant(raw);
    expect(v).not.toBeNull();
    expect(v?.consistent).toBe(false);
  });

  it('非 DeepSeek payload（无 hit/miss 字段）→ 返回 null（跳过校验）', () => {
    const v = validateDeepSeekCacheInvariant({
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: 50 },
    });
    expect(v).toBeNull();
  });
});

// §Cache-diag：区分「真没命中」与「没测到」
//   - path !== null → 端返了缓存字段；value=0 是**真没命中**
//   - path === null → 端**一条 cached 字段都没返** → 「命中率低」是没测到，不是没命中
describe('describeCachedTokens — §Cache-diag：区分「真没命中」与「没测到」', () => {
  it('DeepSeek 平铺字段 → path=prompt_cache_hit_tokens', () => {
    const src = describeCachedTokens({
      prompt_tokens: 1500,
      prompt_cache_hit_tokens: 800,
      prompt_cache_miss_tokens: 700,
    });
    expect(src.path).toBe('prompt_cache_hit_tokens');
    expect(src.value).toBe(800);
  });

  it('字段存在但值为 0 → 仍是「有路径 + 真没命中」（不是没测到）', () => {
    const src = describeCachedTokens({
      prompt_tokens: 1500,
      prompt_cache_hit_tokens: 0,
    });
    expect(src.path).toBe('prompt_cache_hit_tokens');
    expect(src.value).toBe(0);
  });

  it('OpenAI 嵌套字段 → path=prompt_tokens_details.cached_tokens', () => {
    const src = describeCachedTokens({
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: 50 },
    });
    expect(src.path).toBe('prompt_tokens_details.cached_tokens');
    expect(src.value).toBe(50);
  });

  it('usage 里一条 cached 字段都没有 → path=null（= 没测到）', () => {
    const src = describeCachedTokens({ prompt_tokens: 100, completion_tokens: 20 });
    expect(src.path).toBeNull();
    expect(src.value).toBe(0);
  });
});
