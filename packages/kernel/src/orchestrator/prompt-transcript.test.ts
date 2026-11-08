import type { LlmMessage, ToolCallId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  appendHistoryUserMessage,
  sanitizeTranscriptMessages,
  trimTranscriptForPersistence,
} from './prompt-transcript.ts';

function toolCall(id: string) {
  return { id: id as ToolCallId, name: 'read_file', args: { path: 'a.ts' } };
}

function toolResult(id: string, content = 'ok'): LlmMessage {
  return {
    role: 'tool',
    toolCallId: id as ToolCallId,
    name: 'read_file',
    content,
  };
}

describe('sanitizeTranscriptMessages', () => {
  it('保留合法的 assistant(tool_calls) + tool 结果', () => {
    const input: LlmMessage[] = [
      { role: 'user', content: 'fix a.ts' },
      { role: 'assistant', toolCalls: [toolCall('c1')] },
      toolResult('c1'),
      { role: 'assistant', content: 'done' },
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual(input);
  });

  it('删掉尾部悬空 assistant(tool_calls)', () => {
    const input: LlmMessage[] = [
      { role: 'user', content: 'fix a.ts' },
      { role: 'assistant', toolCalls: [toolCall('c1')] },
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual([{ role: 'user', content: 'fix a.ts' }]);
  });

  it('删掉找不到对应 assistant 的孤儿 tool', () => {
    const input: LlmMessage[] = [{ role: 'user', content: 'hi' }, toolResult('orphan')];
    expect(sanitizeTranscriptMessages(input)).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('删掉 tool 结果不完整的整段 assistant(tool_calls)', () => {
    const input: LlmMessage[] = [
      { role: 'user', content: 'fix' },
      { role: 'assistant', toolCalls: [toolCall('c1'), toolCall('c2')] },
      toolResult('c1'),
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual([{ role: 'user', content: 'fix' }]);
  });

  it('剥掉 assistant 内联思维链，只保留正文（§think-strip）', () => {
    const input: LlmMessage[] = [
      { role: 'user', content: '分析' },
      { role: 'assistant', content: '<think>secret reasoning</think>最终结论' },
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual([
      { role: 'user', content: '分析' },
      { role: 'assistant', content: '最终结论' },
    ]);
  });

  it('只有思维链的 assistant 消息被丢弃', () => {
    const input: LlmMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '<think>只有推理</think>' },
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('有 toolCalls 的 assistant 保留空正文，不破坏 tool 配对', () => {
    const input: LlmMessage[] = [
      { role: 'user', content: 'fix' },
      { role: 'assistant', content: '<think>先读文件</think>', toolCalls: [toolCall('c1')] },
      toolResult('c1'),
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual([
      { role: 'user', content: 'fix' },
      { role: 'assistant', content: '', toolCalls: [toolCall('c1')] },
      toolResult('c1'),
    ]);
  });

  it('多模态 text part 里的思维链也会被剥离', () => {
    const input: LlmMessage[] = [
      { role: 'user', content: '看图' },
      { role: 'assistant', parts: [{ type: 'text', text: '<think>推理</think>回答' }] },
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual([
      { role: 'user', content: '看图' },
      { role: 'assistant', parts: [{ type: 'text', text: '回答' }] },
    ]);
  });
});

describe('appendHistoryUserMessage', () => {
  it('把新的 user 消息接到 transcript 尾部', () => {
    const transcript: LlmMessage[] = [{ role: 'assistant', content: 'done' }];
    expect(
      appendHistoryUserMessage(transcript, [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'next' },
      ]),
    ).toEqual([
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'next' },
    ]);
  });

  it('transcript 末尾已是同一条 user 时不重复追加（崩溃恢复场景）', () => {
    const transcript: LlmMessage[] = [{ role: 'user', content: 'next' }];
    expect(appendHistoryUserMessage(transcript, [{ role: 'user', content: 'next' }])).toEqual(
      transcript,
    );
  });

  it('history 里没有 user 时原样返回', () => {
    const transcript: LlmMessage[] = [{ role: 'assistant', content: 'done' }];
    expect(appendHistoryUserMessage(transcript, [{ role: 'assistant', content: 'done' }])).toEqual(
      transcript,
    );
  });

  it('abort 后积压多条 user 时按顺序全部补上', () => {
    const transcript: LlmMessage[] = [
      { role: 'user', content: 'u0' },
      { role: 'assistant', content: 'a0' },
    ];
    expect(
      appendHistoryUserMessage(transcript, [
        { role: 'user', content: 'u0' },
        { role: 'assistant', content: 'a0' },
        { role: 'user', content: 'u1' },
        { role: 'user', content: 'u2' },
      ]),
    ).toEqual([
      { role: 'user', content: 'u0' },
      { role: 'assistant', content: 'a0' },
      { role: 'user', content: 'u1' },
      { role: 'user', content: 'u2' },
    ]);
  });
});

describe('trimTranscriptForPersistence', () => {
  const buildTurns = (n: number): LlmMessage[] => {
    const out: LlmMessage[] = [];
    for (let i = 0; i < n; i++) {
      out.push({ role: 'user', content: `u${i}` });
      out.push({ role: 'assistant', content: `a${i}` });
    }
    return out;
  };

  it('未超限时原样返回', () => {
    const messages = buildTurns(3);
    expect(trimTranscriptForPersistence(messages, { maxMessages: 20 })).toHaveLength(6);
  });

  it('超条数上限时裁到 75% 以下，且从 user 边界开始', () => {
    const messages = buildTurns(20); // 40 条
    const trimmed = trimTranscriptForPersistence(messages, { maxMessages: 20 });
    expect(trimmed.length).toBeLessThanOrEqual(20);
    expect(trimmed[0]?.role).toBe('user');
    expect(trimmed[trimmed.length - 1]).toEqual({ role: 'assistant', content: 'a19' });
  });

  it('裁剪后仍保持合法的 tool 配对', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: 'u0' },
      { role: 'assistant', toolCalls: [toolCall('c1')] },
      toolResult('c1'),
      { role: 'assistant', content: 'a0' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
    ];
    const trimmed = trimTranscriptForPersistence(messages, { maxMessages: 4 });
    expect(trimmed[0]?.role).toBe('user');
    expect(trimmed).toEqual([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
    ]);
  });
});
