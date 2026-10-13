import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionList } from './SessionList.tsx';

describe('components/session/SessionList', () => {
  const sessions = [
    { id: 'a', title: 'A', updatedAt: '2026-10-13T10:00:00.000Z' },
    { id: 'b', title: 'B', updatedAt: '2026-10-13T11:00:00.000Z' },
  ];

  it('渲染所有会话条目', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('A');
    expect(html).toContain('B');
    expect(html).toContain('+ 新建会话');
  });

  it('data-active 跟随 activeSessionId 切换', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={sessions}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('data-active="true" data-session-id="a"');
    expect(html).toContain('data-active="false" data-session-id="b"');
  });
});
