/**
 * §C+ — store 状态投影（applyStoreToProps）单测
 *   验证：
 *     - store=null → 返原 props（不破坏 main.test.tsx 兼容）
 *     - store 提供 sessions/activeSessionId/busy/messages/tools/dashboard → 覆盖 AppProps
 *     - store.messagesBySession 转 AppProps 形态（带 streaming flag）
 *     - 其它域（task/permission/history/skills/mcp/yolo）保持 AppProps
 *     - 不可变：原 props 不被修改
 */

import type { SessionId } from '@shanhai/contracts';
import { asSessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import type { AppProps } from '../main.tsx';
import { initialSessionState, type SessionState } from './session-store.ts';
import { applyStoreToProps } from './store-to-props.ts';

const SID_A: SessionId = asSessionId('sess_a_00000000000000000000000000000');
const SID_B: SessionId = asSessionId('sess_b_00000000000000000000000000000');

function makeBaseProps(): AppProps {
  return {
    sessions: [{ id: 'sess-001', title: 'init', updatedAt: '2026-10-12T10:30:00.000Z' }],
    activeSessionId: 'sess-001',
    busy: false,
    yolo: { visible: false, workspaceRoot: null, expiresAt: null, understoodRisks: [] },
    dashboard: {
      contextUsageRatio: 0.42,
      cachedRatio: 0.56,
      promptCost: 0.83,
      completionCost: 0.66,
      cachedCost: 0,
      totalCost: 1.49,
    },
    messages: [{ id: 'm-seed', role: 'user', text: 'seed', timestamp: 't0' }],
    tools: [
      {
        name: 'shell',
        argsSummary: '{}',
        status: 'succeeded',
        isError: false,
      },
    ],
    pendingPermission: null,
    onSend: () => undefined,
    onInterrupt: () => undefined,
    onDecidePermission: () => undefined,
    onSelectSession: () => undefined,
    onCreateSession: () => undefined,
  };
}

function makeStore(overrides: Partial<SessionState> = {}): SessionState {
  return { ...initialSessionState, ...overrides };
}

describe('applyStoreToProps — store=null fallback', () => {
  it('store=null → 返原 props（按引用比较）', () => {
    const base = makeBaseProps();
    const merged = applyStoreToProps(base, null);
    // 引用一致性：fallback 直接返 base
    expect(merged).toBe(base);
  });
});

describe('applyStoreToProps — sessions / activeSessionId 覆盖', () => {
  it('store 有 sessions → sessions 由 store.sessions 派生（唯一事实源）', () => {
    // §Sidebar-order-v2：侧栏的会话集合与顺序只来自 store.sessions。
    //   之前这里取的是 messagesBySession 的 key（“加载过消息的会话”），
    //   与实际渲染用的 store.sessions 是两套来源 → 两条投影路径结果不一致。
    const base = makeBaseProps();
    const store = makeStore({
      sessions: [
        { id: SID_A, title: '甲', updatedAt: '2026-10-12T10:00:00.000Z' as never },
        { id: SID_B, title: '乙', updatedAt: '2026-10-12T11:00:00.000Z' as never },
      ],
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.sessions.length).toBe(2);
    expect(merged.sessions.map((s) => s.id).sort()).toEqual([SID_A, SID_B].sort());
  });

  it('store.sessions 为空 → 回退到 base.sessions', () => {
    const base = makeBaseProps();
    const store = makeStore({ messagesBySession: { [SID_A]: [], [SID_B]: [] } });
    const merged = applyStoreToProps(base, store);
    expect(merged.sessions).toEqual(base.sessions);
  });

  it('store.activeSessionId 覆盖 base.activeSessionId', () => {
    const base = makeBaseProps();
    const store = makeStore({ activeSessionId: SID_A });
    const merged = applyStoreToProps(base, store);
    expect(merged.activeSessionId).toBe(SID_A);
  });

  it('store.activeSessionId=null → 保留 base.activeSessionId', () => {
    const base = makeBaseProps();
    const store = makeStore({ activeSessionId: null });
    const merged = applyStoreToProps(base, store);
    expect(merged.activeSessionId).toBe(base.activeSessionId);
  });
});

describe('applyStoreToProps — messages / messagesBySession', () => {
  it('store.messagesBySession → 投影到 AppProps 形态（v1.83：仅 user/system）', () => {
    const base = makeBaseProps();
    const store = makeStore({
      messagesBySession: {
        [SID_A]: [
          { id: 'm1', role: 'user', text: 'partial', timestamp: 't1' },
          { id: 'm2', role: 'user', text: 'hello', timestamp: 't2' },
          { id: 'm3', role: 'system', text: 'sys note', timestamp: 't3' },
        ],
      },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.messagesBySession).toBeDefined();
    expect(merged.messagesBySession?.[SID_A]?.length).toBe(3);
    expect(merged.messagesBySession?.[SID_A]?.[0]?.text).toBe('partial');
    expect(merged.messagesBySession?.[SID_A]?.[2]?.role).toBe('system');
  });

  it('store.activeSessionId 切片的 messages 投影到 merged.messages', () => {
    const base = makeBaseProps();
    const store = makeStore({
      activeSessionId: SID_A,
      messagesBySession: {
        [SID_A]: [{ id: 'm1', role: 'user', text: 'A', timestamp: 't1' }],
        [SID_B]: [{ id: 'm2', role: 'user', text: 'B', timestamp: 't2' }],
      },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.messages.length).toBe(1);
    expect(merged.messages[0]?.id).toBe('m1');
    expect(merged.messages[0]?.text).toBe('A');
  });

  it('store.activeSessionId=null → 保留 base.messages', () => {
    const base = makeBaseProps();
    const store = makeStore({
      activeSessionId: null,
      messagesBySession: { [SID_A]: [{ id: 'm1', role: 'user', text: 'X', timestamp: 't1' }] },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.messages[0]?.id).toBe('m-seed');
  });
});

describe('applyStoreToProps — runs / busy / dashboard', () => {
  it('store.runsBySession[activeSessionId] 切到 merged.runsBySession', () => {
    const base = makeBaseProps();
    const store = makeStore({
      activeSessionId: SID_A,
      runsBySession: {
        [SID_A]: [
          {
            runId: 'r1' as never,
            sessionId: SID_A,
            text: 'hello',
            reasoning: '',
            turns: [],
            streaming: false,
            status: 'completed' as const,
            toolCalls: [],
            startedAt: '2026-10-13T10:00:00.000Z' as never,
          },
        ],
      },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.runsBySession?.[SID_A]?.length).toBe(1);
    expect(merged.runsBySession?.[SID_A]?.[0]?.text).toBe('hello');
  });

  it('store.busy=true → merged.busy=true（覆盖 base）', () => {
    const base = makeBaseProps(); // busy=false
    const store = makeStore({ busy: true });
    const merged = applyStoreToProps(base, store);
    expect(merged.busy).toBe(true);
  });

  it('store.dashboard.contextUsageRatio=0.9 → 覆盖 base', () => {
    const base = makeBaseProps();
    const store = makeStore({
      dashboard: {
        ...initialSessionState.dashboard,
        contextUsageRatio: 0.9,
        cachedRatio: 0.7,
      },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.dashboard.contextUsageRatio).toBe(0.9);
    expect(merged.dashboard.cachedRatio).toBe(0.7);
    // 其它字段保留 base（promptCost 等 store 不管理）
    expect(merged.dashboard.promptCost).toBe(base.dashboard.promptCost);
  });
});

describe('applyStoreToProps — 其它域不被动', () => {
  it('yolo / pendingPermission / actions 保持原 AppProps', () => {
    const base = makeBaseProps();
    const store = makeStore({ busy: true });
    const merged = applyStoreToProps(base, store);
    expect(merged.yolo).toBe(base.yolo);
    expect(merged.pendingPermission).toBe(base.pendingPermission);
    expect(merged.onSend).toBe(base.onSend);
    expect(merged.onInterrupt).toBe(base.onInterrupt);
  });

  it('permission / skills / mcp / trace / channel / consent 域 保持 base（store 暂不管理）', () => {
    const base = makeBaseProps();
    const store = makeStore({ busy: true });
    const merged = applyStoreToProps(base, store);
    // （原 task 域断言已随 §10.6 v1 下线移除 —— AppProps 不再有 tasks 字段）
    expect(merged.permissionRules).toBe(base.permissionRules);
    expect(merged.skillsCatalog).toBe(base.skillsCatalog);
    expect(merged.mcpServers).toBe(base.mcpServers);
    expect(merged.traceSpans).toBe(base.traceSpans);
    expect(merged.channelStatus).toBe(base.channelStatus);
  });
});

describe('applyStoreToProps — 不可变', () => {
  it('不修改原 props 字段值（deep equal）', () => {
    const base = makeBaseProps();
    const snapshot = JSON.stringify(base);
    const store = makeStore({
      busy: true,
      messagesBySession: { [SID_A]: [{ id: 'm1', role: 'user', text: 'X', timestamp: 't' }] },
      activeSessionId: SID_A,
    });
    applyStoreToProps(base, store);
    // base 内容不变（JSON round-trip 比较）
    expect(JSON.stringify(base)).toBe(snapshot);
  });
});

describe('applyStoreToProps — runs 投影结构', () => {
  it('RunRecord → AppProps.runsBySession 字段等价', () => {
    const base = makeBaseProps();
    const store = makeStore({
      activeSessionId: SID_A,
      runsBySession: {
        [SID_A]: [
          {
            runId: 'r2' as never,
            sessionId: SID_A,
            text: 'streamed',
            reasoning: 'thinking',
            turns: [{ index: 1, reasoning: 'thinking', toolCallIds: ['tc1' as never] }],
            streaming: true,
            status: 'running' as const,
            toolCalls: [
              {
                toolCallId: 'tc1' as never,
                name: 'shell',
                argsSummary: '{}',
                status: 'running' as const,
                isError: false,
                startedAt: '2026-10-13T10:00:00.000Z' as never,
              },
            ],
            startedAt: '2026-10-13T10:00:00.000Z' as never,
          },
        ],
      },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.runsBySession?.[SID_A]?.[0]?.text).toBe('streamed');
    expect(merged.runsBySession?.[SID_A]?.[0]?.reasoning).toBe('thinking');
    expect(merged.runsBySession?.[SID_A]?.[0]?.turns).toEqual([
      { index: 1, reasoning: 'thinking', toolCallIds: ['tc1'] },
    ]);
    expect(merged.runsBySession?.[SID_A]?.[0]?.toolCalls.length).toBe(1);
    expect(merged.runsBySession?.[SID_A]?.[0]?.toolCalls[0]?.name).toBe('shell');
  });
});
