import { describe, expect, it, vi } from 'vitest';
import type { AppProps } from '../main.tsx';
import { initialSessionState } from '../store/session-store.ts';
import {
  selectDashboard,
  selectMcp,
  selectPermissions,
  selectSession,
  selectSkills,
  selectTasks,
  selectTrace,
  selectYoloSnapshotConsentChannel,
} from './selectors.ts';

/**
 * 构造一个最小可用的 AppProps 用于 selector 单测；
 * 只覆盖被测 selector 实际读取的字段，其余用 undefined。
 */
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

describe('hooks/selectors/selectSession', () => {
  it('暴露 data / busy / actions', () => {
    const r = selectSession(baseProps());
    expect(r.data.sessions).toEqual([]);
    expect(r.data.activeSessionId).toBeNull();
    expect(r.busy).toBe(false);
    expect(r.error).toBeNull();
    expect(typeof r.actions.onSend).toBe('function');
    expect(typeof r.actions.onInterrupt).toBe('function');
  });

  it('§C+：store=null 走 fallback（与 A.5 兼容，main.test.tsx 仍用）', () => {
    const r = selectSession(baseProps(), null);
    expect(r.data.sessions).toEqual([]);
    expect(r.busy).toBe(false);
  });

  it('§C+：store 提供 busy=true 覆盖 base.busy', () => {
    const store = { ...initialSessionState, busy: true };
    const r = selectSession(baseProps(), store);
    expect(r.busy).toBe(true);
  });

  it('§C+：store 提供 messagesBySession → merged.messages 反映 activeSessionId 切片', () => {
    const SID = 'sess_x' as never;
    const store = {
      ...initialSessionState,
      activeSessionId: SID,
      messagesBySession: {
        [SID]: [{ id: 'm1', role: 'assistant' as const, text: 'live', timestamp: 't1' }],
      },
    };
    const r = selectSession(baseProps(), store);
    expect(r.data.messages[0]?.text).toBe('live');
  });
});

describe('hooks/selectors/selectPermissions', () => {
  it('缺省时 rules=undefined, scope=undefined', () => {
    const r = selectPermissions(baseProps());
    expect(r.data.rules).toBeUndefined();
    expect(r.data.scope).toBeUndefined();
    expect(r.busy).toBeUndefined();
  });
});

describe('hooks/selectors/selectTasks', () => {
  it('data.busy / data.error 与 props 同步', () => {
    const p = { ...baseProps(), taskBusy: true, taskError: 'oops' } as AppProps;
    const r = selectTasks(p);
    expect(r.busy).toBe(true);
    expect(r.error).toBe('oops');
    expect(r.data.tasks).toBeUndefined();
  });
});

describe('hooks/selectors/selectSkills', () => {
  it('busy / error 透传', () => {
    const p = { ...baseProps(), skillsBusy: false, skillsError: null } as AppProps;
    const r = selectSkills(p);
    expect(r.busy).toBe(false);
    expect(r.error).toBeNull();
  });
});

describe('hooks/selectors/selectMcp', () => {
  it('mcpBusy/mcpError 默认 undefined, addError 默认 undefined', () => {
    const r = selectMcp(baseProps());
    expect(r.busy).toBeUndefined();
    expect(r.addBusy).toBeUndefined();
    expect(r.error).toBeUndefined();
    expect(r.addError).toBeUndefined();
  });
});

describe('hooks/selectors/selectDashboard', () => {
  it('v2 缺省时 busy=false, error=null', () => {
    const r = selectDashboard(baseProps());
    expect(r.busy).toBe(false);
    expect(r.error).toBeNull();
    expect(r.data.v2).toBeUndefined();
  });

  it('v2 提供时 busy/error 透传', () => {
    const p = {
      ...baseProps(),
      dashboardV2: {
        scope: 'today' as const,
        byRole: [],
        byModel: [],
        cacheHitSeries: [],
        budgetStatus: {
          allowed: true,
          scope: null,
          usedCostUsd: 0,
          capCostUsd: null,
          remainingUsd: null,
          reason: '',
          dailyUsedCostUsd: 0,
          dailyCapCostUsd: null,
          monthlyUsedCostUsd: 0,
          monthlyCapCostUsd: null,
          asOfIsoTimestamp: '2026-10-13T00:00:00.000Z',
        },
        busy: true,
        error: 'failed',
      },
    } as AppProps;
    const r = selectDashboard(p);
    expect(r.busy).toBe(true);
    expect(r.error).toBe('failed');
  });
});

describe('hooks/selectors/selectTrace', () => {
  it('缺省时 busy/error 为 undefined', () => {
    const r = selectTrace(baseProps());
    expect(r.busy).toBeUndefined();
    expect(r.error).toBeUndefined();
    expect(r.data.runId).toBeUndefined();
  });
});

describe('hooks/selectors/selectYoloSnapshotConsentChannel', () => {
  it('uncommittedSnapshot=null 时 snapshot 字段为 null', () => {
    const r = selectYoloSnapshotConsentChannel(baseProps());
    expect(r.snapshot).toBeNull();
    expect(r.consent).toBeNull();
    expect(r.channelStatus).toBeNull();
    expect(r.busy).toBe(false);
  });
});
