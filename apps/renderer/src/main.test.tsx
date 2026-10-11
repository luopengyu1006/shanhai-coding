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

  it('§47 uncommitted snapshot detected → App 渲染恢复提示 banner + 把 keep/rollback 按钮传入', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: false, workspace: null, remainingMs: null }}
        uncommittedSnapshot={{
          hasUncommitted: true,
          checkpointId: 'ckp_2026-09-23T20-00-00-000Z_abcdef01',
          reason: 'started_at=2026-09-23T20:00:00.000Z',
        }}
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
        onKeepUncommitted={() => undefined}
        onRollbackUncommitted={() => undefined}
      />,
    );
    expect(html).toContain('uncommitted-snapshot-banner');
    expect(html).toContain('保留当前（信任未完成的写）');
    expect(html).toContain('回滚到 checkpoint（撤销半成品）');
    // banner 内 keep/rollback 按钮 enabled（未带 disabled 属性）
    const keepMatch = html.match(/<button[^>]*data-testid="uncommitted-snapshot-keep"[^>]*>/);
    const rollbackMatch = html.match(
      /<button[^>]*data-testid="uncommitted-snapshot-rollback"[^>]*>/,
    );
    expect(keepMatch).not.toBeNull();
    expect(rollbackMatch).not.toBeNull();
    expect(keepMatch?.[0]).not.toContain('disabled');
    expect(rollbackMatch?.[0]).not.toContain('disabled');
  });

  it('§47 probe=null → banner 不渲染（App 不影响其他面板）', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: false, workspace: null, remainingMs: null }}
        uncommittedSnapshot={null}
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
    expect(html).not.toContain('uncommitted-snapshot-banner');
    // 其他面板正常
    expect(html).toContain('session-list');
    expect(html).toContain('dashboard');
  });
});
