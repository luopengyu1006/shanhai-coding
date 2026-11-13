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

  // §transcript-sequence-guard：历史裁剪切错位置会产出「以 tool 开头」的片段。
  //   合法的 OpenAI 序列不允许首条是 role:'tool'（没有可归属的 assistant(tool_calls)）。
  it('丢弃头部的孤儿 tool（合法序列不能以 tool 开头）', () => {
    const input: LlmMessage[] = [
      toolResult('orphan1'),
      toolResult('orphan2'),
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
    ];
    expect(sanitizeTranscriptMessages(input)).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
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

  it('超 token 上限时折叠旧轮次：所有 user 保留、最近轮次逐字保留', () => {
    const messages = buildTurns(20); // 40 条
    const trimmed = trimTranscriptForPersistence(messages, { maxTokens: 1, keepRecentTurns: 4 });
    // 首条是确定性锚点（system），之后才是内容
    expect(trimmed[0]?.role).toBe('system');
    expect(String(trimmed[0]?.content)).toContain('[上下文锚点]');
    // 20 条 user 一条都不能少
    expect(trimmed.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(
      Array.from({ length: 20 }, (_, i) => `u${i}`),
    );
    // 最近 4 轮逐字保留（u16..a19）
    expect(trimmed.slice(-8).map((m) => m.content)).toEqual([
      'u16',
      'a16',
      'u17',
      'a17',
      'u18',
      'a18',
      'u19',
      'a19',
    ]);
  });

  it('裁剪后仍保持合法的 tool 配对', () => {
    const messages: LlmMessage[] = [];
    for (let i = 0; i < 10; i += 1) {
      messages.push({ role: 'user', content: `u${i}` });
      messages.push({ role: 'assistant', toolCalls: [toolCall(`c${i}`)] });
      messages.push(toolResult(`c${i}`));
      messages.push({ role: 'assistant', content: `a${i}` });
    }
    const trimmed = trimTranscriptForPersistence(messages, { maxTokens: 1, keepRecentTurns: 2 });
    const declared = new Set<string>();
    for (const m of trimmed) {
      if (m.role === 'assistant' && m.toolCalls)
        for (const c of m.toolCalls) declared.add(String(c.id));
    }
    expect(trimmed.filter((m) => m.role === 'tool' && !declared.has(String(m.toolCallId)))).toEqual(
      [],
    );
    expect(trimmed.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(
      Array.from({ length: 10 }, (_, i) => `u${i}`),
    );
  });

  it('锚点包含文件账本与搜索记录（避免重探索）', () => {
    const messages: LlmMessage[] = [];
    for (let i = 0; i < 10; i += 1) {
      messages.push({ role: 'user', content: `u${i}` });
      messages.push({ role: 'assistant', toolCalls: [toolCall(`c${i}`)] });
      messages.push(toolResult(`c${i}`, '[artifact a1] 内容已外置'));
      messages.push({ role: 'assistant', content: `a${i}` });
    }
    messages.splice(1, 0, {
      role: 'assistant',
      toolCalls: [{ id: 'g1' as never, name: 'grep', args: { pattern: 'order_assess_id' } }],
    });
    messages.splice(2, 0, {
      role: 'tool',
      toolCallId: 'g1' as never,
      name: 'grep',
      content: 'hit 12 files',
    });

    const trimmed = trimTranscriptForPersistence(messages, { maxTokens: 1, keepRecentTurns: 2 });
    const anchorText = String(trimmed[0]?.content ?? '');
    expect(anchorText).toContain('[上下文锚点]');
    expect(anchorText).toContain('[文件账本]');
    expect(anchorText).toContain('搜索 grep');
  });

  // §transcript-sequence-guard 复现用例：
  //   单条 user 触发的长 agentic run（1 条 user + 数百条 tool/assistant，唯一的
  //   user 在 index 0）。旧实现按条数从尾部切 150 条，切点落在工具循环中间，
  //   且「向后找 user」返回 -1 后不动 → 切出以 tool 开头、完全不含 user 的片段。
  it('单条 user 的超长 agentic 历史裁剪后仍以 user 开头且保留 user', () => {
    const messages: LlmMessage[] = [{ role: 'user', content: '帮我把表建好' }];
    for (let i = 0; i < 160; i += 1) {
      messages.push({ role: 'assistant', toolCalls: [toolCall(`c${i}`)] });
      messages.push(toolResult(`c${i}`));
    }
    messages.push({ role: 'assistant', content: '完成' });

    const trimmed = trimTranscriptForPersistence(messages, { maxMessages: 200 });
    expect(trimmed.length).toBeGreaterThan(0);
    expect(trimmed[0]?.role).toBe('user');
    expect(trimmed.some((m) => m.role === 'user')).toBe(true);
  });

  //   完全没有 user 的片段（理论上不该出现）也不能被裁成以 tool 开头 ——
  //   头部孤儿 tool 会被 sanitize 丢掉。
  it('不含 user 的片段不会被裁成以 tool 开头', () => {
    const messages: LlmMessage[] = [toolResult('orphan')];
    for (let i = 0; i < 160; i += 1) {
      messages.push({ role: 'assistant', toolCalls: [toolCall(`d${i}`)] });
      messages.push(toolResult(`d${i}`));
    }

    const trimmed = trimTranscriptForPersistence(messages, { maxMessages: 200 });
    expect(trimmed[0]?.role).not.toBe('tool');
  });
});
