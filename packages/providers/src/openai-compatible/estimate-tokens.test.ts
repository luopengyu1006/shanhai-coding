/**
 * estimate-tokens.test.ts — CJK-aware token 估算
 *
 * §Usage-fallback：覆盖中文 / 英文 / 混合 / emoji 几种典型文本。
 *   估算精度不需要到字节 —— 数量级对就算合格。
 */

import { describe, expect, it } from 'vitest';
import {
  estimatePromptTokensFromRequest,
  estimateTokensFromText,
} from './sse.ts';

describe('estimateTokensFromText — CJK 感知 token 估算', () => {
  it('空文本 → 0', () => {
    expect(estimateTokensFromText('')).toBe(0);
  });

  it('纯英文 "hello world" 11 chars → ceil(11/4)=3 tokens', () => {
    expect(estimateTokensFromText('hello world')).toBe(3);
  });

  it('纯中文 "你好世界" 4 chars（CJK 1 token/char）→ 4 tokens', () => {
    // 旧实现：4/4=1（低估 4 倍）。新实现：4*1=4（准确）。
    expect(estimateTokensFromText('你好世界')).toBe(4);
  });

  it('混合 "你好 world" → CJK=2 + nonCJK=ceil(6/4)=2 → 4 tokens', () => {
    expect(estimateTokensFromText('你好 world')).toBe(4);
  });

  it('日文 "こんにちは" 5 chars（CJK）→ 5 tokens', () => {
    expect(estimateTokensFromText('こんにちは')).toBe(5);
  });

  it('韩文 "안녕하세요" 5 chars（CJK）→ 5 tokens', () => {
    expect(estimateTokensFromText('안녕하세요')).toBe(5);
  });

  it('代码片段 "const x = 1" → ceil(12/4)=3 tokens', () => {
    expect(estimateTokensFromText('const x = 1')).toBe(3);
  });

  it('emoji "🚀🌟" → 计入 nonCJK → ceil(2/4)=1 token', () => {
    // emoji 是 surrogate pair，按 2 字符计算；逻辑视作 nonCJK
    expect(estimateTokensFromText('🚀🌟')).toBe(1);
  });
});

describe('estimatePromptTokensFromRequest — 请求消息聚合', () => {
  it('多消息聚合：system + user + assistant → 累加', () => {
    const req = {
      messages: [
        { role: 'system', content: '你是一个助手' },
        { role: 'user', content: '你好世界' },
        { role: 'assistant', content: 'hi' },
      ],
    };
    const est = estimatePromptTokensFromRequest(
      req as unknown as Parameters<typeof estimatePromptTokensFromRequest>[0],
    );
    // system: 6 CJK = 6; user: 4 CJK = 4; assistant: 2 nonCJK → 1
    expect(est).toBe(6 + 4 + 1);
  });

  it('空消息列表 → 0', () => {
    const req = { messages: [] };
    expect(
      estimatePromptTokensFromRequest(
        req as unknown as Parameters<typeof estimatePromptTokensFromRequest>[0],
      ),
    ).toBe(0);
  });

  it('content 是非字符串（多模态 array） → 跳过不估', () => {
    const req = {
      messages: [
        { role: 'user', content: [{ type: 'image_url' }, { type: 'text', text: '看图' }] },
      ],
    };
    const est = estimatePromptTokensFromRequest(
      req as unknown as Parameters<typeof estimatePromptTokensFromRequest>[0],
    );
    // 当前实现跳过非字符串 content（多模态复杂，单独评估）
    expect(est).toBe(0);
  });
});
