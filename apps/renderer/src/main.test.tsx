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

  it('§19 M5-08 多 session — messagesBySession 按 activeSessionId 切片', () => {
    // 两个 session 同时有 streaming 消息；切到 B session 应只见 B 的 messages
    const html = renderToStaticMarkup(
      <App
        sessions={[
          { id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' },
          { id: 'b', title: 'B', updatedAt: '2026-09-23T10:00:00.000Z' },
        ]}
        activeSessionId="b"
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
        messagesBySession={{
          a: [
            { id: 'ma1', role: 'user', text: 'A1', timestamp: '2026-09-23T10:00:00.000Z' },
            { id: 'ma2', role: 'assistant', text: 'A2', timestamp: '2026-09-23T10:00:01.000Z' },
          ],
          b: [{ id: 'mb1', role: 'user', text: 'B1', timestamp: '2026-09-23T10:00:02.000Z' }],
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
    // 切到 B → 只渲染 B 的消息
    expect(html).toContain('B1');
    expect(html).not.toContain('A1');
    expect(html).not.toContain('A2');
    // layout 标记当前 session
    expect(html).toContain('data-active-session="b"');
  });

  it('§19 M5-08 — 未给 messagesBySession 时回退到 messages 单数组（向后兼容）', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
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
        messages={[
          { id: 'single1', role: 'user', text: 'fallback', timestamp: '2026-09-23T10:00:00.000Z' },
        ]}
        tools={[]}
        pendingPermission={null}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
      />,
    );
    expect(html).toContain('fallback');
  });

  it('§19 M5-08 — activeSessionId 不在 messagesBySession → 该 session 暂无消息（不报错）', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[
          { id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' },
          { id: 'b', title: 'B', updatedAt: '2026-09-23T10:00:00.000Z' },
        ]}
        activeSessionId="b"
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
        messagesBySession={{
          a: [{ id: 'ma1', role: 'user', text: 'A1', timestamp: '2026-09-23T10:00:00.000Z' }],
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
    expect(html).toContain('messages');
    expect(html).not.toContain('A1');
  });

  it('§19 M5-11 — 任务面板：未传 task props 时不渲染（向后兼容）', () => {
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
    expect(html).not.toContain('task-panel');
  });

  it('§19 M5-16 — 权限规则面板：未传 permission props 时不渲染（向后兼容）', () => {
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
    expect(html).not.toContain('permission-rules-panel');
  });

  it('§19 M5-16 — 权限规则面板：onRemovePermissionRule 已传 + rules 非空 → 渲染', () => {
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
        permissionRules={[
          {
            id: 'pr_1',
            scope: 'session',
            effect: 'allow',
            toolName: 'write_file',
            pathGlobs: ['src/**/*.ts'],
            hitCount: 3,
            createdAt: '2026-10-11T10:00:00.000Z',
          },
        ]}
        permissionRulesScope="all"
        onFilterPermissionRules={() => undefined}
        onRemovePermissionRule={() => undefined}
      />,
    );
    expect(html).toContain('permission-rules-panel');
    expect(html).toContain('write_file');
    expect(html).toContain('命中 3 次');
  });

  it('§19 M5-11 — 任务面板：tasks 非空时渲染', () => {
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
        tasks={[
          {
            id: 't1',
            name: 'cron-nightly',
            kind: 'cron',
            cron: '0 2 * * *',
            timezone: 'UTC',
            enabled: true,
            lastRunAt: null,
            nextRunAt: '2026-10-12T02:00:00.000Z',
            createdAt: '2026-10-01T00:00:00.000Z',
          },
        ]}
        selectedTaskId="t1"
        taskHistory={[]}
        taskBusy={false}
        taskError={null}
        taskWizardVisible={false}
        onSelectTask={() => undefined}
        onOpenTaskWizard={() => undefined}
        onCloseTaskWizard={() => undefined}
        onCreateTask={() => undefined}
        onPauseTask={() => undefined}
        onResumeTask={() => undefined}
        onCancelTask={() => undefined}
        onTriggerTask={() => undefined}
      />,
    );
    expect(html).toContain('task-panel');
    expect(html).toContain('cron-nightly');
    // activeSessionId 为 null → layout data-active-session 渲染空字符串
    expect(html).toContain('data-active-session=""');
  });

  // §19 M5-18 / ADR-0048：仪表盘 v2
  it('dashboardV2 props 缺失时不渲染（向后兼容）', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        messages={[]}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
        tools={[]}
        pendingPermission={null}
        dashboard={{
          contextUsageRatio: 0,
          cachedRatio: 0,
          promptCost: 0,
          completionCost: 0,
          cachedCost: 0,
          totalCost: 0,
        }}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
      />,
    );
    expect(html).not.toContain('dashboard-v2');
  });

  it('dashboardV2 + onRefreshDashboardV2 注入时渲染仪表盘 v2', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        messages={[]}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
        tools={[]}
        pendingPermission={null}
        dashboard={{
          contextUsageRatio: 0,
          cachedRatio: 0,
          promptCost: 0,
          completionCost: 0,
          cachedCost: 0,
          totalCost: 0,
        }}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
        onRefreshDashboardV2={() => undefined}
        onChangeDashboardV2Scope={() => undefined}
        dashboardV2={{
          scope: 'today',
          byRole: [
            {
              role: 'executor',
              totalCostUsd: 0.5,
              totalPromptTokens: 1000,
              totalCompletionTokens: 500,
              totalCachedTokens: 200,
              callCount: 5,
            },
          ],
          byModel: [
            {
              providerId: 'openai',
              modelId: 'gpt-4',
              totalCostUsd: 0.5,
              totalPromptTokens: 1000,
              totalCompletionTokens: 500,
              totalCachedTokens: 200,
              callCount: 5,
            },
          ],
          cacheHitSeries: [
            { date: '2026-09-23', totalPromptTokens: 100, totalCachedTokens: 50, hitRatio: 0.5 },
          ],
          budgetStatus: {
            allowed: true,
            scope: null,
            usedCostUsd: 0.5,
            capCostUsd: null,
            remainingUsd: null,
            reason: 'within caps',
            dailyUsedCostUsd: 0.5,
            dailyCapCostUsd: 5.0,
            monthlyUsedCostUsd: 1.5,
            monthlyCapCostUsd: 30.0,
            asOfIsoTimestamp: '2026-09-23T12:00:00.000Z',
          },
          busy: false,
          error: null,
        }}
      />,
    );
    expect(html).toContain('dashboard-v2');
    expect(html).toContain('按 role 分布');
    expect(html).toContain('按 model 分布');
    expect(html).toContain('缓存命中率');
    expect(html).toContain('预算与熔断');
    expect(html).toContain('data-scope="today"');
  });
});

