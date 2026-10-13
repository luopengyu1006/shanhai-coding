import type { BudgetStatusView, SpanView } from '@shanhai/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { McpServerListEntryView, McpToolView } from '../app/mcp-settings-panel.tsx';
import type { PermissionRuleView } from '../app/permission-rules.tsx';
import type {
  SessionHistoryItemView,
  SessionHistorySearchResultView,
} from '../app/session-history.tsx';
import type { SkillCatalogView } from '../app/skills-catalog.tsx';
import type { ScheduledTaskView, TaskRunView } from '../app/task-panel.tsx';
import type { SpanDetailView } from '../app/trace.tsx';
import type { AppProps } from '../main.tsx';
import { type DashboardV2State, initialDashboardV2State } from '../store/dashboard-v2-store.ts';
import { type HistoryState, initialHistoryState } from '../store/history-store.ts';
import { initialMcpState, type McpState } from '../store/mcp-store.ts';
import { initialPermissionState, type PermissionState } from '../store/permission-store.ts';
import { initialSessionState } from '../store/session-store.ts';
import { initialSkillsState, type SkillsState } from '../store/skills-store.ts';
import { initialTaskState, type TaskState } from '../store/task-store.ts';
import { initialTraceState, type TraceState } from '../store/trace-store.ts';
import {
  selectDashboard,
  selectHistory,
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

  it('§C+.4：permissionStore=null → fallback（main.test.tsx 兼容）', () => {
    const rule: PermissionRuleView = {
      id: 'r1',
      scope: 'project',
      effect: 'allow',
      toolName: 'read_file',
      hitCount: 0,
      createdAt: 't0',
    };
    const p = { ...baseProps(), permissionRules: [rule] } as AppProps;
    const r = selectPermissions(p, null);
    expect(r.data.rules?.length).toBe(1);
    expect(r.data.rules?.[0]?.id).toBe('r1');
  });

  it('§C+.4：permissionStore 提供 rules → 覆盖 base', () => {
    const seed: PermissionRuleView = {
      id: 'seed',
      scope: 'project',
      effect: 'allow',
      toolName: 'read_file',
      hitCount: 0,
      createdAt: 't0',
    };
    const live: PermissionRuleView = {
      id: 'live',
      scope: 'session',
      effect: 'deny',
      toolName: 'shell',
      hitCount: 5,
      createdAt: 't0',
    };
    const p = { ...baseProps(), permissionRules: [seed] } as AppProps;
    const ps: PermissionState = { ...initialPermissionState, rules: [live] };
    const r = selectPermissions(p, ps);
    expect(r.data.rules?.[0]?.id).toBe('live');
  });

  it('§C+.4：permissionStore 提供 scope / busy / error', () => {
    const ps: PermissionState = {
      ...initialPermissionState,
      scope: 'session',
      busy: true,
      error: 'fail',
    };
    const p = { ...baseProps() } as AppProps;
    const r = selectPermissions(p, ps);
    expect(r.data.scope).toBe('session');
    expect(r.busy).toBe(true);
    expect(r.error).toBe('fail');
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

  it('§C+.2：taskStore=null → fallback 到 base（main.test.tsx 兼容）', () => {
    const task: ScheduledTaskView = {
      id: 't1',
      name: 'seed',
      kind: 'cron',
      cron: '0 2 * * *',
      timezone: 'Asia/Shanghai',
      enabled: true,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: 't0',
    };
    const p = { ...baseProps(), tasks: [task] } as AppProps;
    const r = selectTasks(p, null);
    expect(r.data.tasks?.length).toBe(1);
    expect(r.data.tasks?.[0]?.id).toBe('t1');
  });

  it('§C+.2：taskStore 提供 tasks → 覆盖 base', () => {
    const live: ScheduledTaskView = {
      id: 'live',
      name: 'live',
      kind: 'queue',
      cron: null,
      timezone: 'Asia/Shanghai',
      enabled: true,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: 't0',
    };
    const seed: ScheduledTaskView = {
      ...live,
      id: 'seed',
    };
    const p = { ...baseProps(), tasks: [seed] } as AppProps;
    const ts: TaskState = { ...initialTaskState, tasks: [live] };
    const r = selectTasks(p, ts);
    expect(r.data.tasks?.[0]?.id).toBe('live');
  });

  it('§C+.2：taskStore 提供 taskHistory / taskBusy / taskWizardVisible', () => {
    const run: TaskRunView = {
      id: 'r1',
      taskId: 't1',
      runId: null,
      sessionId: null,
      startedAt: 't0',
      finishedAt: null,
      status: 'running',
      error: null,
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        llmCalls: 0,
        toolCalls: 0,
        durationMs: 0,
      },
    };
    const ts: TaskState = {
      ...initialTaskState,
      taskHistory: [run],
      busy: true,
      wizardVisible: true,
    };
    const p = { ...baseProps() } as AppProps;
    const r = selectTasks(p, ts);
    expect(r.data.history?.length).toBe(1);
    expect(r.busy).toBe(true);
    expect(r.data.wizardVisible).toBe(true);
  });
});

