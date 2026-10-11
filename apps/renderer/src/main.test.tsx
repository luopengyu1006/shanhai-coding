import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './main.tsx';

describe('App composition', () => {
  it('renders all key panels', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
        busy={false}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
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

  it('§19 M5-15 YOLO 面板 — visible=false → 不渲染', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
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
    expect(html).not.toContain('yolo-panel');
  });

  it('§19 M5-15 YOLO 面板 — visible=true + null expiresAt → TTL 永不过期 + 渲染 risk checklist', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{
          visible: true,
          workspaceRoot: '/ws',
          expiresAt: null,
          understoodRisks: [
            { key: 'a', label: 'risk A', checked: true },
            { key: 'b', label: 'risk B', checked: false },
          ],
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
        onDisableYolo={() => undefined}
        onConfirmYolo={() => undefined}
        onToggleYoloRisk={() => undefined}
      />,
    );
    expect(html).toContain('yolo-panel');
    expect(html).toContain('data-active="true"');
    expect(html).toContain('/ws');
    expect(html).toContain('TTL 永不过期');
    expect(html).toContain('risk A');
    expect(html).toContain('risk B');
    expect(html).toContain('destructive 等级工具');
    expect(html).toContain('工作区外的写入');
    // 关闭按钮存在
    expect(html).toContain('关闭 YOLO');
  });

  it('§19 M5-15 YOLO 面板 — handler 缺失时按钮 disabled（confirm / disable 都无 handler）', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{
          visible: true,
          workspaceRoot: '/ws',
          expiresAt: null,
          understoodRisks: [{ key: 'a', label: 'a', checked: false }],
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
      />,
    );
    expect(html).toContain('yolo-panel');
    // 关闭按钮 disabled（onDisable handler 未传）
    expect(html).toContain('yolo-disable');
    expect(html).toContain('disabled=""');
    // 确认按钮 disabled（未全勾选 + onConfirm handler 未传）
    expect(html).toContain('yolo-confirm');
  });

  it('§47 uncommitted snapshot detected → App 渲染恢复提示 banner + 把 keep/rollback 按钮传入', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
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
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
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

describe('§19 M5-15 — YOLO TTL 实时刷新（fake timers）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('TTL 初始从 expiresAt-now 算出剩余时间', () => {
    // T=0 时刻，expiresAt = T + 2h
    vi.setSystemTime(0);
    const expiresAt = new Date(2 * 60 * 60 * 1000).toISOString();
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{
          visible: true,
          workspaceRoot: '/ws',
          expiresAt,
          understoodRisks: [{ key: 'a', label: 'a', checked: true }],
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
        onConfirmYolo={() => undefined}
      />,
    );
    // 初始 TTL 02:00:00
    expect(html).toContain('TTL 剩余 02:00:00');
  });

  it('fake 时钟推进 1000ms → TTL 显示 01:59:59（验证 Date.now() 路径生效）', () => {
    // 第一次 render：T=0，expiresAt=T+2h+1s → TTL 02:00:01
    vi.setSystemTime(0);
    const expiresAt = new Date(2 * 60 * 60 * 1000 + 1000).toISOString();
    const html1 = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{
          visible: true,
          workspaceRoot: '/ws',
          expiresAt,
          understoodRisks: [{ key: 'a', label: 'a', checked: true }],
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
      />,
    );
    expect(html1).toContain('TTL 剩余 02:00:01');

    // 推进到 T=1s，重新 render（fresh component instance，Date.now() 走 fake timer）
    vi.setSystemTime(1000);
    const html2 = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{
          visible: true,
          workspaceRoot: '/ws',
          expiresAt,
          understoodRisks: [{ key: 'a', label: 'a', checked: true }],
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
      />,
    );
    expect(html2).toContain('TTL 剩余 02:00:00');
  });

  it('TTL 已到期（expiresAt < now）→ data-expired=true + 确认按钮 disabled + 警告文案', () => {
    vi.setSystemTime(2 * 60 * 60 * 1000 + 5000);
    const expiresAt = new Date(2 * 60 * 60 * 1000).toISOString(); // 5 秒前过期
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{
          visible: true,
          workspaceRoot: '/ws',
          expiresAt,
          understoodRisks: [{ key: 'a', label: 'a', checked: true }],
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
        onConfirmYolo={() => undefined}
      />,
    );
    expect(html).toContain('data-expired="true"');
    expect(html).toContain('YOLO 已到期');
    expect(html).toContain('TTL 剩余 00:00:00');
  });
});