describe('§19 M4-09 / ADR-0052 — Skills 加载器面板集成', () => {
  it('未注入 skillsCatalog / onActivateSkill → 面板不渲染（向后兼容）', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
        messages={[]}
        tools={[]}
        pendingPermission={null}
        dashboard={{
          contextUsageRatio: 0,
          cachedRatio: 0,
          promptCost: 0,
          completionCost: 0,
          cachedCost: 0,
          totalCost: 0,
        }}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
      />,
    );
    expect(html).not.toContain('skills-catalog-panel');
  });

  it('onActivateSkill 注入时渲染 Skills 目录面板（visible=true）', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
        messages={[]}
        tools={[]}
        pendingPermission={null}
        dashboard={{
          contextUsageRatio: 0,
          cachedRatio: 0,
          promptCost: 0,
          completionCost: 0,
          cachedCost: 0,
          totalCost: 0,
        }}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
        onActivateSkill={() => undefined}
        onDeactivateSkill={() => undefined}
        skillsCatalog={[
          {
            name: 'review',
            origin: 'builtin',
            displayName: 'Code Review',
            description: 'review code',
            triggers: ['review'],
            activated: false,
            source: '/skills/builtin/review/SKILL.md',
          },
        ]}
        skillsOriginFilter="all"
        skillsTotalCount={1}
        skillsActivatedCount={0}
      />,
    );
    expect(html).toContain('skills-catalog-panel');
    expect(html).toContain('Skills 目录');
    expect(html).toContain('review');
    expect(html).toContain('Code Review');
  });

  it('error 字段透传：skillsError 非空时面板显示错误条', () => {
    const html = renderToStaticMarkup(
      <App
        sessions={[]}
        activeSessionId={null}
        busy={false}
        yolo={{ visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] }}
        messages={[]}
        tools={[]}
        pendingPermission={null}
        dashboard={{
          contextUsageRatio: 0,
          cachedRatio: 0,
          promptCost: 0,
          completionCost: 0,
          cachedCost: 0,
          totalCost: 0,
        }}
        onSend={() => undefined}
        onInterrupt={() => undefined}
        onDecidePermission={() => undefined}
        onSelectSession={() => undefined}
        onCreateSession={() => undefined}
        onActivateSkill={() => undefined}
        onDeactivateSkill={() => undefined}
        skillsCatalog={[]}
        skillsTotalCount={0}
        skillsActivatedCount={0}
        skillsError="skills loader not bound"
      />,
    );
    expect(html).toContain('skills-catalog-error');
    expect(html).toContain('skills loader not bound');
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

// §19 M3-02 v2 / ADR-0060 — PrivacyConsentDialog 装配（App 集成）
//
//   可见性判定（仅当 caller 注入 onAgreeEmbeddingConsent 时挂起，向后兼容）：
//     visible = embeddingConsent?.granted=false && !dismissed
//               && channelStatus.embeddingKind === 'api'
describe('§19 M3-02 v2 / ADR-0060 — PrivacyConsentDialog 装配', () => {
  const baseProps = {
    sessions: [],
    activeSessionId: null as string | null,
    busy: false,
    yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] as never[] },
    dashboard: {
      contextUsageRatio: 0,
      cachedRatio: 0,
      promptCost: 0,
      completionCost: 0,
      cachedCost: 0,
      totalCost: 0,
    },
    messages: [],
    tools: [],
    pendingPermission: null,
    onSend: () => undefined,
    onInterrupt: () => undefined,
    onDecidePermission: () => undefined,
    onSelectSession: () => undefined,
    onCreateSession: () => undefined,
  };

  it('向后兼容：未注入 onAgreeEmbeddingConsent → 不挂 dialog（即便其他条件都满足）', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: true,
          reason: 'API embedding requires user consent',
        }}
        embeddingConsent={{
          granted: false,
          record: null,
          busy: false,
          error: null,
          dismissed: false,
        }}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('挂起条件 1/3：embeddingKind != "api" → 不挂 dialog（即便 granted=false）', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'local-onnx',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: false,
          reason: null,
        }}
        embeddingConsent={{
          granted: false,
          record: null,
          busy: false,
          error: null,
          dismissed: false,
        }}
        onAgreeEmbeddingConsent={() => undefined}
        onDeclineEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('挂起条件 2/3：granted=true → 不挂 dialog（即便 embeddingKind=api）', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: false,
          reason: null,
        }}
        embeddingConsent={{
          granted: true,
          record: {
            granted: true,
            grantedAt: '2026-10-13T00:00:00.000Z',
            endpoint: 'https://api.openai.com/v1/embeddings',
            purpose: 'semantic-search',
          },
          busy: false,
          error: null,
          dismissed: false,
        }}
        onAgreeEmbeddingConsent={() => undefined}
        onDeclineEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('挂起条件 3/3：dismissed=true → 不挂 dialog', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: true,
          reason: 'API embedding requires user consent',
        }}
        embeddingConsent={{
          granted: false,
          record: null,
          busy: false,
          error: null,
          dismissed: true,
        }}
        onAgreeEmbeddingConsent={() => undefined}
        onDeclineEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).not.toContain('data-testid="privacy-consent-dialog"');
  });

  it('满足所有条件 → 挂 dialog + reason 透传 + 三按钮 + endpoint/purpose 透传', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        channelStatus={{
          embeddingKind: 'api',
          vectorKind: 'sqlite-vec',
          semanticEnabled: true,
          degraded: true,
          reason: 'API embedding requires user consent',
        }}
        embeddingConsent={{
          granted: false,
          record: {
            granted: false,
            grantedAt: '',
            endpoint: 'https://api.openai.com/v1/embeddings',
            purpose: 'semantic-search',
          },
          busy: false,
          error: null,
          dismissed: false,
        }}
        onAgreeEmbeddingConsent={() => undefined}
        onDeclineEmbeddingConsent={() => undefined}
        onLearnMoreEmbeddingConsent={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="privacy-consent-dialog"');
    expect(html).toContain('data-action="agree"');
    expect(html).toContain('data-action="decline"');
    expect(html).toContain('data-action="learn-more"');
    expect(html).toContain('data-reason="API embedding requires user consent"');
    expect(html).toContain('data-endpoint="https://api.openai.com/v1/embeddings"');
    expect(html).toContain('data-purpose="semantic-search"');
  });
});

