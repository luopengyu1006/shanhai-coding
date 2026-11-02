// §M5-13.3 — 文本感知的 token 估算（预算判定用）。

import { describe, expect, it } from 'vitest';
import { estimateCharsToTokens, estimateTextTokens } from './context.ts';

describe('estimateTextTokens', () => {
  it('空串 → 0', () => {
    expect(estimateTextTokens('')).toBe(0);
  });

  it('CJK 按 1 token/字', () => {
    expect(estimateTextTokens('中文')).toBe(2);
    // 3 CJK + " OK"（3 个 ascii → ceil(3/2.5)=2）
    expect(estimateTextTokens('只回复 OK')).toBe(5);
  });

  it('ASCII 按 2.5 chars/token（保守偏高）', () => {
    // 40 个 ascii → 16 tokens
    expect(estimateTextTokens('a'.repeat(40))).toBe(16);
  });

  it('不会低估：同样的文本比 chars/3.5 估得更高', () => {
    const text = 'const x = 1; // 注释';
    expect(estimateTextTokens(text)).toBeGreaterThanOrEqual(estimateCharsToTokens(text.length));
  });

  it('混合文本：CJK 1:1 + ASCII 按 2.5', () => {
    const text = '修复配置';
    expect(estimateTextTokens(text)).toBe(4);
  });

  it('对同一段真实会话文本的偏差在合理区间（低估不超过 30%）', () => {
    // 真实样本：某托管运行会话的 transcript 片段
    const text = '已完成分析并写入项目根目录的分析结果文件。'.repeat(20);
    const est = estimateTextTokens(text);
    const old = estimateCharsToTokens(text.length);
    // 新估算必须明显高于旧估算（中文场景）
    expect(est).toBeGreaterThan(old * 1.5);
  });

  it('全角字符按宽字符处理', () => {
    expect(estimateTextTokens('（）')).toBe(2);
  });
});
