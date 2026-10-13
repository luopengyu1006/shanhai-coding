/**
 * §E2E — Full IPC pipeline end-to-end（重写于 §P1-C）
 *
 *  与 ADR-0080 / 0082 配套：8 个域 store + bridge 自动桥接的 e2e 验证。
 *  fixture 由 test-utils/electron-harness 提供（替代旧版手写的 makeFakeWebContents /
 *  wireBridgeToStores / dispatchRendererEvent / makeBaseProps）。
 *
 *  验证：
 *    1. 桥接链路：bridge.emitEvent → 8 store dispatch → state 变化
 *    2. 投影链路：8 store state → selectXxx 投影 → 8 selector 全部非空
 *    3. store=null fallback：8 selector 走 props 投影
 *    4. multi-subscriber：bridge.onEvent 多订阅独立 + unsub 后不再收
 *    5. sink 装饰链（passthrough / buffering / throttling）：与 main 端同型
 *
 *  不依赖 Electron / Xvfb / display server；纯 jsdom（vitest 自带）。
 */
import type {
  AgentEvent,
  IpcEventEnvelope,
  McpServerListEntry,
  MessageId,
  PermissionRule,
  RendererEvent,
  RunId,
  ScheduledTask,
  SessionHistoryListResult,
  SessionId,
  SkillCatalogView,
  SpanView,
  TaskId,
} from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  bufferingSink,
  consoleSink,
  passthroughSink,
  type RouterSink,
  throttlingSink,
} from '../../../../packages/desktop/src/ipc/ipc-sink.ts';
import {
  selectDashboard,
  selectHistory,
  selectMcp,
  selectPermissions,
  selectSession,
  selectSkills,
  selectTasks,
  selectTrace,
} from '../hooks/selectors.ts';
import { createStubBridge } from '../ipc/bridge.ts';
import type { AppProps } from '../main.tsx';
import { applyStoreToProps } from '../store/store-to-props.ts';
import { createHarness, type Harness } from '../test-utils/electron-harness.tsx';

const NOOP = (): void => undefined;

/** 构造一个最小可用的 AppProps：让 selectXxx + applyStoreToProps 有"底"可以投影 */
function makeBaseProps(): AppProps {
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
    onSend: NOOP,
    onInterrupt: NOOP,
    onSelectSession: NOOP,
    onCreateSession: NOOP,
    onDecidePermission: NOOP,
  };
}

/** 构造一条 runtime event（每个域一个示例） */
function makeEvents() {
  const sid: SessionId = 'sess-e2e' as SessionId;
  const rid: RunId = 'r1' as RunId;
  const mid: MessageId = 'm1' as MessageId;
  return {
    session: {
      kind: 'text.delta' as const,
      runId: rid,
      messageId: mid,
      text: 'hello world',
    } satisfies AgentEvent,
    task: {
      kind: 'task.list',
      at: new Date().toISOString(),
      sessionId: sid,
      tasks: [
        {
          id: 't1' as TaskId,
          name: 'nightly-backup',
          kind: 'cron',
          cron: '0 2 * * *',
          timezone: 'Asia/Shanghai',
          enabled: true,
          lastRunAt: null,
          nextRunAt: '2026-10-14T02:00:00.000Z',
          createdAt: '2026-10-01T00:00:00.000Z',
        } as ScheduledTask,
      ],
    } satisfies RendererEvent,
    mcp: {
      kind: 'mcp.server.list',
      at: new Date().toISOString(),
      sessionId: sid,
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
      ] as readonly McpServerListEntry[],
    } satisfies RendererEvent,
    permission: {
      kind: 'permission.rules.list',
      at: new Date().toISOString(),
      sessionId: sid,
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
      ] as readonly PermissionRule[],
    } satisfies RendererEvent,
    history: {
      kind: 'history.list',
      at: new Date().toISOString(),
      sessionId: sid,
      sessions: [
        {
          id: 's1' as SessionId,
          title: 'audit',
          projectKey: '/r',
          status: 'idle',
          tags: ['prod'] as readonly string[],
          parentSessionId: null,
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-12T10:30:00.000Z',
          lastEventSeq: 5,
        },
      ] as SessionHistoryListResult['sessions'],
    } satisfies RendererEvent,
    skills: {
      kind: 'skills.catalog',
      at: new Date().toISOString(),
      sessionId: sid,
      catalog: [
        {
          name: 'commit',
          origin: 'builtin',
          displayName: 'Commit',
          description: 'auto commit',
          triggers: ['/c'] as readonly string[],
          activated: true,
          source: 'builtin://commit',
        },
      ] as readonly SkillCatalogView[],
      totalCount: 1,
      activatedCount: 1,
    } satisfies RendererEvent,
    trace: {
      kind: 'trace.query',
      at: new Date().toISOString(),
      sessionId: sid,
      runId: 'run-1' as RunId,
      spans: [
        {
          id: 's1',
          parentId: null,
          traceId: 't1',
          name: 'llm-call',
          kind: 'llm',
          startedAt: '2026-10-12T10:30:00.000Z',
          durationMs: 100,
          status: 'ok',
          tokens: null,
          costUsd: null,
          sessionId: 'sess-e2e' as SessionId,
          runId: 'run-1' as RunId,
        },
      ] as readonly SpanView[],
      truncated: false,
    } satisfies RendererEvent,
  };
}

