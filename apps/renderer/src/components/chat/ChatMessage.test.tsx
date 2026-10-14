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
});
