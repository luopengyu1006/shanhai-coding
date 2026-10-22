/**
 * §M4-18-a — 多模态图片序列化。
 *   契约层 LlmMessagePart{type:'image'} → OpenAI content 数组的 image_url；
 *   同时验证 token 估算不会把 base64 当文本折算。
 */
import { IMAGE_TOKEN_ESTIMATE, type LlmRequest } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { buildOpenAiChatBody, estimatePromptTokensFromRequest } from './sse.ts';

function req(messages: LlmRequest['messages']): LlmRequest {
  return {
    role: 'executor',
    messages,
    meta: { sessionId: 's', runId: 'r', purpose: 'execute', attempt: 1 },
  } as LlmRequest;
}

describe('buildOpenAiChatBody — image parts', () => {
  it('user parts → content 数组（text + image_url data URL），且不残留 parts 字段', () => {
    const body = buildOpenAiChatBody(
      req([
        {
          role: 'user',
          content: '看图',
          parts: [
            { type: 'text', text: '看图' },
            { type: 'image', mimeType: 'image/png', data: 'QUJD' },
          ],
        },
      ]),
      'gpt-4o-mini',
    );
    const msg = body.messages[0] as {
      role: string;
      content: Array<Record<string, unknown>>;
      parts?: unknown;
    };
    expect(msg.role).toBe('user');
    expect(msg.parts).toBeUndefined();
    expect(msg.content).toEqual([
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
    ]);
  });

  it('纯文本消息保持字符串 content（不改变旧行为）', () => {
    const body = buildOpenAiChatBody(req([{ role: 'user', content: 'hi' }]), 'gpt-4o-mini');
    const msg = body.messages[0] as { content: unknown };
    expect(msg.content).toBe('hi');
  });
});

describe('estimatePromptTokensFromRequest — image parts', () => {
  it('图片按固定 token 估算，不按 base64 字符数', () => {
    const est = estimatePromptTokensFromRequest(
      req([
        {
          role: 'user',
          content: '',
          parts: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(400_000) }],
        },
      ]),
    );
    expect(est).toBe(IMAGE_TOKEN_ESTIMATE);
  });
});
