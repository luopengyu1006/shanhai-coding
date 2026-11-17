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

  // ─── ADR-0091：tool 角色带图 → [tool(纯文本), user(image_url)] 展开 ──

  it('tool + parts(含图) 展开为 tool + user 两条（tool 保持纯文本）', () => {
    const body = buildOpenAiChatBody(
      req([
        { role: 'user', content: 'go' },
        {
          role: 'tool',
          content: '[screenshot /tmp/s.jpeg] 1280x800',
          toolCallId: 'tu1' as never,
          name: 'browser_screenshot' as never,
          parts: [
            { type: 'text', text: '[screenshot /tmp/s.jpeg] 1280x800' },
            { type: 'image', mimeType: 'image/jpeg', data: 'QUJD' },
          ],
        },
      ]),
      'gpt-4o-mini',
    );
    // user, tool, user(synthetic) = 3
    expect(body.messages).toHaveLength(3);
    const toolMsg = body.messages[1] as {
      role: string;
      content: unknown;
      tool_call_id?: string;
      name?: string;
    };
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.content).toBe('[screenshot /tmp/s.jpeg] 1280x800');
    expect(toolMsg.tool_call_id).toBe('tu1');
    expect(toolMsg.name).toBe('browser_screenshot');

    const userMsg = body.messages[2] as {
      role: string;
      content: Array<Record<string, unknown>>;
    };
    expect(userMsg.role).toBe('user');
    expect(userMsg.content[0]).toEqual({
      type: 'text',
      text: '[screenshots from the tool result above]',
    });
    expect(userMsg.content[1]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,QUJD' },
    });
  });

  it('tool + 纯文本 parts → 折回标准 tool 映射（单条，不展开）', () => {
    const body = buildOpenAiChatBody(
      req([
        {
          role: 'tool',
          content: '',
          toolCallId: 'tu2' as never,
          name: 't' as never,
          parts: [{ type: 'text', text: 'plain result' }],
        },
      ]),
      'gpt-4o-mini',
    );
    expect(body.messages).toHaveLength(1);
    const toolMsg = body.messages[0] as { role: string; content: unknown; tool_call_id?: string };
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.content).toBe('plain result');
    expect(toolMsg.tool_call_id).toBe('tu2');
  });

  it('tool 无 parts 时保持旧映射不变（不展开、不报错）', () => {
    const body = buildOpenAiChatBody(
      req([{ role: 'tool', content: 'ok', toolCallId: 'tu3' as never, name: 't' as never }]),
      'gpt-4o-mini',
    );
    expect(body.messages).toHaveLength(1);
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
