/**
 * panel hooks 单测（ADR-0082 §P1 收尾卡 + §P1-C 升级到 harness）
 *
 *  三个场景：
 *    1. store 为 null → 走 props-only 投影（main.test.tsx 直渲染用例）
 *    2. store 提供（直接 createXxxStore + dispatch）→ 走 store 投影
 *    3. §P1-C 升级：用 createHarness() 走完整 7 域 e2e 链路（bridge.emitEvent → 7 store）
 *       覆盖整链路 → hook 输出
 *
 *  范式（Option C）：useSyncExternalStore + selectXxx(props, state)
 *    —— 数据只来自域 store，动作只来自当前 AppProps；不再有 AppProvider / useAppContext。
 *  render 用 renderToStaticMarkup（server-side 同步渲染，ref 即时拿到）
 */

import { type ReactNode, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AppProps } from '../../main.tsx';
import { createDashboardV2Store } from '../../store/dashboard-v2-store.ts';
import { createMcpStore } from '../../store/mcp-store.ts';
import { createPermissionStore } from '../../store/permission-store.ts';
import { createSkillsStore } from '../../store/skills-store.ts';
import { createTaskStore } from '../../store/task-store.ts';
import { createTraceStore } from '../../store/trace-store.ts';
import {
  type DashboardV2Store,
  DashboardV2StoreContext,
} from '../../store/use-dashboard-v2-store.tsx';
import { type McpStore, McpStoreContext } from '../../store/use-mcp-store.tsx';
import { type PermissionStore, PermissionStoreContext } from '../../store/use-permission-store.tsx';
import { type SkillsStore, SkillsStoreContext } from '../../store/use-skills-store.tsx';
import { type TaskStore, TaskStoreContext } from '../../store/use-task-store.tsx';
import { type TraceStore, TraceStoreContext } from '../../store/use-trace-store.tsx';
import { createHarness, type Harness } from '../../test-utils/electron-harness.tsx';
import { useDashboardPanelProps } from './use-dashboard-panel-props.ts';
import { useMcpSettingsPanelProps } from './use-mcp-settings-panel-props.ts';
import { usePermissionRulesPanelProps } from './use-permission-rules-panel-props.ts';
import { useSkillsCatalogPanelProps } from './use-skills-catalog-panel-props.ts';
import { useTaskPanelProps } from './use-task-panel-props.ts';
import { useTracePanelProps } from './use-trace-panel-props.ts';

/** 构造一个最小可用的 AppProps；只覆盖被测 hook 实际读取的字段 */
function baseProps(): AppProps {
  return {
    sessions: [],
    activeSessionId: null,
    busy: false,
    yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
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
    onSend: vi.fn(),
    onInterrupt: vi.fn(),
    onSelectSession: vi.fn(),
    onCreateSession: vi.fn(),
  } as unknown as AppProps;
}

/**
 * 把 hook 返回值序列化到 ref，便于在 server-side 渲染后断言。
 */
function captureHook<T>(hook: () => T): { current: T | null } {
  const ref = { current: null as T | null };
  function Probe(): ReactNode {
    ref.current = hook();
    useEffect(() => {});
    return null;
  }
  const html = renderToStaticMarkup(<Probe />);
  expect(typeof html).toBe('string');
  return ref;
}

