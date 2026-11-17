import type { LlmMessage, LlmToolSchema } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  computeCostUsd,
  createTokenEstimator,
  estimateCharsToTokens,
  estimateMessagesTokens,
  estimateToolsTokens,
  recordDrift,
} from './estimator.ts';

describe('token estimator', () => {
  it('CJK text uses 1.6 chars per token heuristic', () => {
    const text = '你好世界你好世界'; // 8 CJK chars
    const est = estimateCharsToTokens(text);
    expect(est).toBe(Math.ceil(8 / 1.6));
  });

  it('English text uses 3.6 chars per token heuristic', () => {
    const text = 'hello world'; // 11 chars
    const est = estimateCharsToTokens(text);
    expect(est).toBe(Math.ceil(11 / 3.6));
  });

  it('mixed text combines both', () => {
    const text = 'Hi 你好';
    const cjk = 2;
    const other = 3;
    const est = estimateCharsToTokens(text);
    expect(est).toBe(Math.ceil(cjk / 1.6) + Math.ceil(other / 3.6));
  });

  it('estimator is conservative (>= naive divisor for typical inputs)', () => {
    const text = 'the quick brown fox jumps over the lazy dog';
    const naive = Math.ceil(text.length / 4);
    const ours = estimateCharsToTokens(text);
    expect(ours).toBeGreaterThanOrEqual(naive * 0.95);
  });

  it('estimateMessagesTokens counts role overhead per message', () => {
    const msgs: LlmMessage[] = [
      { role: 'system', content: 'you are helpful' },
      { role: 'user', content: 'hi' },
    ];
    const t = estimateMessagesTokens(msgs);
    expect(t).toBeGreaterThan(0);
  });

  // ADR-0091：图片按 IMAGE_TOKEN_ESTIMATE 计数（此前计 0 → 预算低估）
  it('estimateMessageTokens: image part 按固定估算，base64 不当文本折算', () => {
    const textOnly = estimateMessagesTokens([
      { role: 'user', content: '', parts: [{ type: 'text', text: 'see this' }] },
    ]);
    const withImage = estimateMessagesTokens([
      {
        role: 'user',
        content: '',
        parts: [
          { type: 'text', text: 'see this' },
          { type: 'image', mimeType: 'image/jpeg', data: 'A'.repeat(400_000) },
        ],
      },
    ]);
    // 同文本 + 多一张图：差值恰好为固定估算（base64 字符数不参与）
    expect(withImage - textOnly).toBe(258);
  });

  it('estimateToolsTokens counts descriptions and schemas', () => {
    const tools: LlmToolSchema[] = [
      {
        name: 'read_file',
        description: 'read',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
      { name: 'write_file', description: 'write', parameters: { type: 'object' } },
    ];
    const t = estimateToolsTokens(tools);
    expect(t).toBeGreaterThan(0);
  });

  it('recordDrift updates correctionFactor only when drift > 15%', () => {
    const s = createTokenEstimator();
    recordDrift(s, 100, 200); // 100% drift
    expect(s.correctionFactor).not.toBe(1);
    recordDrift(s, 100, 105); // 5% drift, within tolerance
    const before = s.correctionFactor;
    recordDrift(s, 100, 105);
    expect(s.correctionFactor).toBe(before);
  });

  it('computeCostUsd separates cached from non-cached prompt', () => {
    const cost = computeCostUsd(1000, 200, 500, {
      promptUsdPer1k: 0.003,
      completionUsdPer1k: 0.006,
      cachedPromptUsdPer1k: 0.0003,
    });
    expect(cost.promptCost).toBeCloseTo((800 / 1000) * 0.003, 8);
    expect(cost.cachedCost).toBeCloseTo((200 / 1000) * 0.0003, 8);
    expect(cost.completionCost).toBeCloseTo((500 / 1000) * 0.006, 8);
    expect(cost.total).toBeCloseTo(cost.promptCost + cost.cachedCost + cost.completionCost, 8);
  });

  it('estimate within ±8% of a small synthetic sample for CJK', () => {
    // 模拟"中等 CJK 文本"100 字
    const text = '山'.repeat(100);
    const naiveDiv = text.length / 1.6;
    const est = estimateCharsToTokens(text);
    const drift = Math.abs(est - naiveDiv) / naiveDiv;
    expect(drift).toBeLessThan(0.05);
  });
});