describe('e2e — full IPC pipeline (main → preload → store → selector)', () => {
  /**
   * sink 装饰链 验证（与 main 端同型）
   */
  it('sink 装饰链：passthrough + console 串联工作', () => {
    const sink = passthroughSink(consoleSink());
    expect(sink.isConsumerHealthy()).toBe(true);
    sink.send({
      channel: 'shanhai.event',
      sessionId: 's1' as SessionId,
      event: { kind: 'text.delta', runId: 'r1' as RunId, messageId: 'm1' as MessageId, text: 'hi' },
      at: 't',
    });
    expect(sink.pendingDeltaCount()).toBe(0);
  });

  it('bufferingSink 背压：consumer 销毁 → 入队；恢复 → flush', () => {
    const delivered: IpcEventEnvelope[] = [];
    let healthy = true;
    const decorated: RouterSink = {
      isConsumerHealthy: () => healthy,
      pendingDeltaCount: () => 0,
      send: (env) => delivered.push(env),
    };
    const sink = bufferingSink(decorated);
    sink.send({
      channel: 'shanhai.event',
      sessionId: 's1' as SessionId,
      event: { kind: 'text.delta', runId: 'r1' as RunId, messageId: 'm1' as MessageId, text: 'a' },
      at: 't',
    });
    expect(delivered.length).toBe(1);

    healthy = false;
    sink.send({
      channel: 'shanhai.event',
      sessionId: 's1' as SessionId,
      event: { kind: 'text.delta', runId: 'r1' as RunId, messageId: 'm2' as MessageId, text: 'b' },
      at: 't',
    });
    expect(delivered.length).toBe(1); // 入队
    expect(sink.pendingDeltaCount()).toBe(1);

    healthy = true;
    sink.send({
      channel: 'shanhai.event',
      sessionId: 's1' as SessionId,
      event: { kind: 'text.delta', runId: 'r1' as RunId, messageId: 'm3' as MessageId, text: 'c' },
      at: 't',
    });
    // 队列 1 + 当前 1 = 3
    expect(delivered.length).toBe(3);
  });

  it('throttlingSink 节流：同 key 多次 send → 合并', () => {
    const delivered: IpcEventEnvelope[] = [];
    const decorated: RouterSink = {
      isConsumerHealthy: () => true,
      pendingDeltaCount: () => 0,
      send: (env) => delivered.push(env),
    };
    const sink = throttlingSink(decorated, { intervalMs: 50 });
    for (let i = 0; i < 5; i += 1) {
      sink.send({
        channel: 'shanhai.event',
        sessionId: 's1' as SessionId,
        event: {
          kind: 'text.delta',
          runId: 'r1' as RunId,
          messageId: 'm1' as MessageId,
          text: String(i),
        },
        at: 't',
      });
    }
    expect(delivered.length).toBe(0);
  });

  /**
   * 关键 e2e 验证：8 个 store 全链路（用 harness 一次完成）
   */
  it('整链路：8 域 runtime event → bridge → 8 store dispatch → 8 selector 投影全非空', () => {
    const h: Harness = createHarness();
    const events = makeEvents();
    // 模拟 main 端：把 7 个 envelope 派发到 bridge（与 ADR-0080 范式同型）
    h.bridge.emitEvent(h.sessionId, events.session);
    h.bridge.emitEvent(h.sessionId, events.task);
    h.bridge.emitEvent(h.sessionId, events.mcp);
    h.bridge.emitEvent(h.sessionId, events.permission);
    h.bridge.emitEvent(h.sessionId, events.history);
    h.bridge.emitEvent(h.sessionId, events.skills);
    h.bridge.emitEvent(h.sessionId, events.trace);

    // 验证 8 个 store 各自被正确填充
    expect(h.stores.sessionStore.getState().lastAction).toBe('event:text.delta');
    expect(h.stores.taskStore.getState().tasks.length).toBe(1);
    expect(h.stores.taskStore.getState().tasks[0]?.name).toBe('nightly-backup');
    expect(h.stores.mcpStore.getState().servers.length).toBe(1);
    expect(h.stores.mcpStore.getState().servers[0]?.config.id).toBe('fs');
    expect(h.stores.permissionStore.getState().rules.length).toBe(1);
    expect(h.stores.permissionStore.getState().scope).toBe('project');
    expect(h.stores.historyStore.getState().sessions.length).toBe(1);
    expect(h.stores.historyStore.getState().sessions[0]?.title).toBe('audit');
    expect(h.stores.skillsStore.getState().skills.length).toBe(1);
    expect(h.stores.skillsStore.getState().skills[0]?.name).toBe('commit');
    expect(h.stores.traceStore.getState().spans.length).toBe(1);
    expect(h.stores.traceStore.getState().runId).toBe('run-1');

    // 8 个 selectXxx 投影
    const merged = applyStoreToProps(
      makeBaseProps(),
      h.stores.sessionStore.getState(),
      h.stores.taskStore.getState(),
      h.stores.mcpStore.getState(),
      h.stores.permissionStore.getState(),
      h.stores.historyStore.getState(),
      h.stores.skillsStore.getState(),
      h.stores.dashboardV2Store.getState(),
      h.stores.traceStore.getState(),
    );
    const sessionResult = selectSession(merged, h.stores.sessionStore.getState());
    const tasksResult = selectTasks(merged, h.stores.taskStore.getState());
    const mcpResult = selectMcp(merged, h.stores.mcpStore.getState());
    const permissionResult = selectPermissions(merged, h.stores.permissionStore.getState());
    const historyResult = selectHistory(merged, h.stores.historyStore.getState());
    const skillsResult = selectSkills(merged, h.stores.skillsStore.getState());
    const dashboardResult = selectDashboard(merged, h.stores.dashboardV2Store.getState());
    const traceResult = selectTrace(merged, h.stores.traceStore.getState());

    expect(sessionResult.data.activeSessionId).toBeDefined();
    expect(tasksResult.data.tasks?.length).toBe(1);
    expect(mcpResult.data.servers?.length).toBe(1);
    expect(permissionResult.data.rules?.length).toBe(1);
    expect(historyResult.data.sessions?.length).toBe(1);
    expect(skillsResult.data.catalog?.length).toBe(1);
    expect(dashboardResult.data.legacy).toBeDefined();
    expect(traceResult.data.spans?.length).toBe(1);

    h.teardown();
  });

  /**
   * store=null fallback 兼容性
   */
  it('回退：8 store=null 时 8 selector 全部走 fallback', () => {
    const p = makeBaseProps();
    expect(() => selectSession(p, null)).not.toThrow();
    expect(() => selectTasks(p, null)).not.toThrow();
    expect(() => selectMcp(p, null)).not.toThrow();
    expect(() => selectPermissions(p, null)).not.toThrow();
    expect(() => selectHistory(p, null)).not.toThrow();
    expect(() => selectSkills(p, null)).not.toThrow();
    expect(() => selectDashboard(p, null)).not.toThrow();
    expect(() => selectTrace(p, null)).not.toThrow();
    expect(selectDashboard(p, null).data.legacy).toBeDefined();
  });

  /**
   * multi-subscriber：harness 自动桥接之外，额外订阅独立计数
   */
  it('多订阅：harness 默认桥接 + 自定义订阅独立计数 + unsub 后不收', () => {
    const h = createHarness();
    const events = makeEvents();
    const counters = { task: 0, history: 0, mcp: 0 };
    const sub1 = h.bridge.onEvent((env) => {
      if (env.event.kind === 'task.list') counters.task += 1;
    });
    const sub2 = h.bridge.onEvent((env) => {
      if (env.event.kind === 'history.list') counters.history += 1;
    });
    const sub3 = h.bridge.onEvent((env) => {
      if (env.event.kind === 'mcp.server.list') counters.mcp += 1;
    });

    h.bridge.emitEvent(h.sessionId, events.task);
    h.bridge.emitEvent(h.sessionId, events.history);
    h.bridge.emitEvent(h.sessionId, events.mcp);

    expect(counters.task).toBe(1);
    expect(counters.history).toBe(1);
    expect(counters.mcp).toBe(1);

    sub1();
    sub2();
    sub3();

    h.bridge.emitEvent(h.sessionId, events.task);
    expect(counters.task).toBe(1); // 取消订阅后不再收到
    h.teardown();
  });
});

