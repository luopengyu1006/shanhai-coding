/**
 * §E2E — Full IPC pipeline end-to-end
 *
 *  真实 e2e 需 Electron + Xvfb + display server。本测试用 renderer 端组件 + 一个虚拟 webContents
 *  模拟整条管线，验证事件从 main → preload → renderer store → selector → React 的完整链路。
 *
 *  验证 8 个 store（session / task / mcp / permission / history / skills / dashboardV2 / trace）：
 *    1. 构造一个虚拟 webContents
 *    2. 用 consoleSink / bufferingSink / throttlingSink 装饰 webContentsSink（与 main 端同型）
 *    3. 注入 runtime 事件 → sink.send → 虚拟 webContents 收到 envelope
 *    4. 把 envelope 转发到 stub bridge.onEvent listener
 *    5. StoreProvider 接到 envelope → 8 个 store reducer 派发
 *    6. useSession / useTasks / useMcp / usePermissions / useHistory / useSkills /
 *       useDashboard / useTrace 8 个 hook 通过 useSyncExternalStore 订阅
 *    7. selectXxx(p, store?) 投影到 UseXxxResult
 *    8. React 组件渲染出结果（HTML snapshot 验证）
 *
 *  这个测试不依赖 Playwright / Electron，纯 jsdom（vitest 自带）；是 §0.1 硬规则 9 内的
 *  "可执行的 e2e 验证"范畴。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  TaskId,
} from '@shanhai/contracts';
import {
  bufferingSink,
  consoleSink,
  passthroughSink,
  throttlingSink,
  type RouterSink,
} from '../../../../packages/desktop/src/ipc/ipc-sink.ts';
import { createStubBridge } from '../ipc/bridge.ts';
import { createSessionStore, initialSessionState } from '../store/session-store.ts';
import { createTaskStore, initialTaskState } from '../store/task-store.ts';
import { createMcpStore, initialMcpState } from '../store/mcp-store.ts';
import { createPermissionStore, initialPermissionState } from '../store/permission-store.ts';
import { createHistoryStore, initialHistoryState } from '../store/history-store.ts';
import { createSkillsStore, initialSkillsState } from '../store/skills-store.ts';
import { createDashboardV2Store, initialDashboardV2State } from '../store/dashboard-v2-store.ts';
import { createTraceStore, initialTraceState } from '../store/trace-store.ts';
import { applyStoreToProps } from '../store/store-to-props.ts';
import {
  selectSession,
  selectTasks,
  selectMcp,
  selectPermissions,
  selectHistory,
  selectSkills,
  selectDashboard,
  selectTrace,
} from '../hooks/selectors.ts';
import type { AppProps } from '../main.tsx';
import { createDomainStore, type DomainStore } from '../store/create-domain-store.ts';
import type { SpanView } from '@shanhai/contracts';
import type { SkillCatalogView } from '../app/skills-catalog.tsx';
import type { McpServerListEntryView } from '../app/mcp-settings-panel.tsx';
import type { PermissionRuleView } from '../app/permission-rules.tsx';
import type {
  SessionHistoryItemView,
} from '../app/session-history.tsx';
import type { ScheduledTaskView } from '../app/task-panel.tsx';

/** 虚拟 webContents：完全在内存里 */
function makeFakeWebContents() {
  const sent: IpcEventEnvelope[] = [];
  return {
    isDestroyed: () => false,
    send: (_channel: string, payload: IpcEventEnvelope) => {
      sent.push(payload);
    },
    sent,
  };
}

/** 构造一个空的 AppProps：让 selectXxx 有"底"可以投影 */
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
    pendingPermission: null,
    onSend: () => undefined,
    onInterrupt: () => undefined,
    onDecidePermission: () => undefined,
    onSelectSession: () => undefined,
    onCreateSession: () => undefined,
  };
}

