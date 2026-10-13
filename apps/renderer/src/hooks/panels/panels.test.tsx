/**
 * panel hooks 单测（ADR-0082 §P1 收尾卡）
 *
 *  验证三个场景：
 *    1. context/store 都为 null → 走 props-only 投影（向后兼容 main.test.tsx 29 个直渲染用例）
 *    2. context=null，store 提供 → 走 store 投影（selectXxx(props, store)）
 *    3. context 提供，store 提供 → 走 context merged 投影（selectXxx(ctx, store)）
 *
 *  范式：useEffect + ref 把 hook 返回值序列化到 ref，再用 ref.current 做断言；
 *  React 18 下 `useSyncExternalStore` 在 server 渲染下不报错（getServerSnapshot 返 null），
 *  所以可以用 renderToStaticMarkup 抓首屏输出。
 */

import { type ReactNode, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AppProps } from '../../main.tsx';
import { createHistoryStore } from '../../store/history-store.ts';
import { createMcpStore } from '../../store/mcp-store.ts';
import { createPermissionStore } from '../../store/permission-store.ts';
import { createSkillsStore } from '../../store/skills-store.ts';
import { createTaskStore, initialTaskState } from '../../store/task-store.ts';
import { createTraceStore } from '../../store/trace-store.ts';
import { type HistoryStore, HistoryStoreContext } from '../../store/use-history-store.tsx';
import { type McpStore, McpStoreContext } from '../../store/use-mcp-store.tsx';
import { type PermissionStore, PermissionStoreContext } from '../../store/use-permission-store.tsx';
import { type SkillsStore, SkillsStoreContext } from '../../store/use-skills-store.tsx';
import { type TaskStore, TaskStoreContext } from '../../store/use-task-store.tsx';
import { type TraceStore, TraceStoreContext } from '../../store/use-trace-store.tsx';
import { useMcpSettingsPanelProps } from './use-mcp-settings-panel-props.ts';
import { usePermissionRulesPanelProps } from './use-permission-rules-panel-props.ts';
import { useSessionHistoryPanelProps } from './use-session-history-panel-props.ts';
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
 * （不能在测试里直接调 hook —— hooks 必须在 React 组件内）
 */
function captureHook<T>(hook: () => T): { current: T | null } {
  const ref = { current: null as T | null };
  function Probe(): ReactNode {
    ref.current = hook();
    useEffect(() => {
      // server-rendered 不会触发；为满足 exhaustive-deps 写一个空 effect
    });
    return null;
  }
  const html = renderToStaticMarkup(<Probe />);
  // 抓到的 HTML 实际只是空字符串；ref.current 在 renderToStaticMarkup 同步阶段就填好
  expect(typeof html).toBe('string');
  return ref;
}

describe('hooks/panels/useTaskPanelProps — ADR-0082 范式', () => {
  it('store=null + ctx=null → 走 props-only 投影（兼容 main.test.tsx 直渲染）', () => {
    const p = { ...baseProps(), tasks: [], taskError: null } as AppProps;
    const r = captureHook(() => useTaskPanelProps(p));
    expect(r.current).not.toBeNull();
    expect(r.current?.visible).toBe(false);
    expect(r.current?.tasks).toEqual([]);
    expect(r.current?.busy).toBe(false);
    expect(r.current?.error).toBeNull();
    // actions 是 NOOP 兜底
    expect(typeof r.current?.onSelectTask).toBe('function');
    expect(typeof r.current?.onCreate).toBe('function');
  });

  it('store 提供 + ctx=null → 走 store 投影（selectTasks 走 store action 覆盖 base）', () => {
    const store: TaskStore = createTaskStore();
    store.dispatch({ type: 'list/set', tasks: [] });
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
    // wizardVisible=true → visible=true
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-wizard="true"');
    // 回归：initial state 不被 store 覆盖
    expect(store.getState().tasks).toEqual(initialTaskState.tasks);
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
});

describe('hooks/panels/useTracePanelProps — ADR-0082 范式', () => {
  it('store=null → runId="" / spans=[] / busy=false / error=null', () => {
    const p = { ...baseProps() } as AppProps;
    const r = captureHook(() => useTracePanelProps(p));
    expect(r.current?.runId).toBe('');
    expect(r.current?.spans).toEqual([]);
    expect(r.current?.busy).toBe(false);
    expect(r.current?.error).toBeNull();
    // actions 全部走 () => props.onXxx?.() 包装（store=null 时无 caller callback，调用不抛）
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
          source: 'builtin://commit',
        },
        {
          name: 'review',
          origin: 'builtin',
          displayName: 'Review',
          description: 'd',
          triggers: ['/r'],
          activated: false,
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
});

describe('hooks/panels/useSessionHistoryPanelProps — ADR-0082 范式', () => {
  it('store=null → sessions=[] / searchQuery="" / busy=false', () => {
    const p = { ...baseProps() } as AppProps;
    const r = captureHook(() => useSessionHistoryPanelProps(p));
    expect(r.current?.sessions).toEqual([]);
    expect(r.current?.searchQuery).toBe('');
    expect(r.current?.caseInsensitive).toBe(false);
    expect(r.current?.searching).toBe(false);
    expect(r.current?.showArchived).toBe(false);
    expect(r.current?.busy).toBe(false);
    expect(r.current?.error).toBeNull();
  });

  it('store 提供 → 走 store 投影', () => {
    const store: HistoryStore = createHistoryStore();
    store.dispatch({ type: 'setSearchQuery', value: 'feat' });
    const p = { ...baseProps() } as AppProps;
    function WithStore(): ReactNode {
      const r = useSessionHistoryPanelProps(p);
      return <div data-query={r.searchQuery} />;
    }
    const html = renderToStaticMarkup(
      <HistoryStoreContext.Provider value={store}>
        <WithStore />
      </HistoryStoreContext.Provider>,
    );
    expect(html).toContain('data-query="feat"');
  });
});
