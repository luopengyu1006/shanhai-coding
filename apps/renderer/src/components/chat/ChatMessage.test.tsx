import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  RunBubble,
  UserMessageBubble,
} from './ChatMessage.tsx';

describe('components/chat/UserMessageBubble', () => {
  it('renders role + text + data-streaming', () => {
    const html = renderToStaticMarkup(
      <UserMessageBubble id="m1" senderRole="user" text="hi" timestamp="2026-10-13T10:00:00.000Z" />,
    );
    expect(html).toContain('user');
    expect(html).toContain('hi');
    expect(html).toContain('data-streaming="false"');
  });
});

describe('components/chat/RunBubble', () => {
  it('渲染主文本 + role avatar + 状态徽章', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="final answer"
        reasoning=""
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('final answer');
    expect(html).toContain('message-run-status');
    expect(html).toContain('data-run-status="completed"');
    // 思考过程折叠块 在 reasoning 为空时不渲染
    expect(html).not.toContain('zh-run-reasoning');
    // 运行过程折叠块 在 toolCalls 为空时不渲染
    expect(html).not.toContain('zh-run-tools');
    // v1.84：主文本会被 Markdown 组件包裹
    expect(html).toContain('zh-md');
  });

  it('reasoning / toolCalls 都存在时同时渲染两个折叠块', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text="answer"
        reasoning="thinking aloud"
        toolCalls={[
          {
            toolCallId: 'tc1',
            name: 'read_file',
            argsSummary: '{}',
            status: 'succeeded',
            isError: false,
            startedAt: '2026-10-13T10:00:00.000Z',
          },
        ]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-run-reasoning');
    expect(html).toContain('zh-run-tools');
    expect(html).toContain('read_file');
  });

  it('v1.84：text 内联 <think>…</think> 自动剥离到思考折叠块', () => {
    const raw = '<think>\n内部推理\n</think>\n# 标题\n正文段落';
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text={raw}
        reasoning=""
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    // 全文仍可能包含 think 字面（折叠块里），但主气泡（.text 元素）里不应出现
    const mainBubble = /class="text"[^>]*>([\s\S]*?)<span class="message-seal-end"|class="text"[^>]*>([\s\S]*?)<\/div><span class="message-seal-end"/.exec(
      html,
    );
    const mainBody = mainBubble?.[1] ?? mainBubble?.[2] ?? '';
    expect(mainBody).not.toContain('<think>');
    expect(mainBody).not.toContain('内部推理');
    // 思考过程折叠块出现并包含剥离出来的内容
    expect(html).toContain('zh-run-reasoning');
    expect(html).toContain('内部推理');
    // 正文按 Markdown 渲染
    expect(html).toContain('<h1');
    expect(html).toContain('标题');
    expect(html).toContain('正文段落');
  });

  it('v1.84：provider reasoning 与内联 think 块合并展示', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text={'<think>inline</think>\n# body'}
        reasoning="from-provider"
        toolCalls={[]}
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    // 折叠块中应同时出现两份 reasoning
    const reasonBody = /<pre class="zh-run-reasoning-body">([\s\S]*?)<\/pre>/.exec(html);
    expect(reasonBody?.[1]).toContain('from-provider');
    expect(reasonBody?.[1]).toContain('inline');
  });

  it('v1.84：text 中有 Markdown 链接 / 粗体也能正确渲染', () => {
    const html = renderToStaticMarkup(
      <RunBubble
        runId="r1"
        status="completed"
        streaming={false}
        text={'**粗体** 与 [示例](https://example.com)'}
        toolCalls={[]}
        reasoning=""
        startedAt="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('zh-md-strong');
    expect(html).toContain('href="https://example.com"');
  });
});