/**
 * §P1-C：harness 自身的单测（保证 fixture 行为稳定）
 */
describe('test-utils/electron-harness — fixture 稳定', () => {
  it('createHarness 默认 sessionId 是 sess-e2e', () => {
    const h = createHarness();
    expect(h.sessionId).toBe('sess-e2e');
    h.teardown();
  });

  it('createHarness 自定义 sessionId', () => {
    const h = createHarness('sess-custom' as SessionId);
    expect(h.sessionId).toBe('sess-custom');
    h.teardown();
  });

  it('createHarness 提供 8 store + bridge + webContents + dispatch + teardown', () => {
    const h = createHarness();
    expect(h.stores.sessionStore).toBeDefined();
    expect(h.stores.taskStore).toBeDefined();
    expect(h.stores.mcpStore).toBeDefined();
    expect(h.stores.permissionStore).toBeDefined();
    expect(h.stores.historyStore).toBeDefined();
    expect(h.stores.skillsStore).toBeDefined();
    expect(h.stores.dashboardV2Store).toBeDefined();
    expect(h.stores.traceStore).toBeDefined();
    expect(h.bridge).toBeDefined();
    expect(h.webContents).toBeDefined();
    expect(typeof h.dispatch).toBe('function');
    expect(typeof h.teardown).toBe('function');
    h.teardown();
  });

  it('createStubBridge 直接走 createStubBridge 仍可用（向后兼容）', () => {
    const b = createStubBridge();
    expect(b).toBeDefined();
    expect(typeof b.emitEvent).toBe('function');
  });
});