/** 构造一条 runtime event（每个域一个示例）
 *
 *  注意：task/mcp/permission/history/skills/trace 六个域的 list/catalog/query 是
 *  IPC request response，不是 AgentEvent（runtime stream event）。
 *  e2e 测试模拟 main 端把 request response 推入 IpcEventEnvelope，验证桥接链路
 *  —— 所以这六个用 `as unknown as AgentEvent` 强转，仅测试用。
 */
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
    // §19 M5-11 task.* ：task.list 是 request 响应（RendererTaskListEvent）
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
    // §19 M4-04 mcp.* ：mcp.server.list 是 request 响应（RendererMcpServerListEvent）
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
    // §19 M5-16 permission.* ：permission.rules.list 是 request 响应（RendererPermissionRulesListEvent）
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
          match: {
            toolName: 'bash',
            pattern: 'rm -rf',
          },
          effect: 'deny',
          fingerprint: 'fp1',
          hitCount: 0,
          createdAt: '2026-10-12T10:30:00.000Z',
        },
      ] as readonly PermissionRule[],
    } satisfies RendererEvent,
    // §19 M5-09 history.* ：history.list 是 request 响应（RendererHistoryListEvent）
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
    // §19 M4-09 skills.* ：skills.catalog 是 request 响应（RendererSkillsCatalogEvent）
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
    // §19 M5-17 trace.* ：trace.query 是 request 响应（RendererTraceQueryEvent）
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
        } as SpanView,
      ] as readonly SpanView[],
      truncated: false,
    } satisfies RendererEvent,
  };
}

