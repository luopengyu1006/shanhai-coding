import { describe, expect, it } from 'vitest';
import { splitThinking, stripInlineThinking } from './thinking.ts';

describe('splitThinking', () => {
  it('拆分 <thinking> 块并保留正文', () => {
    expect(splitThinking('<thinking>推理</thinking>回答')).toEqual({
      text: '回答',
      thinking: '推理',
    });
  });

  it('拆分 <think> 块（MiniMax 内联形态）', () => {
    expect(splitThinking('<think>先看 A，再看 B。</think>\n结论：A 更慢')).toEqual({
      text: '结论：A 更慢',
      thinking: '先看 A，再看 B。',
    });
  });

  it('支持 begin/end thinking 变体', () => {
    expect(stripInlineThinking('<｜begin▁of▁thinking｜>思考<｜end▁of▁thinking｜>正文')).toBe(
      '正文',
    );
    expect(stripInlineThinking('<|begin_of_thought|>思考<|end_of_thought|>正文')).toBe('正文');
  });

  it('未闭合的思考块从开标签起都算推理', () => {
    expect(splitThinking('<think>还在推理，没有正文')).toEqual({
      text: '',
      thinking: '还在推理，没有正文',
    });
  });

  it('没有思维链时 stripInlineThinking 原样返回（不 trim，保护 prefix cache）', () => {
    const text = '  normal answer  \n';
    expect(splitThinking(text)).toEqual({ text: 'normal answer', thinking: '' });
    expect(stripInlineThinking(text)).toBe(text);
  });

  it('多个思维链块按顺序合并', () => {
    expect(splitThinking('<think>a</think>正文<think>b</think>')).toEqual({
      text: '正文',
      thinking: 'a\nb',
    });
  });
});