describe('hooks/selectors/selectSkills', () => {
  it('busy / error 透传', () => {
    const p = { ...baseProps(), skillsBusy: false, skillsError: null } as AppProps;
    const r = selectSkills(p);
    expect(r.busy).toBe(false);
    expect(r.error).toBeNull();
  });

  it('§C+.6：skillsStore=null → fallback（main.test.tsx 兼容）', () => {
    const skill: SkillCatalogView = {
      name: 'commit',
      origin: 'builtin',
      displayName: 'Commit',
      description: 'd',
      triggers: ['/c'],
      activated: false,
      source: 'builtin://commit',
    };
    const p = { ...baseProps(), skillsCatalog: [skill] } as AppProps;
    const r = selectSkills(p, null);
    expect(r.data.catalog?.length).toBe(1);
    expect(r.data.catalog?.[0]?.name).toBe('commit');
  });

  it('§C+.6：skillsStore 提供 skills → 覆盖 base', () => {
    const seed: SkillCatalogView = {
      name: 'seed',
      origin: 'builtin',
      displayName: 'S',
      description: 'd',
      triggers: [],
      activated: false,
      source: 'builtin://seed',
    };
    const live: SkillCatalogView = { ...seed, name: 'live' };
    const p = { ...baseProps(), skillsCatalog: [seed] } as AppProps;
    const ss: SkillsState = { ...initialSkillsState, skills: [live] };
    const r = selectSkills(p, ss);
    expect(r.data.catalog?.[0]?.name).toBe('live');
  });

  it('§C+.6：skillsStore 提供 originFilter / busy / error', () => {
    const ss: SkillsState = {
      ...initialSkillsState,
      originFilter: 'user',
      busy: true,
      error: 'fail',
    };
    const p = { ...baseProps() } as AppProps;
    const r = selectSkills(p, ss);
    expect(r.data.originFilter).toBe('user');
    expect(r.busy).toBe(true);
    expect(r.error).toBe('fail');
  });
});