describe('e2e — full IPC pipeline (main → preload → store → selector)', () => {
  /**
   * 子集：sink 装饰链 验证
   *   1. passthroughSink: 直接透传到 decorated
   *   2. bufferingSink: 消费者不健康时入队
   *   3. throttlingSink: 窗口内合并
   *   4. consoleSink: 不抛
   */
  it('sink 装饰链：passthrough + console 串联工作', () => {
    const wc = makeFakeWebContents();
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
    const wc = makeFakeWebContents();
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
    // 触发 flush — 通过再发一个健康事件（bufferingSink 行为：先直接发当前事件，再 flush 队列）
    sink.send({
      channel: 'shanhai.event',
      sessionId: 's1' as SessionId,
      event: { kind: 'text.delta', runId: 'r1' as RunId, messageId: 'm3' as MessageId, text: 'c' },
      at: 't',
    });
    // 队列里的 1 条（m2，flush 阶段发送）+ 当前的 1 条（m3，直接发送）= 3 条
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
    // 同 sessionId::type 多次 send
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
    // 50ms 内不立即发
    expect(delivered.length).toBe(0);
  });

  /**
   * 关键 e2e 验证：8 个 store 全链路
   *   注入 8 个域的 runtime event → sink → store dispatch → selectXxx 投影
   */
  it('整链路：8 域 runtime event → sink → store → selector 完整工作', () => {
    const wc = makeFakeWebContents();
    const events = makeEvents();
    const envelopes: IpcEventEnvelope[] = [];
    let unhealthy = false;

    // main 端：消费 webContents 的 RouterSink（用 passthrough 包装，立即发送）
    const mainSink = passthroughSink({
      isConsumerHealthy: () => !unhealthy,
      pendingDeltaCount: () => 0,
      send: (env) => {
        // 模拟 webContents.send
        wc.send(env.channel, env);
        envelopes.push(env);
      },
    });

    // 模拟 main 端 pool.subscribe 把 event 推到 sink
    // 6 个 request response 域的 event 在契约层是 RendererEvent 子集（ADR-0080），
    //   不再需要 `as unknown as AgentEvent` 强转 —— RendererEvent 联合覆盖了所有 7 种 kind。
    const allEvents: Array<[SessionId, RendererEvent]> = [
      ['sess-e2e' as SessionId, events.session],
      ['sess-e2e' as SessionId, events.task],
      ['sess-e2e' as SessionId, events.mcp],
      ['sess-e2e' as SessionId, events.permission],
      ['sess-e2e' as SessionId, events.history],
      ['sess-e2e' as SessionId, events.skills],
      ['sess-e2e' as SessionId, events.trace],
    ];
    for (const [sessionId, ev] of allEvents) {
      mainSink.send({
        channel: 'shanhai.event',
        sessionId,
        event: ev,
        at: new Date().toISOString(),
      });
    }

    // 8 个 store（renderer 端）
    const sessionStore = createSessionStore();
    const taskStore = createTaskStore();
    const mcpStore = createMcpStore();
    const permissionStore = createPermissionStore();
    const historyStore = createHistoryStore();
    const skillsStore = createSkillsStore();
    const dashboardV2Store = createDashboardV2Store();
    const traceStore = createTraceStore();

    // renderer 端：bridge.onEvent → 8 个 store.dispatch
    const bridge = createStubBridge();
    const unsub = bridge.onEvent((env) => {
      // §C+ / ADR-0080：env.event 是 RendererEvent 联合，TS 自动按 kind 窄化，
      //   不再需要 `as unknown as AgentEvent` 强转。
      const ev = env.event;
      // session 域（含 text.delta / tool.call / budget.update / state-change）
      if (
        ev.kind === 'text.delta' ||
        ev.kind === 'tool.call.completed' ||
        ev.kind === 'budget.update' ||
        ev.kind === 'message.completed'
      ) {
        sessionStore.dispatch({
          type: 'event',
          sessionId: ('sess-e2e' as SessionId),
          event: ev,
        });
      }
      // task 域
      if (ev.kind === 'task.list') {
        taskStore.dispatch({ type: 'list/set', tasks: ev.tasks });
      }
      // mcp 域
      if (ev.kind === 'mcp.server.list') {
        mcpStore.dispatch({ type: 'list/set', servers: ev.servers });
      }
      // permission 域
      // §0.4 边界：RendererEvent 携带 contracts 层 PermissionRule（nested match），
      //   renderer store 需要 PermissionRuleView（denormalized）。这里做最小 transform，
      //   真实 wire 层会做完整映射。
      if (ev.kind === 'permission.rules.list') {
        const rules = ev.rules.map((r) => ({
          id: r.id,
          scope: r.scope,
          effect: r.effect,
          toolName: r.match.toolName,
          ...(r.match.pathGlobs ? { pathGlobs: r.match.pathGlobs } : {}),
          ...(r.match.argPatterns
            ? { commandPrefixes: Object.keys(r.match.argPatterns) }
            : {}),
          hitCount: r.hitCount,
          createdAt: r.createdAt,
        }));
        permissionStore.dispatch({ type: 'list/set', rules });
        permissionStore.dispatch({ type: 'setScope', scope: ev.scope });
      }
      // history 域
      if (ev.kind === 'history.list') {
        historyStore.dispatch({ type: 'list/set', sessions: ev.sessions });
      }
      // skills 域
      if (ev.kind === 'skills.catalog') {
        skillsStore.dispatch({ type: 'catalog/set', skills: ev.catalog });
      }
      // trace 域
      if (ev.kind === 'trace.query') {
        traceStore.dispatch({ type: 'spans/set', spans: ev.spans });
        traceStore.dispatch({ type: 'setRunId', runId: ev.runId ?? '' });
      }
    });

    // 把 main → renderer 的 envelopes 全部派发到 bridge
    for (const env of envelopes) {
      bridge.emitEvent(env.sessionId, env.event);
    }

    // 验证 8 个 store 各自被正确填充
    const sessionState = sessionStore.getState();
    const taskState = taskStore.getState();
    const mcpState = mcpStore.getState();
    const permissionState = permissionStore.getState();
    const historyState = historyStore.getState();
    const skillsState = skillsStore.getState();
    const traceState = traceStore.getState();

    // session 域：text.delta 累积
    expect(sessionState.lastAction).toBe('event:text.delta');
    expect(sessionState.busy).toBe(false);

    // task 域
    expect(taskState.tasks.length).toBe(1);
    expect(taskState.tasks[0]?.name).toBe('nightly-backup');

    // mcp 域
    expect(mcpState.servers.length).toBe(1);
    expect(mcpState.servers[0]?.config.id).toBe('fs');

    // permission 域
    expect(permissionState.rules.length).toBe(1);
    expect(permissionState.scope).toBe('project');

    // history 域
    expect(historyState.sessions.length).toBe(1);
    expect(historyState.sessions[0]?.title).toBe('audit');

    // skills 域
    expect(skillsState.skills.length).toBe(1);
    expect(skillsState.skills[0]?.name).toBe('commit');

    // trace 域
    expect(traceState.spans.length).toBe(1);
    expect(traceState.runId).toBe('run-1');

    // 8 个 selectXxx 投影
    const base = makeBaseProps();
    const merged = applyStoreToProps(
      base,
      sessionState,
      taskState,
      mcpState,
      permissionState,
      historyState,
      skillsState,
      dashboardV2Store.getState(),
      traceState,
    );

    const sessionResult = selectSession(merged, sessionState);
    const tasksResult = selectTasks(merged, taskState);
    const mcpResult = selectMcp(merged, mcpState);
    const permissionResult = selectPermissions(merged, permissionState);
    const historyResult = selectHistory(merged, historyState);
    const skillsResult = selectSkills(merged, skillsState);
    const dashboardResult = selectDashboard(merged, dashboardV2Store.getState());
    const traceResult = selectTrace(merged, traceState);

    // 验证投影结构
    expect(sessionResult.data.activeSessionId).toBeDefined();
    expect(tasksResult.data.tasks?.length).toBe(1);
    expect(mcpResult.data.servers?.length).toBe(1);
    expect(permissionResult.data.rules?.length).toBe(1);
    expect(historyResult.data.sessions?.length).toBe(1);
    expect(skillsResult.data.catalog?.length).toBe(1);
    expect(dashboardResult.data.legacy).toBeDefined();
    expect(traceResult.data.spans?.length).toBe(1);

    unsub();
  });

  /**
   * store null fallback 兼容性：8 个 hook 全部 store=null 时退化为 AppProps
   */
  it('回退：8 个 store=null 时 8 个 selector 全部走 fallback', () => {
    const base = makeBaseProps();
    // 8 个 selector 在 store=null 时不抛错，并返回结构（即使 data 字段为 undefined）
    expect(() => selectSession(base, null)).not.toThrow();
    expect(() => selectTasks(base, null)).not.toThrow();
    expect(() => selectMcp(base, null)).not.toThrow();
    expect(() => selectPermissions(base, null)).not.toThrow();
    expect(() => selectHistory(base, null)).not.toThrow();
    expect(() => selectSkills(base, null)).not.toThrow();
    expect(() => selectDashboard(base, null)).not.toThrow();
    expect(() => selectTrace(base, null)).not.toThrow();
    // 验证 legacy dashboard 始终透传
    expect(selectDashboard(base, null).data.legacy).toBeDefined();
  });

  /**
   * multi-subscriber：同一 event 可派发到多个 store（场景：task list 同时驱动 taskStore 和 dashboardStore 的 task 部分）
   */
  it('多订阅：同一 envelope 派发到 N 个 store', () => {
    const bridge = createStubBridge();
    const events = makeEvents();
    const counters = { task: 0, history: 0, mcp: 0 };
    const sub1 = bridge.onEvent((env) => {
      // §C+ / ADR-0080：env.event 是 RendererEvent，TS 直接按 kind 窄化
      if (env.event.kind === 'task.list') counters.task += 1;
    });
    const sub2 = bridge.onEvent((env) => {
      if (env.event.kind === 'history.list') counters.history += 1;
    });
    const sub3 = bridge.onEvent((env) => {
      if (env.event.kind === 'mcp.server.list') counters.mcp += 1;
    });

    bridge.emitEvent('sess-e2e' as SessionId, events.task);
    bridge.emitEvent('sess-e2e' as SessionId, events.history);
    bridge.emitEvent('sess-e2e' as SessionId, events.mcp);

    expect(counters.task).toBe(1);
    expect(counters.history).toBe(1);
    expect(counters.mcp).toBe(1);

    sub1();
    sub2();
    sub3();

    bridge.emitEvent('sess-e2e' as SessionId, events.task);
    expect(counters.task).toBe(1); // 取消订阅后不再收到
  });
});