describe('hooks/panels/useTaskPanelProps — ADR-0082 范式', () => {
  it('store=null → 走 props-only 投影（兼容 main.test.tsx 直渲染）', () => {
    const p = { ...baseProps(), tasks: [], taskError: null } as AppProps;
    const r = captureHook(() => useTaskPanelProps(p));
    expect(r.current).not.toBeNull();
    expect(r.current?.visible).toBe(false);
    expect(r.current?.tasks).toEqual([]);
    expect(r.current?.busy).toBe(false);
    expect(r.current?.error).toBeNull();
    expect(typeof r.current?.onSelectTask).toBe('function');
    expect(typeof r.current?.onCreate).toBe('function');
  });

  it('store 提供（直接构造）→ 走 store 投影', () => {
    const store: TaskStore = createTaskStore();
    store.dispatch({ type: 'setWizard', visible: true });
    const p = { ...baseProps() } as AppProps;
    function WithStore(): ReactNode {
      const r = useTaskPanelProps(p);
      return <div data-visible={String(r.visible)} data-wizard={String(r.wizardVisible)} />;
    }
    const html = renderToStaticMarkup(
      <TaskStoreContext.Provider value={store}>
        <WithStore />
      </TaskStoreContext.Provider>,
    );
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-wizard="true"');
  });

  it('§P1-C：bridge → store → hook 整链路', () => {
    const h: Harness = createHarness();
    h.dispatch({
      kind: 'task.list',
      at: new Date().toISOString(),
      sessionId: h.sessionId,
      tasks: [
        {
          id: 't1',
          name: 'nightly',
          kind: 'cron',
          cron: '0 2 * * *',
          timezone: 'Asia/Shanghai',
          enabled: true,
          lastRunAt: null,
          nextRunAt: '2026-10-14T02:00:00.000Z',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
      ],
    } as never);
    // 验证 store 收到了 dispatch（sanity）
    expect(h.stores.taskStore.getState().tasks.length).toBe(1);
    // 然后让 hook 真正看到 store
    const p = baseProps();
    function W(): ReactNode {
      const r = useTaskPanelProps(p);
      return (
        <div
          data-visible={String(r.visible)}
          data-count={String(r.tasks.length)}
          data-name={r.tasks[0]?.name ?? ''}
        />
      );
    }
    const html = renderToStaticMarkup(
      <TaskStoreContext.Provider value={h.stores.taskStore}>
        <W />
      </TaskStoreContext.Provider>,
    );
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-count="1"');
    expect(html).toContain('data-name="nightly"');
    h.teardown();
  });
});

describe('hooks/panels/usePermissionRulesPanelProps — ADR-0082 范式', () => {
  it('store=null + onRemovePermissionRule 未传 → visible=false', () => {
    const p = { ...baseProps() } as AppProps;
    const r = captureHook(() => usePermissionRulesPanelProps(p));
    expect(r.current?.visible).toBe(false);
    expect(r.current?.rules).toEqual([]);
    expect(r.current?.busy).toBe(false);
  });

  it('store=null + onRemovePermissionRule 已传 → visible=true', () => {
    const p = { ...baseProps(), onRemovePermissionRule: vi.fn() } as AppProps;
    const r = captureHook(() => usePermissionRulesPanelProps(p));
    expect(r.current?.visible).toBe(true);
    expect(typeof r.current?.onRemove).toBe('function');
  });

  it('store 提供 → 走 store 投影', () => {
    const store: PermissionStore = createPermissionStore();
    store.dispatch({ type: 'setScope', scope: 'session' });
    const p = { ...baseProps() } as AppProps;
    function WithStore(): ReactNode {
      const r = usePermissionRulesPanelProps(p);
      return <div data-scope={r.scope} />;
    }
    const html = renderToStaticMarkup(
      <PermissionStoreContext.Provider value={store}>
        <WithStore />
      </PermissionStoreContext.Provider>,
    );
    expect(html).toContain('data-scope="session"');
  });

  it('Option C：mode 取自 permission store，动作取自当前 AppProps', () => {
    const store: PermissionStore = createPermissionStore();
    store.dispatch({ type: 'mode/set', mode: 'open' });
    const onSetPermissionMode = vi.fn();
    const onFilterPermissionRules = vi.fn();
    const onRemovePermissionRule = vi.fn();
    const p = {
      ...baseProps(),
      onSetPermissionMode,
      onFilterPermissionRules,
      onRemovePermissionRule,
    } as AppProps;
    const ref: { current: ReturnType<typeof usePermissionRulesPanelProps> | null } = {
      current: null,
    };
    function W(): ReactNode {
      ref.current = usePermissionRulesPanelProps(p);
      return <div data-mode={ref.current.mode} data-visible={String(ref.current.visible)} />;
    }
    const html = renderToStaticMarkup(
      <PermissionStoreContext.Provider value={store}>
        <W />
      </PermissionStoreContext.Provider>,
    );
    expect(html).toContain('data-mode="open"');
    expect(html).toContain('data-visible="true"');
    ref.current?.onModeChange?.('strict');
    expect(onSetPermissionMode).toHaveBeenCalledWith('strict');
    ref.current?.onFilterChange('global');
    expect(onFilterPermissionRules).toHaveBeenCalledWith('global');
    ref.current?.onRemove('r1');
    expect(onRemovePermissionRule).toHaveBeenCalledWith('r1');
  });

  it('modeBusy / modeError 从 store 透传给面板（失败回滚后的错误可见）', () => {
    const store: PermissionStore = createPermissionStore();
    store.dispatch({ type: 'setModeBusy', busy: true });
    store.dispatch({ type: 'setModeError', error: '磁盘只读，模式切换失败' });
    const p = { ...baseProps(), onSetPermissionMode: vi.fn() } as AppProps;
    const ref: { current: ReturnType<typeof usePermissionRulesPanelProps> | null } = {
      current: null,
    };
    function W(): ReactNode {
      ref.current = usePermissionRulesPanelProps(p);
      return <div data-mode-busy={String(ref.current.modeBusy)} />;
    }
    const html = renderToStaticMarkup(
      <PermissionStoreContext.Provider value={store}>
        <W />
      </PermissionStoreContext.Provider>,
    );
    expect(html).toContain('data-mode-busy="true"');
    expect(ref.current?.modeError).toBe('磁盘只读，模式切换失败');
    expect(ref.current?.mode).toBe('balanced');
  });

  it('最近审批 history 从 store 投影到 hook', () => {
    const store: PermissionStore = createPermissionStore();
    const entry = {
      requestId: 'r1',
      at: '2026-10-02T00:00:00.000Z',
      sessionId: 's1',
      sessionTitle: '写文档',
      runId: null,
      toolName: 'write_file',
      tier: 'write',
      effect: 'allow',
      scope: 'session',
      remembered: true,
    } as never;
    store.dispatch({ type: 'history/set', entries: [entry] });
    store.dispatch({ type: 'setHistoryError', error: '加载失败' });
    const p = { ...baseProps(), onRemovePermissionRule: vi.fn() } as AppProps;
    const ref: { current: ReturnType<typeof usePermissionRulesPanelProps> | null } = {
      current: null,
    };
    function W(): ReactNode {
      ref.current = usePermissionRulesPanelProps(p);
      return <div />;
    }
    renderToStaticMarkup(
      <PermissionStoreContext.Provider value={store}>
        <W />
      </PermissionStoreContext.Provider>,
    );
    expect(ref.current?.history).toHaveLength(1);
    expect(ref.current?.history[0]?.toolName).toBe('write_file');
    expect(ref.current?.historyError).toBe('加载失败');
  });

  it('§P1-C：bridge → store → hook 整链路', () => {
    const h = createHarness();
    h.dispatch({
      kind: 'permission.rules.list',
      at: new Date().toISOString(),
      sessionId: h.sessionId,
      scope: 'project',
      rules: [
        {
          id: 'r1',
          scope: 'project',
          projectKey: null,
          sessionId: null,
          match: { toolName: 'bash', pattern: 'rm -rf' },
          effect: 'deny',
          fingerprint: 'fp1',
          hitCount: 0,
          createdAt: '2026-10-12T10:30:00.000Z',
        },
      ],
    } as never);
    expect(h.stores.permissionStore.getState().scope).toBe('project');
    const p = { ...baseProps(), onRemovePermissionRule: vi.fn() } as AppProps;
    function W(): ReactNode {
      const r = usePermissionRulesPanelProps(p);
      return (
        <div
          data-visible={String(r.visible)}
          data-scope={r.scope}
          data-count={String(r.rules.length)}
        />
      );
    }
    const html = renderToStaticMarkup(
      <PermissionStoreContext.Provider value={h.stores.permissionStore}>
        <W />
      </PermissionStoreContext.Provider>,
    );
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-scope="project"');
    expect(html).toContain('data-count="1"');
    h.teardown();
  });
});

describe('hooks/panels/useTracePanelProps — ADR-0082 范式', () => {
  it('store=null → runId="" / spans=[] / busy=false / error=null', () => {
    const p = { ...baseProps() } as AppProps;
    const r = captureHook(() => useTracePanelProps(p));
    expect(r.current?.runId).toBe('');
    expect(r.current?.spans).toEqual([]);
    expect(r.current?.busy).toBe(false);
    expect(r.current?.error).toBeNull();
    expect(typeof r.current?.onRefresh).toBe('function');
    expect(typeof r.current?.onSelectSpan).toBe('function');
    expect(typeof r.current?.onCloseDetail).toBe('function');
  });

  it('store 提供 → 走 store 投影', () => {
    const store: TraceStore = createTraceStore();
    store.dispatch({ type: 'setRunId', runId: 'r-123' });
    const p = { ...baseProps() } as AppProps;
    function WithStore(): ReactNode {
      const r = useTracePanelProps(p);
      return <div data-run-id={r.runId} />;
    }
    const html = renderToStaticMarkup(
      <TraceStoreContext.Provider value={store}>
        <WithStore />
      </TraceStoreContext.Provider>,
    );
    expect(html).toContain('data-run-id="r-123"');
  });

  it('§P1-C：bridge → store → hook 整链路', () => {
    const h = createHarness();
    h.dispatch({
      kind: 'trace.query',
      at: new Date().toISOString(),
      sessionId: h.sessionId,
      runId: 'run-1',
      spans: [
        {
          id: 's1',
          parentId: null,
          traceId: 't1',
          name: 'llm',
          kind: 'llm',
          startedAt: '2026-10-12T10:30:00.000Z',
          durationMs: 100,
          status: 'ok',
          tokens: null,
          costUsd: null,
        },
      ],
      truncated: false,
    } as never);
    expect(h.stores.traceStore.getState().runId).toBe('run-1');
    const p = baseProps();
    function W(): ReactNode {
      const r = useTracePanelProps(p);
      return <div data-run-id={r.runId} data-count={String(r.spans.length)} />;
    }
    const html = renderToStaticMarkup(
      <TraceStoreContext.Provider value={h.stores.traceStore}>
        <W />
      </TraceStoreContext.Provider>,
    );
    expect(html).toContain('data-run-id="run-1"');
    expect(html).toContain('data-count="1"');
    h.teardown();
  });
});

describe('hooks/panels/useSkillsCatalogPanelProps — ADR-0082 范式', () => {
  it('store=null + onActivateSkill 未传 → visible=false', () => {
    const p = { ...baseProps() } as AppProps;
    const r = captureHook(() => useSkillsCatalogPanelProps(p));
    expect(r.current?.visible).toBe(false);
    expect(r.current?.skills).toEqual([]);
    expect(r.current?.totalCount).toBe(0);
    expect(r.current?.activatedCount).toBe(0);
  });

  it('store 提供 → 走 store 投影（catalog 长度 → totalCount 派生）', () => {
    const store: SkillsStore = createSkillsStore();
    store.dispatch({
      type: 'catalog/set',
      skills: [
        {
          name: 'commit',
          origin: 'builtin',
          displayName: 'Commit',
          description: 'd',
          triggers: ['/c'],
          activated: true,
          disabled: false,
          source: 'builtin://commit',
        },
        {
          name: 'review',
          origin: 'builtin',
          displayName: 'Review',
          description: 'd',
          triggers: ['/r'],
          activated: false,
          disabled: false,
          source: 'builtin://review',
        },
      ],
    });
    const p = { ...baseProps() } as AppProps;
    function WithStore(): ReactNode {
      const r = useSkillsCatalogPanelProps(p);
      return <div data-total={r.totalCount} data-active={r.activatedCount} />;
    }
    const html = renderToStaticMarkup(
      <SkillsStoreContext.Provider value={store}>
        <WithStore />
      </SkillsStoreContext.Provider>,
    );
    expect(html).toContain('data-total="2"');
    expect(html).toContain('data-active="1"');
  });

  it('§P1-C：bridge → store → hook 整链路', () => {
    const h = createHarness();
    h.dispatch({
      kind: 'skills.catalog',
      at: new Date().toISOString(),
      sessionId: h.sessionId,
      catalog: [
        {
          name: 'commit',
          origin: 'builtin',
          displayName: 'Commit',
          description: 'd',
          triggers: ['/c'],
          activated: true,
          disabled: false,
          source: 'builtin://commit',
        },
      ],
      totalCount: 1,
      activatedCount: 1,
    } as never);
    expect(h.stores.skillsStore.getState().skills.length).toBe(1);
    const p = { ...baseProps(), onActivateSkill: vi.fn() } as AppProps;
    function W(): ReactNode {
      const r = useSkillsCatalogPanelProps(p);
      return (
        <div
          data-visible={String(r.visible)}
          data-total={r.totalCount}
          data-active={r.activatedCount}
        />
      );
    }
    const html = renderToStaticMarkup(
      <SkillsStoreContext.Provider value={h.stores.skillsStore}>
        <W />
      </SkillsStoreContext.Provider>,
    );
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-total="1"');
    expect(html).toContain('data-active="1"');
    h.teardown();
  });
});

describe('hooks/panels/useMcpSettingsPanelProps — ADR-0082 范式', () => {
  it('store=null → servers=[] / showAdd=false / busy=false', () => {
    const p = { ...baseProps() } as AppProps;
    const r = captureHook(() => useMcpSettingsPanelProps(p));
    expect(r.current?.servers).toEqual([]);
    expect(r.current?.showAdd).toBe(false);
    expect(r.current?.busy).toBe(false);
    expect(r.current?.addBusy).toBe(false);
    expect(r.current?.toolsByServer).toEqual({});
    expect(r.current?.toolsBusyByServer).toEqual({});
    expect(r.current?.toolsErrorByServer).toEqual({});
  });

  it('store 提供 + onRefreshMcp 已传 → visible=true', () => {
    const store: McpStore = createMcpStore();
    store.dispatch({ type: 'setShowAdd', visible: true });
    const p = { ...baseProps(), onRefreshMcp: vi.fn() } as AppProps;
    function WithStore(): ReactNode {
      const r = useMcpSettingsPanelProps(p);
      return <div data-visible={String(r.visible)} data-show-add={String(r.showAdd)} />;
    }
    const html = renderToStaticMarkup(
      <McpStoreContext.Provider value={store}>
        <WithStore />
      </McpStoreContext.Provider>,
    );
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-show-add="true"');
  });

  it('§P1-C：bridge → store → hook 整链路', () => {
    const h = createHarness();
    h.dispatch({
      kind: 'mcp.server.list',
      at: new Date().toISOString(),
      sessionId: h.sessionId,
      servers: [
        {
          config: {
            id: 'fs',
            transport: 'stdio',
            command: 'fs-mcp',
            args: [],
            env: {},
            enabled: true,
            timeoutMs: 30000,
            autoApprove: false,
          },
          connection: {
            id: 'fs',
            status: 'connected',
            toolCount: 12,
            connectedAt: '2026-10-12T10:30:00.000Z',
          },
        },
      ],
    } as never);
    expect(h.stores.mcpStore.getState().servers.length).toBe(1);
    const p = { ...baseProps(), onRefreshMcp: vi.fn() } as AppProps;
    function W(): ReactNode {
      const r = useMcpSettingsPanelProps(p);
      return <div data-visible={String(r.visible)} data-id={r.servers[0]?.config.id ?? ''} />;
    }
    const html = renderToStaticMarkup(
      <McpStoreContext.Provider value={h.stores.mcpStore}>
        <W />
      </McpStoreContext.Provider>,
    );
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-id="fs"');
    h.teardown();
  });
});

describe('hooks/panels/useDashboardPanelProps — §C+.7 / §Dashboard-cost-fix', () => {
  it('store=null + onRefreshDashboardV2 未传 → visible=false', () => {
    const p = { ...baseProps() } as AppProps;
    const r = captureHook(() => useDashboardPanelProps(p));
    expect(r.current?.visible).toBe(false);
    expect(r.current?.dashboardV2).toBeUndefined();
    expect(typeof r.current?.onRefreshDashboardV2).toBe('function');
    expect(typeof r.current?.onChangeDashboardV2Scope).toBe('function');
  });

  it('store=null + onRefreshDashboardV2 已传 → visible=true（即使无 dashboardV2 数据）', () => {
    const p = { ...baseProps(), onRefreshDashboardV2: vi.fn() } as AppProps;
    const r = captureHook(() => useDashboardPanelProps(p));
    expect(r.current?.visible).toBe(true);
    expect(typeof r.current?.onRefreshDashboardV2).toBe('function');
  });

  it('store 提供 → 走 store 投影（dashboardV2 字段透传）', () => {
    const store: DashboardV2Store = createDashboardV2Store();
    store.dispatch({
      type: 'data/set',
      scope: 'today',
      byRole: [
        {
          role: 'planner',
          totalCostUsd: 0.01,
          totalPromptTokens: 100,
          totalCompletionTokens: 50,
          totalCachedTokens: 30,
          callCount: 5,
        },
      ],
      byModel: [],
      cacheHitSeries: [],
      budgetStatus: {
        allowed: true,
        scope: null,
        usedCostUsd: 0.01,
        capCostUsd: null,
        remainingUsd: null,
        reason: '',
        dailyUsedCostUsd: 0.01,
        dailyCapCostUsd: null,
        monthlyUsedCostUsd: 0.01,
        monthlyCapCostUsd: null,
        asOfIsoTimestamp: '2026-10-15T00:00:00.000Z',
      },
    });
    const p = { ...baseProps(), onRefreshDashboardV2: vi.fn() } as AppProps;
    function WithProvider(): ReactNode {
      const r = useDashboardPanelProps(p);
      return (
        <div
          data-visible={String(r.visible)}
          data-scope={r.dashboardV2?.scope ?? 'none'}
          data-byrole={String(r.dashboardV2?.byRole.length ?? 0)}
        />
      );
    }
    const html = renderToStaticMarkup(
      <DashboardV2StoreContext.Provider value={store}>
        <WithProvider />
      </DashboardV2StoreContext.Provider>,
    );
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-scope="today"');
    expect(html).toContain('data-byrole="1"');
  });
});

// v1.83+ 阶段 C：history 域已并入 sessionStore（活跃列表），useSessionHistoryPanelProps
//   与对应 store/Provider/组件（SessionWithHistory / SessionHistoryPanel）已整体删除。
//   详见 ADR-0046。
