import { describe, expect, it } from 'vitest';
import { splitThinkTags } from './think-tags.ts';

describe('lib/splitThinkTags', () => {
  it('空字符串返回空字段', () => {
    expect(splitThinkTags('')).toEqual({ reasoning: '', content: '', open: false });
  });

  it('没有 think 标签时原样保留到 content', () => {
    const raw = '# 标题\n正文段落';
    expect(splitThinkTags(raw)).toEqual({ reasoning: '', content: raw, open: false });
  });

  it('单个闭合块：正文剥离到 content，块内容到 reasoning', () => {
    const raw = '<think>\n推理过程\n</think>\n# 标题\n正文';
    const { reasoning, content } = splitThinkTags(raw);
    expect(reasoning).toBe('推理过程');
    expect(content).toBe('# 标题\n正文');
  });

  it('多个 think 块按顺序拼到 reasoning', () => {
    const raw = '<think>A</think>\n中间\n<think>B</think>\n尾部';
    const { reasoning, content } = splitThinkTags(raw);
    expect(reasoning).toBe('A\n\nB');
    expect(content).toBe('中间\n尾部');
  });

  it('未闭合的 <think>… 归到 reasoning 并标记 open（流式中不刷正文）', () => {
    const raw = '<think>还没想好';
    const { reasoning, content, open } = splitThinkTags(raw);
    expect(reasoning).toBe('还没想好');
    expect(content).toBe('');
    expect(open).toBe(true);
  });

  it('未闭合块之前的正文保留，之后的内容归 reasoning', () => {
    const raw = '答案开头\n<think>继续推理';
    const { reasoning, content, open } = splitThinkTags(raw);
    expect(reasoning).toBe('继续推理');
    expect(content.trim()).toBe('答案开头');
    expect(open).toBe(true);
  });

  it('闭合块后接未闭合块：前者保留，后者标记 open', () => {
    const raw = '<think>A</think>\n正文\n<think>B';
    const { reasoning, content, open } = splitThinkTags(raw);
    expect(reasoning).toBe('A\n\nB');
    expect(content.trim()).toBe('正文');
    expect(open).toBe(true);
  });

  it('大小写不敏感（<think> / <think> 都识别）', () => {
    const raw = '<THINK>x</THINK>\nbody';
    const { reasoning, content } = splitThinkTags(raw);
    expect(reasoning).toBe('x');
    expect(content).toBe('body');
  });

  it('行首缩进不影响识别', () => {
    const raw = '\n <think>\nthinking\n</think>\nbody';
    const { reasoning, content } = splitThinkTags(raw);
    expect(reasoning).toBe('thinking');
    expect(content).toBe('body');
  });

  it('think 块在正文中间，前后都保留', () => {
    const raw = '前置\n<think>思考</think>\n后置';
    const { reasoning, content } = splitThinkTags(raw);
    expect(reasoning).toBe('思考');
    expect(content).toBe('前置\n后置');
  });

  it('裸 </think> 没有开标签时不剥离', () => {
    const raw = 'foo </think> bar';
    const { reasoning, content } = splitThinkTags(raw);
    expect(reasoning).toBe('');
    expect(content).toBe('foo </think> bar');
  });
});