describe('hooks/selectors/selectHistory', () => {
  it('§C+.5：historyStore=null → fallback（main.test.tsx 兼容）', () => {
    const sess: SessionHistoryItemView = {
      id: 'sess-1',
      title: 'init',
      projectKey: '/r',
      status: 'idle',
      tags: [],
      parentSessionId: null,
      createdAt: 't0',
      updatedAt: 't1',
      lastEventSeq: 0,
    };
    const p = { ...baseProps(), historySessions: [sess] } as AppProps;
    const r = selectHistory(p, null);
    expect(r.data.sessions.length).toBe(1);
    expect(r.data.sessions[0]?.id).toBe('sess-1');
  });

  it('§C+.5：historyStore 提供 sessions → 覆盖 base', () => {
    const seed: SessionHistoryItemView = {
      id: 'seed',
      title: 'seed',
      projectKey: '/r',
      status: 'idle',
      tags: [],
      parentSessionId: null,
      createdAt: 't0',
      updatedAt: 't1',
      lastEventSeq: 0,
    };
    const live: SessionHistoryItemView = {
      ...seed,
      id: 'live',
      title: 'live',
    };
    const p = { ...baseProps(), historySessions: [seed] } as AppProps;
    const hs: HistoryState = { ...initialHistoryState, sessions: [live] };
    const r = selectHistory(p, hs);
    expect(r.data.sessions[0]?.id).toBe('live');
  });

  it('§C+.5：historyStore 提供 search / showArchived / busy / error', () => {
    const hs: HistoryState = {
      ...initialHistoryState,
      searchQuery: 'hello',
      caseInsensitive: true,
      searching: true,
      showArchived: true,
      busy: true,
      error: 'fail',
    };
    const p = { ...baseProps() } as AppProps;
    const r = selectHistory(p, hs);
    expect(r.data.searchQuery).toBe('hello');
    expect(r.data.caseInsensitive).toBe(true);
    expect(r.data.searching).toBe(true);
    expect(r.data.showArchived).toBe(true);
    expect(r.busy).toBe(true);
    expect(r.error).toBe('fail');
  });

  it('§C+.5：historyStore 提供 searchResult 非空 → 投影到 data.searchResult', () => {
    const result: SessionHistorySearchResultView = {
      hits: [
        {
          sessionId: 'sess-1',
          seq: 1,
          type: 'message',
          runId: 'r1',
          at: 't0',
          snippet: 'match',
        },
      ],
      sessionIds: ['sess-1'],
    };
    const hs: HistoryState = { ...initialHistoryState, searchResult: result };
    const p = { ...baseProps() } as AppProps;
    const r = selectHistory(p, hs);
    expect(r.data.searchResult?.hits[0]?.snippet).toBe('match');
    expect(r.data.searchResult?.sessionIds).toEqual(['sess-1']);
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

  it('§C+.3：mcpStore=null → fallback（main.test.tsx 兼容）', () => {
    const server: McpServerListEntryView = {
      config: { id: 's1', transport: 'stdio', enabled: true, timeoutMs: 30000, autoApprove: false },
      connection: { id: 's1', status: 'connected', toolCount: 0 },
    };
    const p = { ...baseProps(), mcpServers: [server] } as AppProps;
    const r = selectMcp(p, null);
    expect(r.data.servers?.length).toBe(1);
    expect(r.data.servers?.[0]?.config.id).toBe('s1');
  });

  it('§C+.3：mcpStore 提供 servers → 覆盖 base', () => {
    const seed: McpServerListEntryView = {
      config: {
        id: 'seed',
        transport: 'stdio',
        enabled: true,
        timeoutMs: 30000,
        autoApprove: false,
      },
      connection: { id: 'seed', status: 'connected', toolCount: 0 },
    };
    const live: McpServerListEntryView = {
      config: {
        id: 'live',
        transport: 'stdio',
        enabled: true,
        timeoutMs: 30000,
        autoApprove: false,
      },
      connection: { id: 'live', status: 'connected', toolCount: 0 },
    };
    const p = { ...baseProps(), mcpServers: [seed] } as AppProps;
    const ms: McpState = { ...initialMcpState, servers: [live] };
    const r = selectMcp(p, ms);
    expect(r.data.servers?.[0]?.config.id).toBe('live');
  });

  it('§C+.3：mcpStore 提供 tools / busy / showAdd', () => {
    const tool: McpToolView = { name: 'read' };
    const ms: McpState = {
      ...initialMcpState,
      toolsByServer: { s1: [tool] },
      busy: true,
      showAdd: true,
      expandedServerId: 's1',
    };
    const p = { ...baseProps() } as AppProps;
    const r = selectMcp(p, ms);
    expect(r.data.toolsByServer?.['s1']?.length).toBe(1);
    expect(r.busy).toBe(true);
    expect(r.data.showAdd).toBe(true);
    expect(r.data.expandedServerId).toBe('s1');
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

  it('§C+.7：dashboardV2Store=null → fallback（main.test.tsx 兼容）', () => {
    const budget: BudgetStatusView = {
      allowed: true,
      scope: null,
      usedCostUsd: 1.49,
      capCostUsd: 10,
      remainingUsd: 8.51,
      reason: 'within budget',
      dailyUsedCostUsd: 1.49,
      dailyCapCostUsd: 10,
      monthlyUsedCostUsd: 18.7,
      monthlyCapCostUsd: 200,
      asOfIsoTimestamp: '2026-10-12T10:30:00.000Z',
    };
    const p = {
      ...baseProps(),
      dashboardV2: {
        scope: 'today' as const,
        byRole: [],
        byModel: [],
        cacheHitSeries: [],
        budgetStatus: budget,
        busy: false,
        error: null,
      },
    } as AppProps;
    const r = selectDashboard(p, null);
    expect(r.data.v2?.scope).toBe('today');
    const v2 = r.data.v2;
    if (!v2?.budgetStatus) throw new Error('expected budgetStatus');
    expect((v2.budgetStatus as BudgetStatusView).usedCostUsd).toBe(1.49);
  });

  it('§C+.7：dashboardV2Store 提供 byRole / scope / busy / error → 覆盖 base', () => {
    const budget: BudgetStatusView = {
      allowed: true,
      scope: null,
      usedCostUsd: 0.5,
      capCostUsd: 10,
      remainingUsd: 9.5,
      reason: 'live',
      dailyUsedCostUsd: 0.5,
      dailyCapCostUsd: 10,
      monthlyUsedCostUsd: 1.0,
      monthlyCapCostUsd: 200,
      asOfIsoTimestamp: '2026-10-12T10:30:00.000Z',
    };
    const ds: DashboardV2State = {
      ...initialDashboardV2State,
      scope: 'month',
      byRole: [
        {
          role: 'planner',
          totalCostUsd: 0.42,
          totalPromptTokens: 1000,
          totalCompletionTokens: 200,
          totalCachedTokens: 500,
          callCount: 10,
        },
      ],
      byModel: [],
      cacheHitSeries: [],
      budgetStatus: budget,
      busy: true,
      error: 'live-error',
    };
    const p = baseProps();
    const r = selectDashboard(p, ds);
    expect(r.data.v2?.scope).toBe('month');
    expect((r.data.v2?.byRole as readonly { role: string }[])?.length).toBe(1);
    expect(r.busy).toBe(true);
    expect(r.error).toBe('live-error');
  });
});

describe('hooks/selectors/selectTrace', () => {
  it('缺省时 busy/error 为 undefined', () => {
    const r = selectTrace(baseProps());
    expect(r.busy).toBeUndefined();
    expect(r.error).toBeUndefined();
    expect(r.data.runId).toBeUndefined();
  });

  it('§C+.8：traceStore=null → fallback（main.test.tsx 兼容）', () => {
    const span: SpanView = {
      id: 'span-1',
      parentId: null,
      traceId: 't1',
      name: 'bootstrap',
      kind: 'internal',
      startedAt: '2026-10-12T10:30:00.000Z',
      durationMs: 100,
      status: 'ok',
      tokens: null,
      costUsd: null,
      sessionId: null,
      runId: null,
    };
    const p = { ...baseProps(), traceRunId: 'r1', traceSpans: [span] } as AppProps;
    const r = selectTrace(p, null);
    expect(r.data.runId).toBe('r1');
    expect(r.data.spans?.length).toBe(1);
  });

  it('§C+.8：traceStore 提供 spans → 覆盖 base', () => {
    const seed: SpanView = {
      id: 'seed',
      parentId: null,
      traceId: 't1',
      name: 's',
      kind: 'internal',
      startedAt: '2026-10-12T10:30:00.000Z',
      durationMs: 1,
      status: 'ok',
      tokens: null,
      costUsd: null,
      sessionId: null,
      runId: null,
    };
    const live: SpanView = { ...seed, id: 'live' };
    const p = { ...baseProps(), traceSpans: [seed], traceRunId: 'seed' } as AppProps;
    const ts: TraceState = { ...initialTraceState, runId: 'live', spans: [live] };
    const r = selectTrace(p, ts);
    expect(r.data.runId).toBe('live');
    expect(r.data.spans?.[0]?.id).toBe('live');
  });

  it('§C+.8：traceStore 提供 selectedSpanId / detail / busy / error', () => {
    const detail: SpanDetailView = {
      span: {
        id: 'live-detail',
        parentId: null,
        traceId: 't1',
        name: 'live',
        kind: 'internal',
        startedAt: '2026-10-12T10:30:00.000Z',
        durationMs: 5,
        status: 'ok',
        attrs: {},
        tokens: null,
        costUsd: null,
        events: [],
        sessionId: null,
        runId: null,
      },
    };
    const ts: TraceState = {
      ...initialTraceState,
      selectedSpanId: 'live-span',
      detail,
      busy: true,
      error: 'fail',
    };
    const p = { ...baseProps() } as AppProps;
    const r = selectTrace(p, ts);
    expect(r.data.selectedSpanId).toBe('live-span');
    expect(r.data.detail?.span?.id).toBe('live-detail');
    expect(r.busy).toBe(true);
    expect(r.error).toBe('fail');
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
