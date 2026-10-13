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
import { describe, expect, it } from 'vitest';
import type { AppProps } from '../main.tsx';
import { initialSessionState, type SessionState } from './session-store.ts';
import { applyStoreToProps, projectTools } from './store-to-props.ts';

const SID_A: SessionId = 'sess_a_00000000000000000000000000000' as SessionId;
const SID_B: SessionId = 'sess_b_00000000000000000000000000000' as SessionId;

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
  it('store 有 messagesBySession → sessions 由 store sessionId 派生', () => {
    const base = makeBaseProps();
    const store = makeStore({
      messagesBySession: { [SID_A]: [], [SID_B]: [] },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.sessions.length).toBe(2);
    expect(merged.sessions.map((s) => s.id).sort()).toEqual([SID_A, SID_B].sort());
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
  it('store.messagesBySession → 投影到 AppProps 形态（保留 streaming）', () => {
    const base = makeBaseProps();
    const store = makeStore({
      messagesBySession: {
        [SID_A]: [
          { id: 'm1', role: 'assistant', text: 'partial', timestamp: 't1', streaming: true },
          { id: 'm2', role: 'user', text: 'hello', timestamp: 't2' },
        ],
      },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.messagesBySession).toBeDefined();
    expect(merged.messagesBySession?.[SID_A]?.length).toBe(2);
    expect(merged.messagesBySession?.[SID_A]?.[0]?.streaming).toBe(true);
    expect(merged.messagesBySession?.[SID_A]?.[1]?.streaming).toBeUndefined();
  });

  it('store.activeSessionId 切片的 messages 投影到 merged.messages', () => {
    const base = makeBaseProps();
    const store = makeStore({
      activeSessionId: SID_A,
      messagesBySession: {
        [SID_A]: [{ id: 'm1', role: 'assistant', text: 'A', timestamp: 't1' }],
        [SID_B]: [{ id: 'm2', role: 'assistant', text: 'B', timestamp: 't2' }],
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
      messagesBySession: { [SID_A]: [{ id: 'm1', role: 'assistant', text: 'X', timestamp: 't1' }] },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.messages[0]?.id).toBe('m-seed');
  });
});

describe('applyStoreToProps — tools / busy / dashboard', () => {
  it('store.toolsBySession[activeSessionId] 切到 merged.tools', () => {
    const base = makeBaseProps();
    const store = makeStore({
      activeSessionId: SID_A,
      toolsBySession: {
        [SID_A]: [{ name: 'read_file', argsSummary: '{}', status: 'running', isError: false }],
      },
    });
    const merged = applyStoreToProps(base, store);
    expect(merged.tools.length).toBe(1);
    expect(merged.tools[0]?.name).toBe('read_file');
    expect(merged.tools[0]?.status).toBe('running');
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

  it('task / permission / history / skills / mcp / trace / channel / consent 域 保持 base（store 暂不管理）', () => {
    const base = makeBaseProps();
    const store = makeStore({ busy: true });
    const merged = applyStoreToProps(base, store);
    expect(merged.tasks).toBe(base.tasks);
    expect(merged.permissionRules).toBe(base.permissionRules);
    expect(merged.historySessions).toBe(base.historySessions);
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

describe('projectTools', () => {
  it('把 StoreTool[] 投影到 AppProps.tools 形态', () => {
    const list = [
      {
        name: 'read_file',
        argsSummary: '{}',
        status: 'succeeded' as const,
        durationMs: 5,
        isError: false,
      },
      {
        name: 'shell',
        argsSummary: '{}',
        status: 'failed' as const,
        isError: true,
        resultPreview: 'err',
      },
    ];
    const projected = projectTools(list);
    expect(projected.length).toBe(2);
    expect(projected[0]?.durationMs).toBe(5);
    expect(projected[0]?.resultPreview).toBeUndefined();
    expect(projected[1]?.resultPreview).toBe('err');
    expect(projected[1]?.durationMs).toBeUndefined();
  });
});