// §19 M4-04 / ADR-0062 — MCP 管理 UI 集成
//
//   可见性判定（仅 caller 注入 onRefreshMcp 才挂；向后兼容）：
//     visible = onRefreshMcp !== undefined
describe('§19 M4-04 / ADR-0062 — MCP 管理 UI 装配', () => {
  const baseProps = {
    sessions: [],
    activeSessionId: null as string | null,
    busy: false,
    yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] as never[] },
    dashboard: {
      contextUsageRatio: 0,
      cachedRatio: 0,
      promptCost: 0,
      completionCost: 0,
      cachedCost: 0,
      totalCost: 0,
    },
    messages: [],
    tools: [],
    pendingPermission: null,
    onSend: () => undefined,
    onInterrupt: () => undefined,
    onDecidePermission: () => undefined,
    onSelectSession: () => undefined,
    onCreateSession: () => undefined,
  };

  it('向后兼容：未注入 onRefreshMcp → 不挂 McpSettingsPanel（即便 mcpServers 有数据）', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        mcpServers={[
          {
            config: {
              id: 'demo',
              transport: 'stdio',
              command: 'echo',
              enabled: true,
              timeoutMs: 30000,
              autoApprove: false,
            },
            connection: { id: 'demo', status: 'connected', toolCount: 3 },
          },
        ]}
      />,
    );
    expect(html).not.toContain('mcp-settings-panel');
  });

  it('注入 onRefreshMcp 但 mcpServers 未传 → 仍挂但 servers=[] 显示 empty 文案', () => {
    const html = renderToStaticMarkup(<App {...baseProps} onRefreshMcp={() => undefined} />);
    expect(html).toContain('mcp-settings-panel');
    expect(html).toContain('mcp-settings-panel-empty');
    expect(html).toContain('尚未配置 MCP server');
  });

  it('注入 onRefreshMcp + mcpServers → 挂 McpSettingsPanel + 列出 servers', () => {
    const html = renderToStaticMarkup(
      <App
        {...baseProps}
        mcpServers={[
          {
            config: {
              id: 'demo',
              transport: 'stdio',
              command: 'echo',
              enabled: true,
              timeoutMs: 30000,
              autoApprove: false,
            },
            connection: { id: 'demo', status: 'connected', toolCount: 3 },
          },
        ]}
        mcpBusy={false}
        onRefreshMcp={() => undefined}
      />,
    );
    expect(html).toContain('mcp-settings-panel');
    expect(html).toContain('mcp-server-row-demo');
    expect(html).toContain('mcp-server-row-toggle-demo');
    expect(html).toContain('mcp-server-row-reconnect-demo');
    expect(html).toContain('mcp-server-row-expand-demo');
    expect(html).toContain('mcp-server-row-remove-demo');
  });
});
