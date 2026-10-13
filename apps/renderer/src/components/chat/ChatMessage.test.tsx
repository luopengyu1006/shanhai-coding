import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMessage } from './ChatMessage.tsx';

describe('components/chat/ChatMessage', () => {
  it('renders role + text + data-streaming', () => {
    const html = renderToStaticMarkup(
      <ChatMessage id="m1" senderRole="user" text="hi" timestamp="2026-10-13T10:00:00.000Z" />,
    );
    expect(html).toContain('user');
    expect(html).toContain('hi');
    expect(html).toContain('data-streaming="false"');
  });

  it('streaming=true 时标记 data-streaming="true"', () => {
    const html = renderToStaticMarkup(
      <ChatMessage
        id="m1"
        senderRole="assistant"
        text="..."
        streaming
        timestamp="2026-10-13T10:00:00.000Z"
      />,
    );
    expect(html).toContain('data-streaming="true"');
  });

  it('className 跟随 role 切换', () => {
    const html = renderToStaticMarkup(
      <ChatMessage id="m1" senderRole="tool" text="result" timestamp="2026-10-13T10:00:00.000Z" />,
    );
    expect(html).toContain('message-tool');
  });
});
