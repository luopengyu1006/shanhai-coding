// SessionList 会话级项目徽标：徽标前后带锁 / 不带锁区分「已归属」
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionList } from './SessionList.tsx';

describe('SessionList 项目徽标', () => {
  it('绑定项目后显示项目名 + 锁图标 + data-bound=true', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[
          {
            id: 's-1',
            title: 'A',
            updatedAt: '2026-10-20T10:00:00.000Z',
            workspaceRoot: 'd:/work/alpha',
          },
        ]}
        activeSessionId="s-1"
        onSelect={(): void => undefined}
        onCreate={(): void => undefined}
      />,
    );
    expect(html).toContain('session-item-project');
    expect(html).toContain('data-bound="true"');
    expect(html).toContain('session-item-project-lock');
    expect(html).toContain('已归属');
    expect(html).toContain('alpha');
  });

  it('未绑定项目时不渲染项目徽标', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[{ id: 's-1', title: 'A', updatedAt: '2026-10-20T10:00:00.000Z' }]}
        activeSessionId="s-1"
        onSelect={(): void => undefined}
        onCreate={(): void => undefined}
      />,
    );
    expect(html).not.toContain('session-item-project');
    expect(html).not.toContain('session-item-project-lock');
  });
});
