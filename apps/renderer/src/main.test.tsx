import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from './main.tsx';

describe('App composition', () => {
  it('renders all key panels', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
        busy={false}
        yolo={{ visible: false, workspace: null, remainingMs: null }}
        dashboard={{
          contextUsageRatio: 0.5,
          cachedRatio: 0.5,
          promptCost: 0,
          completionCost: 0,
          cachedCost: 0,
          totalCost: 0,
        }}
        messages={[{ id: 'm1', role: 'user', text: 'hi', timestamp: '2026-09-23T10:00:00.000Z' }]}
        tools={[]}
        pendingPermission={null}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
      />,
    );
    expect(html).toContain('shanhai-app');
    expect(html).toContain('messages');
    expect(html).toContain('dashboard');
    expect(html).toContain('session-list');
  });

  it('shows YOLO banner when visible', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: true, workspace: '/w', remainingMs: Date.UTC(2026, 8, 23, 11, 0, 0) }}
        dashboard={{
          contextUsageRatio: 0,
          cachedRatio: 0,
          promptCost: 0,
          completionCost: 0,
          cachedCost: 0,
          totalCost: 0,
        }}
        messages={[]}
        tools={[]}
        pendingPermission={null}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
      />,
    );
    expect(html).toContain('yolo-banner');
    expect(html).toContain('/w');
  });
});
